/**
 * DeepTube Assistant — MV3 service worker.
 * All AI traffic goes through here (service worker + host_permissions means
 * no CORS troubles). The API key lives only in chrome.storage.local, set from
 * the options page — it is never hardcoded and never logged.
 *
 * Any OpenAI-compatible chat endpoint works:
 *   DeepSeek  https://api.deepseek.com          (default)
 *   OpenAI    https://api.openai.com/v1
 *   Moonshot  https://api.moonshot.cn/v1
 */
"use strict";

// Upgrade immediately: without skipWaiting a new worker waits for every
// old client (any open YouTube tab) to close first, which on this machine
// is effectively forever — the OLD service worker kept answering with
// UNKNOWN_TYPE while pages already ran the new code.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(clients.claim()));

importScripts('sw-lib.js');
// The index rule has ONE home: the content script matches the model's
// answer with it, and so does the worker. Two parsers would drift.
importScripts('content/translation-core.js');

const DEFAULTS = {
  apiBase: "https://api.deepseek.com",
  model: "deepseek-flash",
};

/* ---------------- audio stream capture (webRequest) ----------------
 * YouTube's media engine fetches audio segments inside a WORKER (MSE-in-
 * Worker), invisible to page-world fetch/XHR hooks and to the Performance
 * API. chrome.webRequest sees every request of the profile regardless of
 * which global scope issued it — including workers. We keep the newest
 * googlevideo URL per (tab, itag), stripped of the segment range params so
 * a plain GET returns the whole stream. The content script picks an audio
 * itag (from the live player response) and asks for its URL here.
 *
 * The in-memory map alone is not enough: the MV3 service worker dies after
 * ~30 s idle and takes the map with it, so a video playing for a minute
 * leaves nothing to answer with. Every capture is ALSO persisted to
 * chrome.storage.session (survives SW death, cleared on browser exit),
 * debounced to one write per tab per few seconds. */
const audioStreamMap = new Map(); // tabId -> Map(itag -> url)
const sessionKey = (tabId) => `dta-media:${tabId}`;
// Requests issued inside YouTube's media worker often carry tabId -1 (no
// owning tab). They still belong to the tab that is playing — for a single
// video user that is simply the most recently active YouTube tab.
let lastYouTubeTabId = -1;
chrome.tabs?.onActivated.addListener(async (info) => {
  try {
    const tab = await chrome.tabs.get(info.tabId);
    if (tab?.url?.includes("youtube.com/watch")) lastYouTubeTabId = info.tabId;
  } catch (e) { /* tab gone */ }
});
chrome.webNavigation?.onCommitted.addListener((details) => {
  if (details.tabId >= 0 && details.url?.includes("youtube.com/watch")) {
    lastYouTubeTabId = details.tabId;
  }
});
const captureTabOf = (details) =>
  details.tabId >= 0 ? details.tabId : lastYouTubeTabId;
const sessionWriteTimers = new Map(); // tabId -> pending write timer

function persistTabCapture(tabId) {
  if (sessionWriteTimers.has(tabId)) return;
  const timer = setTimeout(async () => {
    sessionWriteTimers.delete(tabId);
    try {
      const perTab = audioStreamMap.get(tabId);
      if (!perTab) return;
      await chrome.storage.session.set({
        [sessionKey(tabId)]: Object.fromEntries(perTab),
      });
    } catch (e) { /* storage full or gone: in-memory still works */ }
  }, 2500);
  sessionWriteTimers.set(tabId, timer);
}

