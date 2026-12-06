/**
 * DeepTube Assistant — immersive bilingual translation for the YouTube page
 * (title / description / comments), Immersive-Translate style: original text
 * stays, translation is injected right below it. Reuses the same DeepSeek
 * batch pipeline as subtitle translation.
 */
"use strict";
window.DTA = window.DTA || {};

(() => {
  const MARK = "data-dta-done";
  const TR_CLASS = "dta-tr";
  const SELECTORS = [
    "h1.ytd-watch-metadata",                  // video title
    "#description-inline-expander",           // description (one block)
    "ytd-comment-thread-renderer #content-text", // each comment
  ];

  let enabled = false;
  let observer = null;
  let timer = null;

  const ensureStyle = () => {
    if (document.getElementById("dta-immersive-style")) return;
    const st = document.createElement("style");
    st.id = "dta-immersive-style";
    st.textContent = `
      .${TR_CLASS} {
        display: block;
        color: #e8b339;
        font-size: 0.95em;
        line-height: 1.45;
        margin-top: 2px;
        white-space: pre-wrap;
      }
      h1.ytd-watch-metadata .${TR_CLASS} { font-size: 0.9em; font-weight: 500; }
    `;
    document.head.append(st);
  };

  const collectPending = () => {
    const nodes = [];
    for (const sel of SELECTORS) {
      document.querySelectorAll(sel).forEach((n) => {
        if (n.hasAttribute(MARK)) return;
        const text = (n.innerText || "").trim();
        if (text.length > 1 && text.length < 6000) nodes.push({ el: n, text });
      });
    }
    return nodes.slice(0, 150);
  };

  async function translateBatch(items) {
    const cfg = (await DTA.store.get("cfg")).cfg || {};
    const r = await DTA.bg({
      type: "TRANSLATE",
      payload: { items, targetLang: cfg.targetLang || "简体中文", videoTitle: document.title },
    });
    if (!r.ok) throw new Error(r.error);
    return r.data; // [{i, t}]
  }

  async function sweep() {
    if (!enabled) return;
    const pending = collectPending();
    if (!pending.length) return;
    pending.forEach((p) => p.el.setAttribute(MARK, "1"));
    try {
      const items = pending.map((p, i) => ({ i, text: p.text }));
      const out = await translateBatch(items);
      const byIdx = new Map(out.map((o) => [o.i, o.t]));
      pending.forEach((p) => {
        const tr = byIdx.get(p.i) || "";
        if (!tr || tr === p.text) return;
        const div = document.createElement("div");
        div.className = TR_CLASS;
        div.textContent = tr;
        if (p.el.tagName === "H1") p.el.append(div);
        else p.el.after(div);
      });
    } catch (e) {
      pending.forEach((p) => p.el.removeAttribute(MARK)); // retry next sweep
      DTA.toast(`页面翻译失败：${e.message}`);
    }
  }

  const scheduleSweep = () => {
    clearTimeout(timer);
    timer = setTimeout(sweep, 800);
  };

  DTA.immersive = {
    get enabled() {
      return enabled;
    },
    async toggle() {
      enabled = !enabled;
      if (!enabled) {
        if (observer) observer.disconnect();
        clearTimeout(timer);
        document.querySelectorAll(`.${TR_CLASS}`).forEach((n) => n.remove());
        document.querySelectorAll(`[${MARK}]`).forEach((n) => n.removeAttribute(MARK));
        return false;
      }
      ensureStyle();
      observer = new MutationObserver(scheduleSweep);
      observer.observe(document.body, { childList: true, subtree: true });
      scheduleSweep();
      return true;
    },
  };
})();
