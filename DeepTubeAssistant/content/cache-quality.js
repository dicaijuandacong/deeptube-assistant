/**
 * DeepTube Assistant — cached-transcript quality gate.
 *
 * UMD like cache.js: attaches DTA.cacheQuality in the browser, module.exports
 * under Node. No chrome.* APIs here.
 *
 * Why this exists: transcripts cached by OLD pipeline versions (local GPU
 * before word timestamps, SenseVoice before punctuation re-segmentation)
 * contain giant unpunctuated blocks. Restoring them silently re-serves a bad
 * experience forever. The gate detects that shape so the record is dropped
 * and the chain re-fetches the video with the current pipeline instead.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DTA = root.DTA || {};
  root.DTA.cacheQuality = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // The current pipeline caps subtitle lines near 6s and YouTube's own cues
  // stay well under ~15s; anything beyond these bounds cannot have come from
  // a healthy source.
  const MAX_SEGMENT_SECONDS = 45;
  const MAX_AVERAGE_SECONDS = 20;
  const MIN_SEGMENTS_FOR_AVERAGE = 5;
  // A single cue holding this much Chinese without any sentence punctuation
  // is a raw ASR dump, not a subtitle line.
  const MAX_UNPUNCTUATED_CJK_CHARS = 60;
  const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
  const SENTENCE_PUNCT_RE = /[。！？；，、：…—,.!?;:]/;

  /**
   * @param {{segments?: Array}} source cached `source` block of a record
   * @returns {null | {rule: string, detail: string}} null when healthy
   */
  function check(source) {
    const segs = source && source.segments;
    if (!Array.isArray(segs) || segs.length === 0) return null;
    let totalDuration = 0;
    let timedCount = 0;
    for (const seg of segs) {
      const start = Number(seg && seg.start);
      const end = Number(seg && seg.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        const duration = end - start;
        if (duration > MAX_SEGMENT_SECONDS) {
          return { rule: 'giant-segment', detail: `${Math.round(duration)}s 单段` };
        }
        totalDuration += duration;
        timedCount += 1;
      }
      const text = String((seg && seg.text) || '');
      const cjkCount = (text.match(CJK_RE) || []).length;
      if (cjkCount >= MAX_UNPUNCTUATED_CJK_CHARS && !SENTENCE_PUNCT_RE.test(text)) {
        return { rule: 'unpunctuated-cjk', detail: `${cjkCount} 字无标点` };
      }
    }
    if (timedCount >= MIN_SEGMENTS_FOR_AVERAGE &&
        totalDuration / timedCount > MAX_AVERAGE_SECONDS) {
      return { rule: 'giant-average', detail: `平均 ${Math.round(totalDuration / timedCount)}s/段` };
    }
    return null;
  }

  return {
    check,
    MAX_SEGMENT_SECONDS,
    MAX_AVERAGE_SECONDS,
    MAX_UNPUNCTUATED_CJK_CHARS,
  };
});