if (chrome.webRequest?.onBeforeRequest) {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      try {
        if (!details.url.includes("googlevideo.com/videoplayback")) return;
        const u = new URL(details.url);
        const itag = Number(u.searchParams.get("itag") || 0);
        const tabId = captureTabOf(details);
        if (!itag || tabId < 0) return;
        u.searchParams.delete("range");
        u.searchParams.delete("rn");
        u.searchParams.delete("rbuf");
        let perTab = audioStreamMap.get(tabId);
        if (!perTab) {
          perTab = new Map();
          audioStreamMap.set(tabId, perTab);
        }
        perTab.set(itag, u.href);
        if (perTab.size > 40) perTab.delete(perTab.keys().next().value);
        persistTabCapture(tabId);
      } catch (e) { /* never break anything */ }
    },
    { urls: ["*://*.googlevideo.com/videoplayback*"] }
  );
  chrome.tabs.onRemoved.addListener((tabId) => {
    audioStreamMap.delete(tabId);
    chrome.storage.session.remove(sessionKey(tabId));
  });
}

/** The content script asks for the captured audio stream of its tab. */
async function handleGetAudioStream(payload, sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") return { ok: false, reason: "no_tab" };
  let perTab = audioStreamMap.get(tabId);
  if (!perTab || !perTab.size) {
    // The SW may have slept since the capture: resurrect from the session
    // store before declaring the capture empty.
    try {
      const stored = (await chrome.storage.session.get(sessionKey(tabId)))[sessionKey(tabId)];
      if (stored && typeof stored === "object") {
        perTab = new Map(Object.entries(stored).map(([k, v]) => [Number(k), v]));
        audioStreamMap.set(tabId, perTab);
      }
    } catch (e) { /* no session store either */ }
  }
  if (!perTab || !perTab.size) return { ok: false, reason: "no_capture" };
  // The candidates come ordered by preference (smallest bitrate first,
  // computed by the page world from the live player response).
  const candidates = Array.isArray(payload?.audioItags) ? payload.audioItags : [];
  for (const c of candidates) {
    const itag = Number(c && (c.itag ?? c)) || 0;
    if (itag && perTab.has(itag)) {
      return { ok: true, url: perTab.get(itag), itag };
    }
  }
  return { ok: false, reason: "no_audio_match", seenItags: [...perTab.keys()] };
}

const getCfg = async () => {
  const { cfg } = await chrome.storage.local.get("cfg");
  return { ...DEFAULTS, ...(cfg || {}) };
};

const endpoint = (base) => base.replace(/\/+$/, "") + "/chat/completions";

/** Core chat call. Returns {ok, data} or {ok:false, error}. */
async function chat(messages, opts = {}) {
  const { apiKey, apiBase, model } = await getCfg();
  if (!apiKey) return { ok: false, error: "NO_KEY" };

  const body = {
    model: opts.model || model,
    messages,
    temperature: opts.temperature ?? 0.3,
    max_tokens: opts.maxTokens ?? 4096,
  };
  if (opts.json) body.response_format = { type: "json_object" };

  let res;
  try {
    // The network, a 429 and a 5xx are retried (four attempts at most, the
    // waits follow [1s,2s,4s,8s]); a 400/401/403 is final and is never
    // asked again. The error strings below are unchanged.
    res = await DeepTubeRetry.withHttpRetry(() =>
      fetch(endpoint(apiBase), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      })
    );
  } catch (e) {
    return { ok: false, error: `NETWORK: ${e.message}` };
  }

  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return { ok: false, error: `HTTP ${res.status}: ${text || res.statusText}` };
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") return { ok: false, error: "EMPTY_RESPONSE" };
  return { ok: true, data: content, usage: data.usage || null };
}

