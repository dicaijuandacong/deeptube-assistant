/**
 * DeepTube Assistant — side panel UI (Shadow DOM so YouTube's CSS cannot
 * touch it and vice versa). main.js drives it through the DTA.panel API.
 */
"use strict";
window.DTA = window.DTA || {};

(() => {
  let host = null;     // outer <div> in the page DOM
  let root = null;     // shadowRoot
  let ui = {};         // cached elements
  const hooks = { action: () => {}, seek: () => {} };

  const CSS = `
    :host { all: initial; font-family: "Segoe UI", system-ui, sans-serif; }
    * { box-sizing: border-box; }
    .launcher {
      position: absolute; right: 0; top: 38%; z-index: 2; pointer-events: auto;
      writing-mode: vertical-rl; padding: 14px 7px; cursor: pointer;
      background: #1d1d1f; color: #fff; border-radius: 8px 0 0 8px;
      font-size: 13px; letter-spacing: 2px; box-shadow: -2px 2px 8px rgba(0,0,0,.4);
      user-select: none;
    }
    .launcher:hover { background: #cf2b2b; }
    .panel {
      position: absolute; right: 12px; top: 64px; z-index: 3; pointer-events: auto;
      width: 400px; max-width: calc(100vw - 24px); height: min(72vh, 760px);
      background: #16181d; color: #e8e8ea; border-radius: 12px;
      display: none; flex-direction: column; overflow: hidden;
      box-shadow: 0 8px 32px rgba(0,0,0,.55);
    }
    .panel.open { display: flex; }
    header { padding: 10px 12px 8px; border-bottom: 1px solid #2a2d34; }
    .title { font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .close { position: absolute; right: 8px; top: 7px; border: 0; background: transparent;
      color: #999; font-size: 20px; cursor: pointer; padding: 0 6px; }
    .close:hover { color: #fff; }
    .sub { font-size: 11px; color: #9aa0aa; margin-top: 2px; }
    nav { display: flex; gap: 4px; padding: 8px 12px 0; }
    nav button {
      flex: 1; padding: 7px 0; border: none; background: #22252c; color: #b8bcc4;
      font-size: 13px; cursor: pointer; border-radius: 6px 6px 0 0;
    }
    nav button.active { background: #2f333c; color: #fff; font-weight: 600; }
    .tab { flex: 1; overflow-y: auto; padding: 10px 12px; display: none; }
    .tab.active { display: block; }
    .row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
    button.act {
      padding: 7px 12px; border: none; border-radius: 7px; cursor: pointer;
      background: #cf2b2b; color: #fff; font-size: 13px; font-weight: 500;
    }
    button.act.secondary { background: #33373f; }
    button.act:disabled { opacity: .5; cursor: wait; }
    input[type=text], select {
      background: #22252c; color: #e8e8ea; border: 1px solid #3a3e47;
      border-radius: 7px; padding: 6px 9px; font-size: 12px;
    }
    .status { font-size: 12px; color: #9aa0aa; min-height: 16px; margin-bottom: 6px; }
    .status.error { color: #ff7b72; }
    .searchrow { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    .searchrow .search { flex: 1; padding: 7px 10px; font-size: 13px; }
    .searchrow .count { font-size: 11.5px; color: #8a919c; white-space: nowrap; }
    .searchrow .clearsrch { background: none; border: none; color: #8a919c; font-size: 16px; cursor: pointer; padding: 2px 8px; line-height: 1; }
    .searchrow .clearsrch:hover { color: #fff; }
    mark { background: #ffd54a; color: #101216; border-radius: 2px; }
    .line.hit { outline: 2px solid #7ab7ff; }
    .line { padding: 7px 8px; border-radius: 7px; cursor: pointer; }
    .line:hover { background: #23262d; }
    .line.cur { background: #2c3140; }
    .ts { color: #7ab7ff; font-size: 12.5px; font-family: Consolas, monospace; margin-right: 8px; }
    .orig { font-size: 16px; line-height: 1.6; color: #e1e5eb; }
    .trans { font-size: 16.5px; line-height: 1.6; color: #FFCB05; margin-top: 3px; }
    .notes h3 { margin: 10px 0 4px; font-size: 13px; color: #7ab7ff; }
    .notes .ov { font-size: 13px; line-height: 1.55; color: #dfe2e8; }
    .ch { padding: 6px 8px; border-radius: 7px; cursor: pointer; }
    .ch:hover { background: #23262d; }
    .kp { display: flex; gap: 8px; font-size: 13px; padding: 3px 0; color: #dfe2e8; }
    .kp::before { content: "•"; color: #cf2b2b; }
    .gl { font-size: 13px; margin: 4px 0; }
    .gl b { color: #FFCB05; }
    .tag { display: inline-block; background: #2a2f3a; border-radius: 999px; padding: 2px 10px; font-size: 12px; margin: 2px; color: #9fc3ff; }
    .toast {
      position: absolute; left: 50%; bottom: 64px; transform: translateX(-50%); pointer-events: none;
      background: #26292f; color: #fff; padding: 9px 16px; border-radius: 8px;
      z-index: 999999; font-size: 13px; box-shadow: 0 4px 16px rgba(0,0,0,.5);
      opacity: 0; transition: opacity .25s;
    }
    .toast.show { opacity: 1; }
  `;

  const HTML = `
    <header>
      <div class="title">DeepTube Assistant</div>
      <div class="sub"></div>
      <button class="close" data-action="close" title="收起面板">×</button>
    </header>
    <nav>
      <button data-tab="subs" class="active">字幕</button>
      <button data-tab="notes">笔记</button>
      <button data-tab="export">导出</button>
      <button data-tab="opts">设置</button>
    </nav>
    <div class="tab active" data-tab="subs">
      <div class="row">
        <button class="act" data-action="load">① 获取字幕</button>
        <select class="langsel"></select>
      </div>
      <div class="row">
        <button class="act secondary" data-action="asr">③ 无字幕？本地 GPU 转写</button>
        <button class="act secondary" data-action="immersive">页面双语</button>
      </div>
      <div class="row">
        <button class="act secondary" data-action="translate">② AI 翻译</button>
        <button class="act secondary" data-action="subs">浮层开关</button>
      </div>
      <div class="searchrow">
        <input type="text" class="search" placeholder="搜索字幕（回车跳到时间点）…">
        <span class="count"></span>
        <button class="clearsrch" title="清空搜索（Esc）">×</button>
      </div>
      <div class="status"></div>
      <div class="list"></div>
    </div>
    <div class="tab" data-tab="notes">
      <div class="row">
        <button class="act" data-action="notes">生成 AI 笔记</button>
        <button class="act secondary" data-action="copyMd">复制 Markdown</button>
      </div>
      <div class="status"></div>
      <div class="notes"></div>
    </div>
    <div class="tab" data-tab="export">
      <div class="row" style="flex-direction:column; align-items:stretch;">
        <button class="act secondary" data-action="exp-srt">SRT 字幕（原文）</button>
        <button class="act secondary" data-action="exp-srt-bi">SRT 字幕（双语）</button>
        <button class="act secondary" data-action="exp-txt">TXT 逐字稿</button>
        <button class="act secondary" data-action="exp-md">Markdown 笔记</button>
      </div>
      <div class="status">需先完成对应步骤（获取字幕 / 翻译 / 生成笔记）</div>
    </div>
    <div class="tab" data-tab="opts">
      <div class="status">在扩展管理页设置 API Key、模型与目标语言。</div>
      <div class="row">
        <button class="act secondary" data-action="open-opts">打开设置页</button>
        <button class="act secondary" data-action="disable">停用扩展</button>
      </div>
    </div>
  `;

  const mount = () => {
    if (host && document.contains(host)) return;
    // YouTube's page CSS must never be able to hide/reposition this host.
    // The host spans the viewport but is click-transparent; only its shadow
    // children receive pointer events.
    host = DTA.el("div", { id: "deeptube-host" });
    host.style.cssText = [
      "all:initial", "display:block", "position:fixed", "inset:0",
      "width:100vw", "height:100vh", "margin:0", "padding:0", "border:0",
      "z-index:2147483647", "pointer-events:none", "visibility:visible",
      "opacity:1", "transform:none", "filter:none", "contain:none", "overflow:visible",
    ].map((rule) => `${rule}!important`).join(";");
    root = host.attachShadow({ mode: "open" });
    const style = DTA.el("style", {}, [CSS]);
    root.append(style, DTA.el("div", { class: "panel" }, []));
    root.querySelector(".panel").innerHTML = HTML;
    const launcher = DTA.el("div", { class: "launcher" }, ["AI 字幕·笔记"]);
    root.append(launcher);
    document.body.append(host);

    const panel = root.querySelector(".panel");
    launcher.addEventListener("click", () => panel.classList.toggle("open"));
    panel.addEventListener("click", (ev) => {
      // Order matters: action buttons live INSIDE [data-tab] containers, so
      // [data-action] must be checked first or the tab branch swallows it.
      const a = ev.target.closest("[data-action]");
      if (a) return hooks.action(a.dataset.action);
      const t = ev.target.closest("nav button[data-tab]");
      if (t) return activateTab(t.dataset.tab);
      const line = ev.target.closest(".line, .ch");
      if (line && line.dataset.t) hooks.seek(Number(line.dataset.t));
    });
    root.querySelector(".search").addEventListener("input", (ev) => {
      hitPos = -1; // a new needle restarts the Enter cycling
      renderList(ev.target.value.trim());
    });
    // YouTube-transcript behavior: Enter jumps through the matches — the
    // video seeks to the match's timestamp and the list scrolls along.
    root.querySelector(".search").addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.target.value = "";
        hitPos = -1;
        renderList("");
        return;
      }
      if (ev.key !== "Enter" || !ui.search || !ui.search.value.trim()) return;
      ev.preventDefault();
      const rows = [...ui.list.querySelectorAll(".line")];
      if (!rows.length) return;
      hitPos = ev.shiftKey
        ? (hitPos <= 0 ? rows.length - 1 : hitPos - 1)
        : (hitPos + 1) % rows.length;
      rows.forEach((r) => r.classList.remove("hit"));
      const row = rows[hitPos];
      row.classList.add("hit");
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      hooks.seek(Number(row.dataset.t) || 0);
    });
    root.querySelector(".clearsrch").addEventListener("click", () => {
      ui.search.value = "";
      hitPos = -1;
      renderList("");
    });

    ui = {
      panel, launcher,
      sub: root.querySelector(".sub"),
      langsel: root.querySelector(".langsel"),
      search: root.querySelector(".search"),
      count: root.querySelector(".count"),
      list: root.querySelector(".list"),
      notes: root.querySelector(".notes"),
      subsStatus: root.querySelector('[data-tab="subs"] ~ * , .tab[data-tab="subs"] .status'),
    };
    // querySelector quirk: grab statuses directly
    ui.subsStatus = panel.querySelector('.tab[data-tab="subs"] .status');
    ui.notesStatus = panel.querySelector('.tab[data-tab="notes"] .status');
    ui.expStatus = panel.querySelector('.tab[data-tab="export"] .status');
  };

  /**
   * Dock the panel into YouTube's own right column (#secondary) so it sits
   * NEXT TO the player like the native transcript sidebar and scrolls with
   * the page. No-op when #secondary is absent (home/search): the floating
   * overlay stays. Safe to call on every video init.
   */
  const dock = () => {
    if (!host || !document.contains(host)) mount();
    const secondary = document.querySelector("ytd-watch-flexy #secondary");
    if (!secondary) return;
    host.style.cssText = [
      "all:initial", "display:block", "position:static",
      "width:100%", "height:auto", "margin:0 0 16px 0", "padding:0", "border:0",
      "pointer-events:auto", "visibility:visible", "opacity:1",
    ].map((rule) => `${rule}!important`).join(";");
    const dockedPanel = root.querySelector(".panel");
    if (dockedPanel) {
      dockedPanel.style.cssText = [
        "position:static", "width:auto", "max-width:100%",
        "height:min(60vh,640px)", "display:flex", "right:auto", "top:auto",
      ].map((rule) => `${rule}!important`).join(";");
      dockedPanel.classList.add("open");
    }
    const dockedLauncher = root.querySelector(".launcher");
    if (dockedLauncher) dockedLauncher.style.display = "none";
    if (host.parentElement !== secondary) secondary.insertBefore(host, secondary.firstChild);
  };

  const activateTab = (name) => {
    root.querySelectorAll("nav button").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === name));
    root.querySelectorAll(".tab").forEach((t) =>
      t.classList.toggle("active", t.dataset.tab === name));
  };

  /* ------------ list rendering ------------ */
  let curSegs = [];
  let curTrans = null; // array aligned with curSegs or null
  let curIndex = -1;
  let hitPos = -1;

  /** Text/mark nodes for one string under the current needle. */
  const markedNodes = (text, needle) =>
    DTA.panelSearch.highlightSegments(text, needle).map(
      (run) => (run.hit ? DTA.el("mark", {}, [run.text]) : run.text));

  const renderList = (filter = "") => {
    if (!ui.list) return;
    const frag = document.createDocumentFragment();
    const needle = (filter || "").trim();
    let shown = 0;
    curSegs.forEach((s, i) => {
      const tr = curTrans ? curTrans[i] : "";
      if (!DTA.panelSearch.matchesLine(s.text, tr, needle)) return;
      shown += 1;
      frag.append(
        DTA.el("div", { class: `line${i === curIndex ? " cur" : ""}`, "data-t": s.start }, [
          DTA.el("span", { class: "ts" }, [DTA.fmtTime(s.start)]),
          DTA.el("div", { class: "orig" }, markedNodes(s.text, needle)),
          tr ? DTA.el("div", { class: "trans" }, markedNodes(tr, needle)) : null,
        ])
      );
    });
    ui.list.replaceChildren(frag);
    if (ui.count) {
      ui.count.textContent = needle
        ? (shown ? `${shown} 条匹配` : "无匹配")
        : "";
    }
  };

  /* ------------ public API ------------ */
  DTA.panel = {
    mount,
    dock,
    open() {
      mount();
      ui.panel.classList.add("open");
    },
    close() {
      if (ui.panel) ui.panel.classList.remove("open");
    },
    toggle() {
      mount();
      ui.panel.classList.toggle("open");
    },
    destroy() {
      if (host) host.remove();
      host = null;
      root = null;
      ui = {};
    },
    onAction: (fn) => (hooks.action = fn),
    onSeek: (fn) => (hooks.seek = fn),
    setStatus(tab, text, isError = false) {
      const node = tab === "notes" ? ui.notesStatus : tab === "export" ? ui.expStatus : ui.subsStatus;
      if (!node) return;
      node.textContent = text || "";
      node.classList.toggle("error", isError);
    },
    setVideoMeta(title, trackName) {
      mount();
      ui.sub.textContent = trackName ? `${title} · ${trackName}` : title;
    },
    setLanguages(tracks, current, defaultIdx) {
      mount();
      ui.langsel.replaceChildren(
        ...tracks.map((t) =>
          DTA.el("option", { value: t.lang }, [`${t.name}${t.kind === "asr" ? " (自动)" : ""}`]))
      );
      if (current) ui.langsel.value = current;
      else if (Number.isInteger(defaultIdx) && tracks[defaultIdx]) {
        ui.langsel.selectedIndex = defaultIdx;
      }
    },
    getSelectedLanguage: () => (ui.langsel ? ui.langsel.value : ""),
    setSegments(segs, trans = null) {
      curSegs = segs;
      curTrans = trans;
      curIndex = -1;
      renderList();
    },
    setTranslations(trans) {
      curTrans = trans;
      renderList(ui.search ? ui.search.value.trim() : "");
    },
    highlight(index) {
      if (index === curIndex || !ui.list) return;
      curIndex = index;
      const prev = ui.list.querySelector(".line.cur");
      if (prev) prev.classList.remove("cur");
      const rows = ui.list.querySelectorAll(".line");
      const row = rows[index];
      if (row) {
        row.classList.add("cur");
        row.scrollIntoView({ block: "nearest" });
      }
    },
    setBusy(action, busy) {
      const btn = root && root.querySelector(`[data-action="${action}"]`);
      if (btn) btn.disabled = !!busy;
    },
    renderNotes(notes) {
      mount();
      const n = DTA.el("div", { class: "notes" });
      n.append(DTA.el("div", { class: "ov" }, [notes.overview || ""]));
      if (notes.chapters && notes.chapters.length) {
        n.append(DTA.el("h3", {}, ["时间轴（点击跳转）"]));
        for (const c of notes.chapters) {
          n.append(
            DTA.el("div", { class: "ch", "data-t": c.start }, [
              DTA.el("span", { class: "ts" }, [DTA.fmtTime(c.start)]),
              DTA.el("b", {}, [c.title]),
              DTA.el("div", { class: "ov" }, [c.summary]),
            ])
          );
        }
      }
      if (notes.keyPoints && notes.keyPoints.length) {
        n.append(DTA.el("h3", {}, ["要点"]));
        for (const k of notes.keyPoints) n.append(DTA.el("div", { class: "kp" }, [k]));
      }
      if (notes.glossary && notes.glossary.length) {
        n.append(DTA.el("h3", {}, ["术语表"]));
        for (const g of notes.glossary) {
          n.append(DTA.el("div", { class: "gl" }, [DTA.el("b", {}, [g.term + "："]), g.explanation]));
        }
      }
      if (notes.tags && notes.tags.length) {
        n.append(DTA.el("h3", {}, ["标签"]));
        const wrap = DTA.el("div", {});
        for (const t of notes.tags) wrap.append(DTA.el("span", { class: "tag" }, [t]));
        n.append(wrap);
      }
      ui.notes.replaceChildren(n);
      activateTab("notes");
    },
  };

  DTA.toast = (text, ms = 2600) => {
    mount();
    let t = root.querySelector(".toast");
    if (!t) {
      t = DTA.el("div", { class: "toast" });
      root.append(t);
    }
    t.textContent = text;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), ms);
  };
})();
