/**
 * DeepTube Assistant — bilingual subtitle overlay rendered on top of the
 * YouTube player. Native video events drive it; no player JS access needed.
 */
"use strict";
window.DTA = window.DTA || {};

(() => {
  let overlay = null;
  let lineEl = null;
  let subLineEl = null;
  let segs = [];
  let trans = null;
  let enabled = true;
  let lastIndex = -1;
  let videoEl = null;

  const ensureOverlay = () => {
    if (overlay && document.contains(overlay)) return true;
    const player = document.getElementById("movie_player");
    if (!player) return false;
    overlay = DTA.el("div", {});
    Object.assign(overlay.style, {
      position: "absolute",
      left: "50%",
      transform: "translateX(-50%)",
      bottom: "72px",
      zIndex: "60",
      width: "max-content",
      maxWidth: "88%",
      boxSizing: "border-box",
      padding: "8px 16px",
      borderRadius: "10px",
      backgroundColor: "rgba(0,0,0,.48)",
      textAlign: "center",
      pointerEvents: "none",
      textShadow: "2px 0 2px rgba(0,0,0,.95), -2px 0 2px rgba(0,0,0,.95), 0 2px 2px rgba(0,0,0,.95), 0 -2px 2px rgba(0,0,0,.95), 0 4px 12px rgba(0,0,0,.85)",
      display: "none",
      overflowWrap: "break-word",
      fontFamily: '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif',
    });
    subLineEl = DTA.el("div", {}, []);
    Object.assign(subLineEl.style, {
      fontSize: "22px",
      fontWeight: "600",
      color: "#FFE066",
      marginTop: "4px",
      lineHeight: "1.35",
    });
    lineEl = DTA.el("div", {}, []);
    Object.assign(lineEl.style, {
      fontSize: "30px",
      fontWeight: "700",
      color: "#fff",
      lineHeight: "1.35",
    });
    overlay.append(lineEl, subLineEl);
    player.append(overlay);
    return true;
  };

  const findIndex = (t) => {
    let lo = 0;
    let hi = segs.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].start <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans === -1) return -1;
    return t <= segs[ans].end + 0.35 ? ans : -1; // small tolerance gap
  };

  const onTime = () => {
    if (!enabled || !segs.length || !ensureOverlay()) return;
    const idx = findIndex(videoEl.currentTime);
    if (idx === lastIndex) return;
    lastIndex = idx;
    if (idx === -1) {
      overlay.style.display = "none";
      return;
    }
    lineEl.textContent = segs[idx].text;
    const tr = trans ? trans[idx] : "";
    subLineEl.textContent = tr && tr !== segs[idx].text ? tr : "";
    subLineEl.style.display = subLineEl.textContent ? "block" : "none";
    overlay.style.display = "block";
  };

  DTA.subs = {
    /** Attach (or re-attach) the overlay to a new video + data set. */
    attach(video, newSegs, newTrans = null) {
      if (videoEl) videoEl.removeEventListener("timeupdate", onTime);
      videoEl = video;
      segs = newSegs;
      trans = newTrans;
      lastIndex = -1;
      // Remove the previous overlay outright: otherwise switching videos
      // leaves the last line of the OLD video stuck on screen.
      if (overlay) {
        overlay.remove();
        overlay = null;
      }
      if (videoEl) videoEl.addEventListener("timeupdate", onTime);
      onTime();
    },
    setTranslations(newTrans) {
      trans = newTrans;
      lastIndex = -1;
      onTime();
    },
    setEnabled(on) {
      enabled = on;
      if (!enabled && overlay) overlay.style.display = "none";
      else onTime();
    },
    get enabled() {
      return enabled;
    },
  };
})();