/** Extract the first JSON object from a reply (handles ```json fences). */
function parseJsonLoose(text) {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("NO_JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}

/* ---------------- handlers ---------------- */

async function handleTranslate(payload) {
  const { items, targetLang, videoTitle } = payload;
  const numbered = items.map((x) => `${x.i}\t${x.text}`).join("\n");

  const r = await chat(
    [
      {
        role: "system",
        content:
          `You are a professional subtitle translator. Translate each numbered line into ${targetLang}. ` +
          `Input lines look like "12<TAB>text"; keep the leading number and tab unchanged, translate only the text. ` +
          `Keep translations natural, concise and subtitle-appropriate; keep proper nouns; do not merge or split lines. ` +
          `Reply with ONLY a JSON object: {"items":[{"i":<number>,"t":"<translation>"}]} containing EVERY input line number exactly once.`,
      },
      {
        role: "user",
        content: `Video title (context only, do not translate it): ${videoTitle || "(unknown)"}\n\n${numbered}`,
      },
    ],
    { json: true, temperature: 1.0, maxTokens: 8000 }
  );
  if (!r.ok) return r;

  let parsed;
  try {
    parsed = parseJsonLoose(r.data);
  } catch (e) {
    return { ok: false, error: "BAD_JSON: model reply was not valid JSON" };
  }
  const byIdx = new Map();
  for (const it of parsed.items || []) {
    // The same index rule the content side uses: a model that answers "7"
    // instead of 7 means line 7, not "no answer".
    const index = DTA.translation.toIndex(it.i);
    if (index !== null) byIdx.set(index, String(it.t ?? ""));
  }
  // Preserve input order; fall back to original text when the model skipped one.
  const out = items.map((x) => ({ i: x.i, t: byIdx.get(x.i) ?? x.text }));
  // The lines the model skipped. The data shape is unchanged (a skipped
  // line still carries its original text); the caller repairs these lines
  // with ONE follow-up request that carries nothing but them.
  const missing = items.filter((x) => !byIdx.has(x.i)).map((x) => x.i);
  return { ok: true, data: out, usage: r.usage, missing };
}

/**
 * The notes pipeline talks to the model in two steps:
 *   NOTES_CHUNK — one part of the transcript (the ORIGINAL language only);
 *   NOTES_MERGE — the structured part results, never the transcript again.
 * Both ask for a generous budget: a part may carry four detailed chapters.
 */
const NOTES_MAX_TOKENS = 16000;

/** "1:23:45" / "23:45" — the timestamp format of the notes. */
const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const mm = String(m).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
};

/** Chapters as {start, title, summary} with a finite start. */
const normalizeChapters = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((chapter) => chapter && typeof chapter === "object")
    .map((chapter) => ({
      start: Number.isFinite(Number(chapter.start)) ? Number(chapter.start) : 0,
      title: String(chapter.title || ""),
      summary: String(chapter.summary || ""),
    }));

/** Glossary entries as {term, explanation}. */
const normalizeGlossary = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      term: String(entry.term || ""),
      explanation: String(entry.explanation || ""),
    }));

/** The strings of a list, without the empty ones. */
const normalizeStrings = (list) =>
  (Array.isArray(list) ? list : [])
    .filter((item) => item !== null && item !== undefined)
    .map(String);

