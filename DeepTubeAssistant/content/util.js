/**
 * DeepTube Assistant — shared utilities for the isolated-world content scripts.
 * Plain no-build JS: every file attaches to the global `DTA` namespace.
 */
"use strict";
window.DTA = window.DTA || {};

(() => {
  const NS = "dta:page";
  let rpcSeq = 0;

  /** postMessage RPC into the MAIN world page script. */
  DTA.rpc = (type, payload = {}, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const id = `r${++rpcSeq}`;
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const m = ev.data;
        if (!m || m.ns !== NS || m.dir !== "res" || m.id !== id) return;
        window.removeEventListener("message", onMsg);
        m.ok ? resolve(m.data) : reject(new Error(m.error || "rpc_failed"));
      };
      window.addEventListener("message", onMsg);
      window.postMessage({ ns: NS, dir: "req", id, type, payload }, location.origin);
      setTimeout(() => {
        window.removeEventListener("message", onMsg);
        reject(new Error(`rpc_timeout:${type}`));
      }, timeoutMs);
    });

  /** chrome.runtime.sendMessage wrapper (AI calls go via the service worker). */
  DTA.bg = (message) =>
    new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (res) => {
        const err = chrome.runtime.lastError;
        err ? reject(new Error(err.message)) : resolve(res);
      });
    });

  DTA.store = {
    get: (keys) => chrome.storage.local.get(keys),
    set: (obj) => chrome.storage.local.set(obj),
  };

  DTA.fmtTime = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
  };

  /** srt timestamp 00:00:01,500 */
  const pad2 = (n) => String(n).padStart(2, "0");
  DTA.fmtSrt = (sec) => {
    const ms = Math.round((sec % 1) * 1000);
    const s = Math.floor(sec);
    return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)},${String(ms).padStart(3, "0")}`;
  };

  DTA.download = (filename, text, mime = "text/plain") => {
    const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  DTA.sanitizeName = (name) =>
    (name || "video").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80);

  /** tiny DOM helper: el("div", {class:"x", onclick: fn}, [children]) */
  DTA.el = (tag, attrs = {}, children = []) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2), v);
      } else if (v !== null && v !== undefined) node.setAttribute(k, v);
    }
    for (const c of [].concat(children)) {
      if (c === null || c === undefined) continue;
      node.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return node;
  };

  DTA.getVideoId = () => {
    const m = location.search.match(/[?&]v=([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
    // SPA edge: /shorts/<id>
    const s = location.pathname.match(/\/shorts\/([A-Za-z0-9_-]{11})/);
    return s ? s[1] : null;
  };

  DTA.findVideoEl = () =>
    document.querySelector("ytd-watch-flexy video.html5-main-video") ||
    document.querySelector("video.html5-main-video") ||
    document.querySelector("#movie_player video");
})();
