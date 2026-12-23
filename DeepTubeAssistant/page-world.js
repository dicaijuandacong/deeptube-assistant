/**
 * DeepTube Assistant — MAIN world script (runs in the page context).
 *
 * Responsibilities (mirrors what the original extension's youtube-page.js does):
 *  1. Expose player data (videoId/title/caption tracks) to the isolated-world
 *     content script via a postMessage RPC bridge.
 *  2. Capture YouTube's own /api/timedtext request URLs (they carry the `pot`
 *     attestation token) so we can reuse them when the plain baseUrl is refused.
 *  3. Best-effort "force capture": briefly toggle CC on/off to make YouTube
 *     itself issue a timedtext request, then restore the user's CC state.
 *
 * Protocol: {ns:"dta:page", dir:"req", id, type, payload} ->
 *           {ns:"dta:page", dir:"res", id, ok, data|error}
 */
(() => {
  const FLAG = "__deepTubePageWorld";
  if (Object.prototype.hasOwnProperty.call(window, FLAG)) return;
  Object.defineProperty(window, FLAG, { value: true });

  const NS = "dta:page";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  const player = () =>
    document.querySelector("ytd-watch-flexy #movie_player") ||
    document.getElementById("movie_player");

  const urlVideoId = () => {
    const m = location.search.match(/[?&]v=([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  };

  /* ---------------- timedtext URL capture (XHR hook) ---------------- */
  const captured = new Map(); // videoId -> last timedtext URL

  /* ---------------- googlevideo media URL capture ----------------
   * YouTube's own media engine fetches audio segments from deciphered,
   * po-token'd googlevideo URLs. Hooking fetch/XHR keeps the newest of
   * them: the service can download that URL directly — no youtube.com
   * page hit, so the "confirm you're not a bot" wall never applies and
   * no cookie jar can go stale.
   *
   * EVERY googlevideo itag is captured (video included) and the audio
   * ones are picked at QUERY time from the live player response: a
   * hardcoded itag table goes stale the moment YouTube ships new audio
   * formats, and a missed itag silently kills the whole lane. */
  const AUDIO_ITAGS = {
    599: 31, 600: 35, 774: 5, 139: 48, 249: 51, 250: 71,
    171: 128, 140: 129, 251: 161,
  };
  const media = new Map(); // itag (ANY) -> latest full base URL
  const noteMedia = (url) => {
    try {
      if (typeof url !== "string" || !url.includes("googlevideo.com/videoplayback")) return;
      const u = new URL(url, location.origin);
      const itag = Number(u.searchParams.get("itag") || 0);
      if (!itag) return;
      // Keep the URL WITHOUT the segment range params: a plain GET of the
      // base URL returns the whole stream.
      u.searchParams.delete("range");
      u.searchParams.delete("rn");
      u.searchParams.delete("rbuf");
      media.set(itag, u.href);
      if (media.size > 40) media.delete(media.keys().next().value);
    } catch (e) { /* not a parsable URL — ignore */ }
  };

  const installCapture = () => {
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        const s = String(url);
        if (s.includes("/api/timedtext?")) {
          const id = new URL(s, location.origin).searchParams.get("v");
          if (VIDEO_ID_RE.test(id || "")) captured.set(id, s);
        }
        noteMedia(s);
      } catch (_) { /* never break the page */ }
      return open.apply(this, arguments);
    };
    // Modern YouTube fetches media segments with fetch(), not XHR.
    const of = window.fetch;
    if (typeof of === "function") {
      window.fetch = function (input, init) {
        try {
          noteMedia(typeof input === "string" ? input : (input && input.url) || "");
        } catch (_) { /* never break the page */ }
        return of.apply(this, arguments);
      };
    }
  };

  /* ---------------- player response ---------------- */
  const getPlayerResponse = () => {
    try {
      const pr = player()?.getPlayerResponse?.();
      if (pr?.videoDetails?.videoId) return pr;
    } catch (_) { /* ignore */ }
    try {
      if (window.ytInitialPlayerResponse?.videoDetails?.videoId) {
        return window.ytInitialPlayerResponse;
      }
    } catch (_) { /* ignore */ }
    return null;
  };

  const normalizeTracks = (pr) => {
    const list =
      pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
    return list.map((t) => ({
      baseUrl: t.baseUrl,
      lang: t.languageCode || "",
      kind: t.kind || "", // "asr" = auto-generated
      name:
        t.name?.simpleText ||
        (t.name?.runs || []).map((r) => r.text).join("") ||
        t.languageCode,
    }));
  };

  const videoInfo = () => {
    const pr = getPlayerResponse();
    if (!pr) return { ok: false, reason: "no_player_response" };
    const vd = pr.videoDetails || {};
    const captionList = pr?.captions?.playerCaptionsTracklistRenderer;
    // YouTube marks the track matching the video's original audio; the value
    // may come back as a string ("4"), so coerce before validating.
    const rawIdx = Number(captionList?.audioTracks?.[0]?.defaultCaptionTrackIndex);
    return {
      ok: true,
      videoId: vd.videoId,
      title: vd.title || "",
      author: vd.author || "",
      duration: Number(vd.lengthSeconds) || 0,
      captionTracks: normalizeTracks(pr),
      defaultTrackIndex: Number.isFinite(rawIdx) ? rawIdx : null,
    };
  };

  /* ---------------- force capture by toggling CC ---------------- */
  const CC_PREFIX = "yt-player-caption";
  const snapshotCC = () => {
    const snap = new Map();
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith(CC_PREFIX)) snap.set(k, localStorage.getItem(k) ?? "");
      }
    } catch (_) { /* ignore */ }
    return snap;
  };
  const restoreCC = (snap) => {
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith(CC_PREFIX) && !snap.has(k)) localStorage.removeItem(k);
      }
      for (const [k, v] of snap) {
        if (localStorage.getItem(k) !== v) localStorage.setItem(k, v);
      }
    } catch (_) { /* ignore */ }
  };

  const forceCapture = async (videoId) => {
    const p = player();
    if (typeof p?.toggleSubtitles !== "function") {
      return { ok: false, reason: "no_toggle" };
    }
    try {
      if (p.getVideoData?.()?.video_id !== videoId) {
        return { ok: false, reason: "wrong_video" };
      }
      // wait out a playing ad — caption requests are suppressed during ads
      for (let i = 0; i < 16 && p.classList?.contains("ad-showing"); i++) {
        await sleep(500);
      }
      if (p.classList?.contains("ad-showing")) {
        return { ok: false, reason: "ad_showing" };
      }
    } catch (_) { /* ignore */ }

    const snap = snapshotCC();
    try {
      p.toggleSubtitles(); // CC on -> YouTube fetches timedtext
      const deadline = Date.now() + 2500;
      let url = captured.get(videoId) || null;
      while (!url && Date.now() < deadline) {
        await sleep(60);
        url = captured.get(videoId) || null;
      }
      p.toggleSubtitles(); // CC off
      return url ? { ok: true, url } : { ok: false, reason: "no_capture" };
    } finally {
      restoreCC(snap);
      setTimeout(() => restoreCC(snap), 1200); // async second pass
    }
  };

  /* ---------------- RPC server ---------------- */
  const handlers = {
    videoInfo: async () => videoInfo(),
    capturedUrl: async ({ videoId }) => ({
      url: captured.get(videoId) || null,
    }),
    forceCapture: async ({ videoId }) => forceCapture(videoId),
    audioStream: async () => {
      const pr = getPlayerResponse();
      // The audio set comes from the LIVE player response (itags that are
      // audio TODAY), plus the static table as a fallback when the player
      // response is unavailable. Bitrates prefer the pr values too.
      const bitrates = new Map();
      for (const f of (pr?.streamingData?.adaptiveFormats || [])) {
        if (String(f.mimeType || "").startsWith("audio/") && f.itag) {
          bitrates.set(Number(f.itag), Number(f.bitrate) || 0);
        }
      }
      const isAudio = (itag) =>
        bitrates.has(itag) ||
        Object.prototype.hasOwnProperty.call(AUDIO_ITAGS, itag);
      const rate = (itag) => bitrates.get(itag) ?? AUDIO_ITAGS[itag] ?? 9999;
      // 1) Live-captured segment URLs — deciphered, po-token'd, the very
      //    ones the browser is streaming right now. Prefer the smallest
      //    bitrate (ASR resamples to 16 kHz mono anyway).
      let best = null;
      for (const [itag, url] of media) {
        if (!isAudio(itag)) continue;
        if (!best || rate(itag) < rate(best.itag)) {
          best = { itag, url };
        }
      }
      if (best) {
        return {
          ok: true, url: best.url, itag: best.itag,
          durationSec: Number(pr?.videoDetails?.lengthSeconds || 0),
        };
      }
      // 2) The player response may carry plain-URL audio formats (no
      //    signatureCipher): usable directly.
      const formats = (pr?.streamingData?.adaptiveFormats || []).filter(
        (f) => String(f.mimeType || "").startsWith("audio/") && f.url);
      if (formats.length) {
        formats.sort((a, b) => (a.bitrate || 9e9) - (b.bitrate || 9e9));
        const f = formats[0];
        return {
          ok: true, url: f.url, itag: f.itag,
          durationSec: Number(pr?.videoDetails?.lengthSeconds || 0),
        };
      }
      return {
        ok: false, reason: "no_media_yet",
        seenItags: [...media.keys()],       // diagnostics for the panel line
        audioItags: [...bitrates.keys()],
        // Ordered by bitrate (smallest first): the service worker matches
        // these against its own webRequest capture of the worker's media
        // requests, which the page world cannot see.
        audioCandidates: [...bitrates.entries()]
          .sort((a, b) => a[1] - b[1])
          .map(([itag, bitrate]) => ({ itag, bitrate })),
      };
    },
  };

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const msg = ev.data;
    if (
      !msg || msg.ns !== NS || msg.dir !== "req" ||
      typeof msg.id !== "string" || !(msg.type in handlers)
    ) return;
    handlers[msg.type](msg.payload || {})
      .then((data) =>
        window.postMessage({ ns: NS, dir: "res", id: msg.id, ok: true, data }, location.origin))
      .catch((e) =>
        window.postMessage({ ns: NS, dir: "res", id: msg.id, ok: false, error: String(e?.message || e) }, location.origin));
  });

  installCapture();
  // Drop captures from other videos when navigating around.
  document.addEventListener("yt-navigate-finish", () => {
    const cur = urlVideoId();
    for (const k of captured.keys()) if (k !== cur) captured.delete(k);
    media.clear();
  });
})();
