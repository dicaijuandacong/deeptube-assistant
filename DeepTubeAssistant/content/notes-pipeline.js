/**
 * DeepTube Assistant — the checkpointed notes pipeline.
 *
 * A long video is split into parts (20 minutes OR 24,000 characters,
 * whichever comes first). Every part is summarised on its own, the part
 * result is checkpointed, and a final merge turns the part results into ONE
 * note. The transcript is NEVER truncated: it is only split, so the tail of
 * the video is always processed.
 *
 * Three rules the pipeline guarantees:
 *   - coverage: every cue belongs to exactly one part, and the last part
 *     always reaches its checkpoint;
 *   - honest timestamps: the part results keep their own (real) video
 *     times, the merge may re-title them but may never move or invent one;
 *   - bounded cost: the merge request never grows past its budget (long
 *     videos are merged in groups) and the note never grows into a wall of
 *     near-duplicates.
 *
 * Plain no-build UMD: the browser global is `DTA.notesPipeline`, the Node
 * unit tests use `module.exports`. No chrome.* and no DOM here.
 */
"use strict";
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DTA = root.DTA || {};
  root.DTA.notesPipeline = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const DEFAULT_MAX_SECONDS = 1200;   // 20 minutes
  const DEFAULT_MAX_CHARS = 24000;
  const CONTEXT_CUES = 2;             // trailing cues carried into the next part
  const TIMESTAMP_TOLERANCE = 15;     // seconds a merged timestamp may differ from a part one
  const CUE_OVERHEAD = 12;            // "[h:mm:ss] " plus the newline of one cue
  const HEADER_OVERHEAD = 240;        // the "Video:/Channel:/Part x/y" lines of the prompt

  /** The serialized part results that fit into ONE merge request. */
  const MERGE_BUDGET_CHARS = 40000;
  /** The parts one intermediate merge takes. */
  const MERGE_GROUP_SIZE = 10;
  /** How often the merge may be split into groups of groups. */
  const MERGE_MAX_DEPTH = 3;
  /** The upper bound of the note's key points and glossary entries. */
  const MAX_KEY_POINTS = 30;
  const MAX_GLOSSARY = 30;
  /** How alike two texts must be to count as the same point. */
  const SIMILARITY_THRESHOLD = 0.7;

  /** The function words that must not decide whether two points are the same. */
  const STOPWORDS = new Set([
    "about", "after", "also", "been", "being", "both", "each", "from", "have", "into",
    "more", "most", "much", "only", "other", "over", "same", "some", "such", "than",
    "that", "their", "them", "then", "there", "these", "they", "this", "those", "used",
    "using", "very", "want", "will", "with", "what", "when", "where", "which", "while",
    "your", "does", "doing", "just", "like", "made", "make", "part", "take", "takes",
  ]);

  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  };

  /** What one cue costs in the character budget. */
  const cueCost = (segment) => String((segment && segment.text) || "").length + CUE_OVERHEAD;

  /** The text without case, spaces and punctuation. */
  const normalizeText = (text) => String(text == null ? "" : text)
    .toLowerCase()
    .replace(/[\s　]+/g, "")
    .replace(/[.,;:!?"'()[\]{}，。；：！？、（）「」【】…—·\-_/\\]/g, "");

  /** The distinctive words of a text: Latin words and CJK bigrams. */
  const keywordsOf = (text) => {
    const normalized = String(text == null ? "" : text).toLowerCase();
    const keywords = new Set();
    for (const word of normalized.match(/[a-z0-9]{4,}/g) || []) {
      if (!STOPWORDS.has(word)) keywords.add(word);
    }
    for (const run of normalized.match(/[一-鿿]{2,}/g) || []) {
      for (let i = 0; i + 2 <= run.length; i++) keywords.add(run.slice(i, i + 2));
    }
    return keywords;
  };

  /** How much of the smaller text is covered by the larger one (0..1). */
  const similarity = (a, b) => {
    const ka = keywordsOf(a);
    const kb = keywordsOf(b);
    if (!ka.size || !kb.size) return 0;
    let shared = 0;
    for (const keyword of ka) if (kb.has(keyword)) shared++;
    return shared / Math.min(ka.size, kb.size);
  };

  /** The chapters of a list of parts. */
  const chaptersOf = (parts) => {
    const out = [];
    for (const part of Array.isArray(parts) ? parts : []) {
      const list = part && Array.isArray(part.chapters) ? part.chapters : [];
      for (const chapter of list) {
        if (chapter && typeof chapter === "object") out.push(chapter);
      }
    }
    return out;
  };

  /**
   * Split the transcript into parts.
   *
   * A part closes when it would grow past `maxSeconds` of video time or past
   * `maxChars` of transcript — whichever comes first. The prompt overhead
   * (the header and the two context cues of the previous part) is subtracted
   * from the character budget, so the request never outgrows the budget.
   * A cue is never discarded: a cue that does not fit opens the next part
   * (even if it does not fit on its own).
   *
   * @returns {Array<{index,total,start,end,segments,context,chars,overhead}>}
   */
  function buildNotesChunks(segments, maxSeconds = DEFAULT_MAX_SECONDS, maxChars = DEFAULT_MAX_CHARS) {
    const list = Array.isArray(segments) ? segments : [];
    const seconds = Number.isFinite(maxSeconds) && maxSeconds > 0 ? maxSeconds : DEFAULT_MAX_SECONDS;
    const chars = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
    const chunks = [];
    let current = null;

    const open = (segment, context) => {
      const cues = Array.isArray(context) ? context : [];
      current = {
        index: chunks.length,
        start: num(segment && segment.start),
        end: num(segment && segment.end),
        segments: [],
        context: cues,
        chars: 0,
        overhead: HEADER_OVERHEAD + cues.reduce((sum, cue) => sum + cueCost(cue), 0),
      };
    };
    const close = () => {
      chunks.push(current);
      current = null;
    };

    for (const segment of list) {
      if (!segment || typeof segment !== "object") continue;
      if (!current) open(segment, []);
      const overTime = num(segment.start) - current.start >= seconds;
      const overChars = current.chars + cueCost(segment) + current.overhead > chars;
      if (current.segments.length && (overTime || overChars)) {
        const previous = current;
        close();
        // the two closing cues of the previous part go along as context
        open(segment, previous.segments.slice(-CONTEXT_CUES));
      }
      current.segments.push(segment);
      current.chars += cueCost(segment);
      current.end = Math.max(current.end, num(segment.end));
    }
    if (current && current.segments.length) close();

    for (const chunk of chunks) chunk.total = chunks.length;
    return chunks;
  }

  /**
   * The chapter timeline of the final note.
   *
   * A merged chapter may only use a timestamp the parts know: it is snapped
   * onto the nearest part timestamp (within the tolerance) or dropped. Two
   * merged chapters of the same moment cannot both survive. Every part
   * chapter the merge dropped is added back — so the end of the video always
   * keeps its own chapter.
   *
   * @param {Array} mergedChapters the chapters the model wrote
   * @param {Array} knownChapters the chapters the parts reported (the truth)
   */
  function mergeChapterTimeline(mergedChapters, knownChapters, tolerance = TIMESTAMP_TOLERANCE) {
    const known = (Array.isArray(knownChapters) ? knownChapters : [])
      .filter((chapter) => chapter && typeof chapter === "object")
      .map((chapter) => ({
        start: Number(chapter.start),
        title: String(chapter.title ?? ""),
        summary: String(chapter.summary ?? ""),
      }))
      .filter((chapter) => Number.isFinite(chapter.start));
    const knownStarts = known.map((chapter) => chapter.start);
    const nearest = (start) => {
      let best = null;
      for (const known_start of knownStarts) {
        if (best === null || Math.abs(known_start - start) < Math.abs(best - start)) best = known_start;
      }
      return best;
    };

    const kept = [];
    const keptStarts = new Set();
    for (const chapter of Array.isArray(mergedChapters) ? mergedChapters : []) {
      if (!chapter || typeof chapter !== "object") continue;
      const start = Number(chapter.start);
      if (!Number.isFinite(start)) continue;
      const snapped = nearest(start);
      if (snapped === null || Math.abs(snapped - start) > tolerance) continue;  // invented
      if (keptStarts.has(snapped)) continue;                                   // one moment, one chapter
      keptStarts.add(snapped);
      kept.push({
        start: snapped,
        title: String(chapter.title ?? ""),
        summary: String(chapter.summary ?? ""),
      });
    }
    for (const chapter of known) {
      if (keptStarts.has(chapter.start)) continue;
      keptStarts.add(chapter.start);
      kept.push({ start: chapter.start, title: chapter.title, summary: chapter.summary });
    }
    return kept;
  }

  /**
   * Two lists of strings: the second one only adds what the first one does
   * not cover yet. A part point is dropped when the note already carries a
   * point with the same text or a point that says the same thing. The result
   * is capped, so the note never becomes a wall of near-duplicates.
   */
  function unionStrings(primary, secondary, options = {}) {
    const { limit = Infinity, threshold = SIMILARITY_THRESHOLD } = options;
    const out = [];
    const seen = new Set();
    const add = (item, checkSimilar) => {
      const text = String(item == null ? "" : item).trim();
      if (!text || out.length >= limit) return;
      const key = normalizeText(text);
      if (!key || seen.has(key)) return;
      if (checkSimilar && out.some((other) => similarity(other, text) >= threshold)) return;
      seen.add(key);
      out.push(text);
    };
    for (const item of Array.isArray(primary) ? primary : []) add(item, false);
    for (const item of Array.isArray(secondary) ? secondary : []) add(item, true);
    return out;
  }

  /** Two lists of glossary entries, the second one only adds missing terms. */
  function unionGlossary(primary, secondary, options = {}) {
    const { limit = MAX_GLOSSARY } = options;
    const out = [];
    const seen = new Set();
    const add = (entry) => {
      if (!entry || typeof entry !== "object" || out.length >= limit) return;
      const term = String(entry.term ?? "").trim();
      const key = normalizeText(term);
      if (!term || !key || seen.has(key)) return;
      seen.add(key);
      out.push({ term, explanation: String(entry.explanation ?? "") });
    };
    for (const entry of Array.isArray(primary) ? primary : []) add(entry);
    for (const entry of Array.isArray(secondary) ? secondary : []) add(entry);
    return out;
  }

  /**
   * Bring a note into the shape the renderer and the exporter expect:
   * finite chapter starts inside the known bounds, chapters sorted ascending
   * and free of duplicates, plain strings everywhere else.
   *
   * A chapter beyond the known bound is DROPPED, not clamped: clamping would
   * invent a chapter at the end of the video.
   *
   * @param {object} notes  the note
   * @param {number} duration the video duration (0 when unknown)
   * @param {object} [options] { maxStart } — the last cue of the video, used
   *        as the bound when the duration is unknown
   */
  function normalizeNotes(notes, duration, options = {}) {
    const source = notes && typeof notes === "object" ? notes : {};
    const known = Number.isFinite(duration) && duration > 0 ? duration
      : (Number.isFinite(options.maxStart) && options.maxStart >= 0 ? options.maxStart : null);

    const chapters = [];
    const seenChapters = new Set();
    for (const chapter of Array.isArray(source.chapters) ? source.chapters : []) {
      if (!chapter || typeof chapter !== "object") continue;
      let start = Number(chapter.start);
      if (!Number.isFinite(start)) start = 0;
      if (start < 0) start = 0;
      if (known !== null && start > known) continue;          // beyond the video: drop it
      const title = String(chapter.title ?? "");
      const summary = String(chapter.summary ?? "");
      const key = `${start}|${title}`;
      if (seenChapters.has(key)) continue;
      seenChapters.add(key);
      chapters.push({ start, title, summary });
    }
    // A stable sort by start only: chapters that share a start keep the
    // order the model gave them.
    chapters.sort((a, b) => a.start - b.start);

    return {
      title: String(source.title ?? ""),
      overview: String(source.overview ?? ""),
      chapters,
      keyPoints: unionStrings(source.keyPoints, [], { limit: MAX_KEY_POINTS }),
      glossary: unionGlossary(source.glossary, [], { limit: MAX_GLOSSARY }),
      tags: unionStrings(source.tags, [], { limit: MAX_KEY_POINTS }),
    };
  }

  /** Split the parts into groups that fit into one merge request. */
  function groupParts(parts, budget, groupSize) {
    const groups = [];
    let current = [];
    let size = 0;
    for (const part of parts) {
      const partSize = JSON.stringify(part).length + 1;
      if (current.length && (current.length >= groupSize || size + partSize > budget)) {
        groups.push(current);
        current = [];
        size = 0;
      }
      current.push(part);
      size += partSize;
    }
    if (current.length) groups.push(current);
    return groups;
  }

  /**
   * Merge the part results — in groups when they do not fit into one
   * request. The groups are merged into intermediate notes first; every
   * intermediate keeps the chapter times of the parts it covers, so the
   * final merge still snaps onto the times the parts reported.
   */
  async function mergeParts(parts, requestMerge, options = {}) {
    const {
      budget = MERGE_BUDGET_CHARS,
      groupSize = MERGE_GROUP_SIZE,
      maxDepth = MERGE_MAX_DEPTH,
      depth = 0,
    } = options;
    if (parts.length <= 1) return null;
    if (JSON.stringify(parts).length <= budget) return requestMerge(parts);
    if (depth >= maxDepth) {
      throw new Error("NOTES_MERGE_TOO_LARGE: 视频太长，无法一次性汇总（请缩短视频或分段生成笔记）");
    }
    const groups = groupParts(parts, budget, groupSize);
    if (groups.length >= parts.length) {
      throw new Error("NOTES_MERGE_TOO_LARGE: 视频太长，无法一次性汇总（请缩短视频或分段生成笔记）");
    }
    const intermediates = [];
    for (const group of groups) {
      if (group.length === 1) {
        intermediates.push(group[0]);
        continue;
      }
      const merged = (await requestMerge(group)) || {};
      intermediates.push({
        ...merged,
        chapters: mergeChapterTimeline(merged.chapters, chaptersOf(group)),
        keyPoints: unionStrings(merged.keyPoints, group.flatMap((p) => p.keyPoints || []), {
          limit: MAX_KEY_POINTS,
        }),
        glossary: unionGlossary(merged.glossary, group.flatMap((p) => p.glossary || []), {
          limit: MAX_GLOSSARY,
        }),
      });
    }
    return mergeParts(intermediates, requestMerge, { ...options, depth: depth + 1 });
  }

  /**
   * Run the whole notes pipeline.
   *
   * @param {object} options
   * @param {Array}  options.segments      the ORIGINAL transcript cues
   * @param {number} options.duration      video duration in seconds
   * @param {Function} options.requestChunk (chunk) => Promise<notes>
   * @param {Function} options.requestMerge (parts) => Promise<notes>
   * @param {Function} [options.onCheckpoint] (checkpoint) => Promise<void>
   * @param {Array}  [options.checkpoints] parts that are already done
   * @returns {Promise<object>} the final note
   */
  async function generateCompleteNotes(options = {}) {
    const {
      segments = [],
      duration = 0,
      requestChunk,
      requestMerge,
      onCheckpoint = null,
      checkpoints = [],
      maxSeconds = DEFAULT_MAX_SECONDS,
      maxChars = DEFAULT_MAX_CHARS,
      mergeBudget = MERGE_BUDGET_CHARS,
      mergeGroupSize = MERGE_GROUP_SIZE,
      mergeMaxDepth = MERGE_MAX_DEPTH,
    } = options || {};
    if (typeof requestChunk !== "function") throw new TypeError("requestChunk must be a function");
    if (typeof requestMerge !== "function") throw new TypeError("requestMerge must be a function");

    const chunks = buildNotesChunks(segments, maxSeconds, maxChars);
    const done = new Map();
    for (const checkpoint of Array.isArray(checkpoints) ? checkpoints : []) {
      if (!checkpoint || !Number.isInteger(checkpoint.index)) continue;
      if (!checkpoint.notes || typeof checkpoint.notes !== "object") continue;
      // A checkpoint of a different partition (another chunking) says nothing
      // about this one — that part is done again.
      if (checkpoint.total !== undefined && checkpoint.total !== chunks.length) continue;
      done.set(checkpoint.index, checkpoint.notes);
    }

    const parts = [];
    for (const chunk of chunks) {
      let part = done.get(chunk.index);
      const reused = Boolean(part);
      if (!part) {
        part = await requestChunk(chunk, chunk.index);
        if (!part || typeof part !== "object") {
          throw new Error(`NOTES_CHUNK_FAILED:${chunk.index}`);
        }
      }
      parts.push({
        ...part,
        index: chunk.index,
        total: chunk.total,
        start: chunk.start,
        end: chunk.end,
      });
      // Only a part that was really requested is checkpointed again.
      if (!reused && typeof onCheckpoint === "function") {
        await onCheckpoint({
          index: chunk.index,
          total: chunk.total,
          start: chunk.start,
          end: chunk.end,
          notes: part,
        }, chunk);
      }
    }

    // The truth about the timeline: every chapter time a part reported.
    const knownChapters = chaptersOf(parts);
    let merged = {};
    if (parts.length <= 1) {
      // One part IS the whole video — a merge would only cost a second call.
      merged = parts[0] || {};
    } else {
      merged = (await mergeParts(parts, requestMerge, {
        budget: mergeBudget, groupSize: mergeGroupSize, maxDepth: mergeMaxDepth,
      })) || {};
    }

    const partKeyPoints = parts.flatMap((part) => (Array.isArray(part.keyPoints) ? part.keyPoints : []));
    const partGlossary = parts.flatMap((part) => (Array.isArray(part.glossary) ? part.glossary : []));
    const cues = Array.isArray(segments) ? segments.filter((s) => s && typeof s === "object") : [];
    const lastCue = cues.length ? cues[cues.length - 1] : null;

    return normalizeNotes({
      ...merged,
      chapters: mergeChapterTimeline(merged.chapters, knownChapters),
      // A merge may consolidate but must not lose a part's findings — the
      // ending of the video has to survive into the final note.
      keyPoints: unionStrings(merged.keyPoints, partKeyPoints, { limit: MAX_KEY_POINTS }),
      glossary: unionGlossary(merged.glossary, partGlossary, { limit: MAX_GLOSSARY }),
    }, duration, { maxStart: lastCue ? num(lastCue.end) : undefined });
  }

  return {
    DEFAULT_MAX_SECONDS,
    DEFAULT_MAX_CHARS,
    CONTEXT_CUES,
    TIMESTAMP_TOLERANCE,
    MERGE_BUDGET_CHARS,
    MERGE_GROUP_SIZE,
    MERGE_MAX_DEPTH,
    MAX_KEY_POINTS,
    MAX_GLOSSARY,
    SIMILARITY_THRESHOLD,
    buildNotesChunks,
    normalizeNotes,
    mergeChapterTimeline,
    unionStrings,
    unionGlossary,
    generateCompleteNotes,
  };
});
