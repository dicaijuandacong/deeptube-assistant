/**
 * DeepTube Assistant — the missing-line repair for translations.
 *
 * Plain no-build UMD: attaches to the global `DTA` namespace in the browser
 * (content script AND the service worker, which loads it with
 * `importScripts`) and exports the same API via module.exports under Node
 * (unit tests). Pure functions only — no chrome.* APIs, no network.
 *
 * A model asked to translate N numbered lines regularly returns fewer than N
 * of them: a line is skipped, truncated to nothing, or answered with a
 * blank. Those lines are invisible in the merged result unless somebody
 * looks for them, and the user then sees a mix of two languages without
 * being told. This module makes the gap explicit:
 *
 *   missingItems(input, output)  -> the input lines with no usable
 *                                   translation in the output;
 *   mergeByIndex(input, output)  -> the merged lines in the input order,
 *                                   plus the lines that are still missing.
 *
 * The input lines look like {i, text}, the model output like {i, t}.
 *
 * The index rule lives HERE and only here: the service worker matches the
 * model's answer with `toIndex`, and the content side merges with it, so
 * the two can never drift apart.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DTA = root.DTA || {};
  root.DTA.translation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * A usable translation: a string with something in it. A blank answer is
   * as good as no answer.
   */
  function isUsable(value) {
    return typeof value === 'string' && value.trim() !== '';
  }

  /**
   * The index of an item, tolerating the numeric strings a model sometimes
   * sends. Returns null when the value cannot be an index at all.
   */
  function toIndex(value) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
    return null;
  }

  /**
   * The output items by index. The LAST item of an index wins, so a model
   * that repeats a line does not undo its own earlier answer.
   */
  function indexMap(output) {
    const map = new Map();
    for (const item of output || []) {
      if (!item || typeof item !== 'object') continue;
      const index = toIndex(item.i);
      if (index === null) continue;
      map.set(index, item.t);
    }
    return map;
  }

  /**
   * The input lines that have no usable translation in the output.
   *
   * A line is missing when the output has no entry for its index, or when
   * that entry is empty. Output lines that were never asked for are ignored.
   * The returned entries are the input entries themselves.
   */
  function missingItems(input, output) {
    const map = indexMap(output);
    return (input || []).filter((item) => {
      if (!item || typeof item !== 'object') return false;
      const index = toIndex(item.i);
      if (index === null) return true;      // no index, so no translation
      if (!map.has(index)) return true;
      return !isUsable(map.get(index));
    });
  }

  /**
   * Merge the translations into the input lines, by index.
   *
   * The result keeps the input order and the input length: a line without a
   * usable translation keeps its original text. `missing` reports the lines
   * that are still untranslated, so the caller can say so out loud.
   */
  function mergeByIndex(input, output) {
    const map = indexMap(output);
    const items = (input || []).map((item) => {
      const index = toIndex(item && item.i);
      const translated = index === null ? undefined : map.get(index);
      return {
        i: item ? item.i : undefined,
        t: isUsable(translated) ? translated : (item ? item.text : ''),
      };
    });
    const missing = missingItems(input, output);
    return { items, missing, missingCount: missing.length };
  }

  // The public surface is exactly what the extension uses: the service
  // worker matches the model's answer with `toIndex`, the content script
  // finds and merges the gaps with `missingItems` / `mergeByIndex`.
  // `isUsable` and `indexMap` stay internal.
  return { toIndex, missingItems, mergeByIndex };
});