async function handleNotesChunk(payload) {
  const {
    videoTitle, author, duration, targetLang, transcript,
    previousContext, chunkIndex = 0, chunkTotal = 1, chunkStart = 0, chunkEnd = 0,
  } = payload || {};

  const schema = JSON.stringify({
    title:
      "string — a short title; when this part is the WHOLE video (Part 1/1) it is the title of the note",
    overview:
      "string — 1-3 CONCISE sentences about this part; when this part is the WHOLE video (Part 1/1) it is the 一句话总结 of the whole video, with ==高亮== on the 2-3 most decisive phrases",
    chapters:
      "array of {start: number(seconds), title: string, summary: string} — 1-4 chapters for THIS part only, in chronological order; " +
      "`start` MUST be a timestamp that appears in this part's transcript, counted from the beginning of the WHOLE video " +
      "(never a part-relative offset, never an invented moment); each summary is ONE OR TWO tight sentences — a bold-faced takeaway plus the key fact, never a long paragraph",
    keyPoints:
      "array of string — 2-5 takeaways of THIS part, each formatted exactly as \"**粗体导语**：一句话说明\" — the bold lead is ≤20 chars, the explanation is ONE sentence, no stacking",
    glossary:
      "array of {term: string, explanation: string} — the terms introduced in THIS part, each explanation ONE sentence (may be empty)",
    tags: "array of string — 3-6 topic tags",
  });

  const r = await chat(
    [
      {
        role: "system",
        content:
          `You write PUNCHY, BULLET-STYLE study notes for ONE part of a long video — the style of a good course note, not an essay. ` +
          `Every line is short: a bold lead-in, then at most one sentence. No paragraph may exceed two sentences. ` +
          `A reader skims your note in 30 seconds and still catches every key fact, number and conclusion. ` +
          `You get the transcript of exactly one part and, at most, two closing lines of the previous part as context — ` +
          `write no notes for those two context lines, they are only there to keep the thread. ` +
          `Inside strings use Obsidian markup: ==highlight== for the key phrases (max 3 per part) and at most one callout line ` +
          `("> [!tip] 关键洞察" / "> [!warning] 常见陷阱" / "> [!note] 补充说明", one per line via \\n). ` +
          `Write everything in ${targetLang} except quoted technical terms. ` +
          `Timestamps must come from this part's transcript and stay in ORIGINAL VIDEO TIME — this part starts at ${fmtTime(chunkStart)} of the video. ` +
          `Never invent a timestamp and never re-base one on the start of the part. ` +
          `When this is the only part of the video, the title, the overview and the tags describe the WHOLE video. ` +
          `Reply with ONLY a JSON object matching this schema:\n${schema}`,
      },
      {
        role: "user",
        content:
          `Video: ${videoTitle || "(unknown)"}\nChannel: ${author || "(unknown)"}\n` +
          `Duration: ${duration || 0} seconds\n` +
          `Part ${Number(chunkIndex) + 1}/${Number(chunkTotal)} — covers ${fmtTime(chunkStart)} to ${fmtTime(chunkEnd)} of the video\n\n` +
          (previousContext
            ? `The two closing lines of the previous part (context only — write no notes for them):\n${previousContext}\n\n`
            : "") +
          `The transcript of this part (the timestamps are video timestamps):\n${transcript || ""}`,
      },
    ],
    { json: true, temperature: 0.4, maxTokens: NOTES_MAX_TOKENS }
  );
  if (!r.ok) return r;

  try {
    const parsed = parseJsonLoose(r.data);
    return {
      ok: true,
      data: {
        title: String(parsed.title || ""),
        overview: String(parsed.overview || ""),
        chapters: normalizeChapters(parsed.chapters),
        keyPoints: normalizeStrings(parsed.keyPoints),
        glossary: normalizeGlossary(parsed.glossary),
        tags: normalizeStrings(parsed.tags),
      },
      usage: r.usage,
    };
  } catch (e) {
    return { ok: false, error: "BAD_JSON: model reply was not valid JSON" };
  }
}

