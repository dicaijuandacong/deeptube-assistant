/**
 * DeepTube Assistant — transcript formatting + export helpers.
 */
"use strict";
window.DTA = window.DTA || {};

(() => {
  /** "v=NvjT..." watch URL for links. */
  const watchUrl = () => location.origin + location.pathname + location.search;

  DTA.fmt = {
    toSrt(segs, trans = null) {
      return segs
        .map((s, i) => {
          const text = trans && trans[i] && trans[i] !== s.text
            ? `${s.text}\n${trans[i]}`
            : s.text;
          return `${i + 1}\n${DTA.fmtSrt(s.start)} --> ${DTA.fmtSrt(s.end)}\n${text}\n`;
        })
        .join("\n");
    },

    toTxt(segs, trans = null) {
      return segs
        .map((s, i) => {
          const tr = trans && trans[i] && trans[i] !== s.text ? `\n${trans[i]}` : "";
          return `[${DTA.fmtTime(s.start)}] ${s.text}${tr}`;
        })
        .join("\n");
    },

    /**
     * Timestamped transcript for the notes pipeline.
     *
     * The ORIGINAL language only — the translation is not doubled in, so a
     * part stays cheap. Never truncated: the pipeline splits a long
     * transcript into parts instead of dropping the tail of the video.
     */
    transcriptText(segs) {
      return (segs || [])
        .map((s) => `[${DTA.fmtTime(s.start)}] ${s.text}`)
        .join("\n");
    },

    notesToMarkdown(notes, meta) {
      const yid = meta.videoId;
      const link = (sec) => `https://youtu.be/${yid}?t=${Math.floor(sec)}`;
      const out = [];
      out.push(`# ${notes.title || meta.title || "视频笔记"}`, "");
      out.push(`> 来源：[${meta.title || "YouTube 视频"}](${watchUrl()})  `);
      if (meta.author) out.push(`> 频道：${meta.author}  `);
      out.push(`> 生成时间：${new Date().toLocaleString()}（DeepTube Assistant）`, "");
      if (notes.overview) out.push("> **一句话总结**：" + notes.overview, "");
      if (notes.chapters && notes.chapters.length) {
        out.push("## ⏱ 时间轴", "");
        for (const c of notes.chapters) {
          out.push(`- **[${DTA.fmtTime(c.start)}](${link(c.start)}) ${c.title}** — ${c.summary}`);
        }
        out.push("");
      }
      if (notes.keyPoints && notes.keyPoints.length) {
        out.push("## 📌 核心收获（TL;DR）", "");
        for (const k of notes.keyPoints) out.push(`- ${k}`);
        out.push("");
      }
      if (notes.glossary && notes.glossary.length) {
        out.push("## 📖 术语表", "");
        for (const g of notes.glossary) out.push(`- **${g.term}**：${g.explanation}`);
        out.push("");
      }
      if (notes.tags && notes.tags.length) {
        out.push("## 标签", "", notes.tags.map((t) => `#${String(t).replace(/\s+/g, "_")}`).join(" "), "");
      }
      return out.join("\n");
    },
  };
})();
