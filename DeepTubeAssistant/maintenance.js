/**
 * DeepTube Assistant — cache maintenance page.
 *
 * Lists every cached transcript with a quality verdict (same gate the content
 * script applies on restore). `maintenance.html` alone reports; adding
 * `?apply=1` downloads a JSON backup of the stale records and removes them,
 * so the next visit re-fetches those videos with the current pipeline.
 */
(async () => {
  const out = document.getElementById('out');
  // ?reloadExt=1 — unpacked extensions reload from disk, same as the
  // chrome://extensions reload button, but reachable from a plain URL.
  if (new URLSearchParams(location.search).get('reloadExt') === '1') {
    out.textContent = '正在重载扩展…（本页会随之关闭）';
    setTimeout(() => chrome.runtime.reload(), 300);
    return;
  }
  const apply = new URLSearchParams(location.search).get('apply') === '1';
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

  let all;
  try {
    all = await chrome.storage.local.get(null);
  } catch (err) {
    out.textContent = `读取存储失败：${err?.message || err}`;
    return;
  }

  const rows = [];
  const staleKeys = [];
  const staleRecords = {};
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith('dta:')) continue;
    const src = value && value.source;
    if (!src || !Array.isArray(src.segments)) {
      rows.push({ key, cls: 'nosrc', verdict: 'no-source', engine: '', segs: 0, maxDur: '', title: (value && value.title) || '' });
      continue;
    }
    const issue = DTA.cacheQuality.check(src);
    const durations = src.segments
      .map((s) => Number(s && s.end) - Number(s && s.start))
      .filter((d) => Number.isFinite(d) && d > 0);
    const maxDur = durations.length ? Math.round(Math.max(...durations)) : 0;
    rows.push({
      key,
      cls: issue ? 'stale' : 'ok',
      verdict: issue ? `STALE(${issue.rule}: ${issue.detail})` : 'ok',
      engine: src.trackName || src.kind || '?',
      segs: src.segments.length,
      maxDur: `max${maxDur}s`,
      title: (value && value.title) || key,
    });
    if (issue) {
      staleKeys.push(key);
      staleRecords[key] = value;
    }
  }
  rows.sort((a, b) => (a.cls === 'ok') - (b.cls === 'ok') || a.key.localeCompare(b.key));

  const okCount = rows.filter((r) => r.cls === 'ok').length;
  const otherCount = rows.length - okCount - staleKeys.length;
  const lines = [];
  lines.push(
    `<div class="sum">MODE=${apply ? 'apply' : 'report'} TOTAL=${rows.length} ` +
    `STALE=${staleKeys.length} OK=${okCount} OTHER=${otherCount}</div>`);
  for (const r of rows) {
    lines.push(
      `<span class="${r.cls}">${esc(r.verdict)}</span> | ${esc(r.key)} | ` +
      `${esc(r.engine)} | ${r.segs}段 | ${esc(r.maxDur)} | ${esc(r.title)}`);
  }

  if (apply && staleKeys.length) {
    // Backup first: a plain a[download] blob needs no extra permission.
    const blob = new Blob([JSON.stringify(staleRecords, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '');
    a.href = URL.createObjectURL(blob);
    a.download = `deeptube-cache-backup-${stamp}.json`;
    document.body.append(a);
    a.click();
    await chrome.storage.local.remove(staleKeys);
    lines.push(`<div class="sum">REMOVED=${staleKeys.length}（备份已下载 deeptube-cache-backup-${stamp}.json）</div>`);
  } else if (!apply && staleKeys.length) {
    lines.push('<div class="sum">要清理请在地址栏 URL 末尾加 ?apply=1 回车（会先下载备份再删除）。</div>');
  }

  out.innerHTML = lines.join('\n');
  document.title = `DTA体检 TOTAL=${rows.length} STALE=${staleKeys.length}${apply ? ' APPLIED' : ''}`;
})();