async function handleNotesMerge(payload) {
  const { videoTitle, author, duration, targetLang, parts = [] } = payload || {};

  const schema = JSON.stringify({
    title: "string — note title in " + targetLang,
    overview:
      "string — the 一句话总结 of the WHOLE video: 1-3 tight sentences with ==高亮== on the 2-3 decisive phrases, exactly like the top of a good course note",
    chapters:
      "array of {start: number(seconds), title: string, summary: string} — the timeline of the whole video; " +
      "`start` MUST be one of the timestamps the parts reported (they are real video timestamps — never invent one, never shift one); " +
      "every part must be represented, the last one included; each summary is ONE OR TWO tight sentences, never a paragraph",
    keyPoints:
      "array of string — 6-10 TL;DR bullets of the whole video, each formatted exactly as \"**粗体导语**：一句话说明\" " +
      "(bold lead ≤20 chars, ONE sentence explanation); reuse the wording of the part key points instead of paraphrasing them, " +
      "so that every distinct takeaway of every part survives",
    glossary: "array of {term: string, explanation: string} — the merged terms, each explanation ONE sentence",
    tags: "array of string — 3-6 topic tags",
  });

  const r = await chat(
    [
      {
        role: "system",
        content:
          `You write the final, complete study notes of a long video from the structured notes of its parts. ` +
          `You get the results of every part — its chapters with their real video timestamps, its key points and its glossary — ` +
          `but NOT the raw transcript. ` +
          `Your job is to make ONE coherent note for the whole video: merge the parts, do not drop them. ` +
          `The style is a PUNCHY COURSE NOTE: short lines, bold lead-ins, at most two sentences anywhere. ` +
          `The timeline must stay the one the parts reported: reuse their timestamps verbatim, never invent and never move one. ` +
          `The note must cover the ending of the video as well as its beginning. ` +
          `Inside summary/explanation strings use Obsidian markup: ` +
          `==highlight== for key phrases (max 6 for the whole note) ` +
          `and callout lines like "> [!tip] 关键洞察", "> [!warning] 常见陷阱", "> [!note] 补充说明" (max 3, one per line via \\n). ` +
          `Write everything in ${targetLang} except quoted technical terms. ` +
          `Reply with ONLY a JSON object matching this schema:\n${schema}`,
      },
      {
        role: "user",
        content:
          `Video: ${videoTitle || "(unknown)"}\nChannel: ${author || "(unknown)"}\n` +
          `Duration: ${duration || 0} seconds\n` +
          `The notes of the ${parts.length} part(s) of this video:\n${JSON.stringify(parts, null, 1)}`,
      },
    ],
    { json: true, temperature: 0.4, maxTokens: NOTES_MAX_TOKENS }
  );
  if (!r.ok) return r;

  try {
    const notes = parseJsonLoose(r.data);
    return {
      ok: true,
      data: {
        title: String(notes.title || ""),
        overview: String(notes.overview || ""),
        chapters: normalizeChapters(notes.chapters),
        keyPoints: normalizeStrings(notes.keyPoints),
        glossary: normalizeGlossary(notes.glossary),
        tags: normalizeStrings(notes.tags),
      },
      usage: r.usage,
    };
  } catch (e) {
    return { ok: false, error: "BAD_JSON: model reply was not valid JSON" };
  }
}

async function handleTest() {
  const r = await chat(
    [{ role: "user", content: "Reply with the single word: pong" }],
    { maxTokens: 8, temperature: 0 }
  );
  return r.ok ? { ok: true, data: r.data.trim() } : r;
}

/* ---------------- local ASR companion service ---------------- */

const DEFAULT_ASR_BASE = "http://127.0.0.1:8767";

/**
 * The address of the local ASR service. It is configurable through
 * `cfg.asrBase` (the default stays the port `start_asr.bat` uses) so the
 * browser tests can point the extension at their own mock service instead
 * of the real one.
 *
 * The ASR provider key is sent to this address, so ONLY the loopback
 * interface is accepted: `http://127.0.0.1` with an optional port.
 * `localhost`, `https://` and every other host are rejected with a clear
 * error. (Chrome match patterns cannot express a port, so the manifest
 * grants `http://127.0.0.1/*` for every loopback port.)
 */
async function asrBase() {
  const { cfg } = await chrome.storage.local.get("cfg");
  const raw = String((cfg && cfg.asrBase) || "").trim();
  if (!raw) return { ok: true, base: DEFAULT_ASR_BASE };
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return {
      ok: false,
      error: "ASR_BASE_INVALID：无法解析本地转写服务地址（只允许 http://127.0.0.1[:端口]）",
    };
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
      (url.pathname && url.pathname !== "/") || url.search || url.hash) {
    return { ok: false, error: "ASR_BASE_INVALID：只允许 http://127.0.0.1[:端口]" };
  }
  return { ok: true, base: url.origin };
}

