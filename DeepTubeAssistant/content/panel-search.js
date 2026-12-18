/**
 * DeepTube Assistant — subtitle search matching (pure, no DOM).
 *
 * UMD like cache.js: DTA.panelSearch in the browser, module.exports under
 * Node. The panel turns these descriptors into text/mark nodes; being pure
 * keeps the matching rules testable without a DOM.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DTA = root.DTA || {};
  root.DTA.panelSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /**
   * Case-insensitive: YouTube's transcript search matches regardless of
   * case; a case-sensitive match would make the box feel broken to a user
   * typing "gdp" against "GDP".
   */
  const contains = (text, needle) => {
    if (!needle) return false;
    return String(text || '').toLowerCase().includes(needle.toLowerCase());
  };

  /** Does this line match (its original text or its translation)? */
  const matchesLine = (segText, transText, needle) =>
    !needle || contains(segText, needle) || contains(transText, needle);

  /**
   * Split `text` into plain/hit runs around every (case-insensitive)
   * occurrence of `needle`.
   * @returns {Array<{hit: boolean, text: string}>} empty needle -> [{hit:false, text}]
   */
  const highlightSegments = (text, needle) => {
    const source = String(text || '');
    const nl = String(needle || '').toLowerCase();
    if (!nl) return [{ hit: false, text: source }];
    const lower = source.toLowerCase();
    const out = [];
    let pos = 0;
    for (;;) {
      const at = lower.indexOf(nl, pos);
      if (at < 0) {
        if (pos < source.length) out.push({ hit: false, text: source.slice(pos) });
        break;
      }
      if (at > pos) out.push({ hit: false, text: source.slice(pos, at) });
      out.push({ hit: true, text: source.slice(at, at + nl.length) });
      pos = at + nl.length;
    }
    return out.length ? out : [{ hit: false, text: '' }];
  };

  /** The start time to seek to for a matched line. */
  const seekTime = (seg) => Number(seg && seg.start) || 0;

  return { contains, matchesLine, highlightSegments, seekTime };
});