async function handleAsrStart(payload) {
  const { cfg } = await chrome.storage.local.get("cfg");
  const base = await asrBase();
  if (!base.ok) return { ok: false, error: base.error };
  let res;
  try {
    res = await fetch(`${base.base}/asr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: String(payload.url || ""),
        // The extension generates the job id: the service adopts it, so a
        // reload can resume the very same job instead of a second one.
        jobId: String(payload.jobId || ""),
        videoId: String(payload.videoId || ""),
        provider: cfg?.asrProvider || "",
        apiKey: cfg?.asrApiKey || "",
        // The per-engine keys of the "smart" chain (kept in memory only).
        engines: cfg?.asrEngines || {},
        asrModel: cfg?.asrModel || "",
        // Browser lane: a deciphered googlevideo stream URL captured by
        // the page world — the service downloads from the CDN directly,
        // so the bot wall never applies. Optional; yt-dlp is the fallback.
        audioUrl: String(payload.audioUrl || ""),
        audioDuration: Number(payload.audioDuration) || 0,
        audioItag: Number(payload.audioItag) || 0,
        title: String(payload.title || ""),
        // Lane telemetry: why the capture failed, for the service log.
        debugCapture: String(payload.debugCapture || ""),
      }),
    });
  } catch (e) {
    return { ok: false, error: "SERVICE_DOWN: 本地转写服务未启动（双击 start_asr.bat）" };
  }
  if (!res.ok) return { ok: false, error: `ASR_HTTP_${res.status}` };
  const data = await res.json();
  return data.ok ? { ok: true, jobId: data.jobId } : { ok: false, error: data.error };
}

async function handleAsrStatus(payload) {
  const base = await asrBase();
  if (!base.ok) return { ok: false, error: base.error };
  let res;
  try {
    res = await fetch(`${base.base}/asr/${encodeURIComponent(payload.jobId)}`);
  } catch (e) {
    return { ok: false, error: "SERVICE_DOWN" };
  }
  if (!res.ok) return { ok: false, error: `ASR_HTTP_${res.status}` };
  return { ok: true, ...(await res.json()) };
}

/** Cancel a running job — the service keeps the cancel durable. */
async function handleAsrCancel(payload) {
  const raw = String((payload && payload.jobId) || "");
  if (!raw) return { ok: false, error: "ASR_NO_JOB" };
  const base = await asrBase();
  if (!base.ok) return { ok: false, error: base.error };
  let res;
  try {
    res = await fetch(`${base.base}/asr/${encodeURIComponent(raw)}/cancel`, { method: "POST" });
  } catch (e) {
    return { ok: false, error: "SERVICE_DOWN" };
  }
  if (!res.ok) return { ok: false, error: `ASR_HTTP_${res.status}` };
  const data = await res.json().catch(() => ({}));
  return { ok: true, jobId: data.jobId, status: data.status || "cancelled" };
}

/* ---------------- router ---------------- */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "TEST") return sendResponse(await handleTest());
      if (msg.type === "TRANSLATE") return sendResponse(await handleTranslate(msg.payload));
      if (msg.type === "NOTES_CHUNK") return sendResponse(await handleNotesChunk(msg.payload));
      if (msg.type === "NOTES_MERGE") return sendResponse(await handleNotesMerge(msg.payload));
      if (msg.type === "ASR_START") return sendResponse(await handleAsrStart(msg.payload));
      if (msg.type === "ASR_STATUS") return sendResponse(await handleAsrStatus(msg.payload));
      if (msg.type === "ASR_CANCEL") return sendResponse(await handleAsrCancel(msg.payload));
      if (msg.type === "GET_AUDIO_STREAM") return sendResponse(handleGetAudioStream(msg.payload, _sender));
      sendResponse({ ok: false, error: `UNKNOWN_TYPE_${msg.type}` });
    } catch (e) {
      sendResponse({ ok: false, error: `SW_CRASH: ${e.message}` });
    }
  })();
  return true; // async sendResponse
});
