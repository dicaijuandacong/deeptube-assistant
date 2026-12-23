/**
 * Task 6 — the integration guard for the content side.
 *
 * These tests drive the REAL main.js (plus cache.js and translation-core.js)
 * in a sandbox with a fake panel, a fake service worker and a fake
 * storage, so the delivered patch is proved before it is applied:
 *
 *   - one follow-up request carries nothing but the skipped lines;
 *   - the merge is by index, so a repaired line lands on its own line;
 *   - a line that stays untranslated keeps its original text and is
 *     counted out loud;
 *   - a storage quota failure prunes the inactive records, retries once,
 *     and — when it still fails — says so instead of losing the cache
 *     quietly.
 *
 * The patch may not be applied yet: until it is, these tests skip
 * themselves instead of failing the suite. `DTA_MAIN_FILE` points the
 * suite at another copy — that is how the patch is dry-run.
 *
 * Run: node --test tests/*.test.mjs
 */
import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_DIR = join(ROOT, 'DeepTubeAssistant');
const MAIN_PATH = process.env.DTA_MAIN_FILE || join(EXTENSION_DIR, 'content', 'main.js');
const MAIN_SOURCE = readFileSync(MAIN_PATH, 'utf8');

/**
 * The patch is present when the repair and the quota handling are in.
 * The marker is the merge itself — `mergeByIndex` is what carries the
 * missing lines and keeps the original text for the ones that stay
 * untranslated.
 */
const HAS_REPAIR = MAIN_SOURCE.includes('DTA.translation.mergeByIndex');
const HAS_QUOTA = MAIN_SOURCE.includes('pruneInactiveRecords');

const SEGMENTS = [
  { start: 0, end: 2, text: 'first line' },
  { start: 2, end: 4, text: 'second line' },
  { start: 4, end: 6, text: 'third line' },
];

/**
 * main.js in a sandbox: a fake panel that records what the user would
 * see, a fake storage and a fake service worker that answers the TRANSLATE
 * (and NOTES_*) messages in order.
 *
 * Options:
 *   - `cfg`      overrides for the stored configuration;
 *   - `onGet`    called before every storage read (keys, storage) — the
 *                way to make a second read see what "another tab" wrote;
 *   - `asrStart` the fake `DTA.asr.start` (the ASR controller is not loaded).
 */
function createContentScript({
  answers = [], storage = new Map(), cfg: cfgOverrides = {}, onGet = null, asrStart = null,
  asrResume = null,
  noCaptions = false,
  serialize = false,
  asrStream = null,
} = {}) {
  const statuses = [];
  const toasts = [];
  const translations = [];
  const removed = [];
  const calls = [];
  const rpcCalls = [];
  const shown = { segments: [], notes: [] };
  let quotaMode = null;   // null | 'once' | 'always'
  let quotaMessage = 'QUOTA_BYTES quota exceeded';
  let capturedAsrDeps = null;

  /**
   * chrome.storage.local keeps JSON: objects come back with their keys SORTED
   * ({start, end, text} -> {end, start, text}) and always as fresh copies.
   * `serialize` makes the fake storage behave the same way.
   */
  const chromeRoundTrip = serialize ? (value) => JSON.parse(JSON.stringify(value, (_key, item) =>
    (item && typeof item === 'object' && !Array.isArray(item))
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item)) : null;
  const pick = (value) => (chromeRoundTrip ? chromeRoundTrip(value) : value);

  const store = {
    get: async (keys) => {
      if (onGet) await onGet(keys, storage, statuses);
      if (keys === null || keys === undefined) {
        return Object.fromEntries([...storage].map(([key, value]) => [key, pick(value)]));
      }
      if (typeof keys === 'string') return storage.has(keys) ? { [keys]: pick(storage.get(keys)) } : {};
      if (Array.isArray(keys)) {
        return Object.fromEntries(keys.filter((k) => storage.has(k)).map((k) => [k, pick(storage.get(k))]));
      }
      return {};
    },
    set: async (obj) => {
      if (quotaMode === 'always') throw new Error(quotaMessage);
      if (quotaMode === 'once') {
        quotaMode = null;
        throw new Error(quotaMessage);
      }
      if (serialize) {
        for (const [key, value] of Object.entries(obj)) {
        }
      }
      for (const [key, value] of Object.entries(obj)) storage.set(key, pick(value));
    },
  };

  const panel = {
    mount() {}, open() {}, close() {}, toggle() {}, destroy() {},
    onAction() {}, onSeek() {}, getSelectedLanguage: () => null,
    setLanguages() {},
    setSegments(segs, trans = null) { shown.segments.push({ segs, trans }); },
    setVideoMeta() {},
    renderNotes(notes) { shown.notes.push(notes); },
    setBusy() {},
    setStatus: (tab, text, isError = false) => statuses.push({ tab, text, isError }),
    setTranslations: (items) => translations.push(items),
  };

  /** A one-part note: the pipeline skips the merge for a short video. */
  const note = { title: '分段标题', overview: '分段概述', chapters: [], keyPoints: [], glossary: [], tags: [] };
  const bg = async (message) => {
    if (message.type === 'TRANSLATE') {
      calls.push(message.payload);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return typeof answer === 'function' ? answer(message.payload) : answer;
    }
    if (message.type === 'NOTES_CHUNK') return { ok: true, data: note };
    if (message.type === 'NOTES_MERGE') return { ok: true, data: note };
    return { ok: false, error: `UNEXPECTED_${message.type}` };
  };

  const sandbox = {
    console, Promise, Error, Object, Array, Number, String, Boolean, Math, Date,
    JSON, Set, Map, RegExp, URL,
    // Real timers, but capped: production sleeps (the audio-capture retry
    // waits 1.5 s) must settle in tests without slowing the suite.
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 25)),
    clearTimeout,
    crypto: { randomUUID: () => 'test-instance-id' },
    navigator: {},
    location: { search: '?v=vid0000000A', pathname: '/watch', origin: 'https://www.youtube.com' },
    document: {
      readyState: 'complete',
      addEventListener() {},
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {}, click() {} }),
    },
    chrome: {
      storage: {
        local: {
          get: store.get,
          set: store.set,
          remove: async (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            removed.push(...list);
            for (const key of list) storage.delete(key);
          },
        },
        onChanged: { addListener() {} },
      },
      runtime: {
        onMessage: { addListener(fn) { sandbox.__listener = fn; } },
        getURL: (path) => `chrome-extension://test/${path}`,
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.open = () => null;

  sandbox.DTA = {
    cache: require(join(EXTENSION_DIR, 'content', 'cache.js')),
    translation: require(join(EXTENSION_DIR, 'content', 'translation-core.js')),
    notesPipeline: require(join(EXTENSION_DIR, 'content', 'notes-pipeline.js')),
    getVideoId: () => 'vid0000000A',
    findVideoEl: () => null,
    store: {
      get: async (keys) => {
        if (keys === 'cfg') {
          return { cfg: { targetLang: '简体中文', apiKey: 'test-key-placeholder', enabled: true, onlyNoCaptions: true, autoModeV3: 1, autoLoad: false, autoTranslate: false, autoAsr: false, ...cfgOverrides } };
        }
        return store.get(keys);
      },
      set: store.set,
    },
    panel,
    subs: { setEnabled() {}, attach() {}, setTranslations() {}, enabled: true },
    immersive: { enabled: false, toggle: async () => false },
    // The ASR controller is not loaded here: `start` is the fake the test
    // supplies, `owner` answers null so the settle path has nothing to do.
    // configure() captures the deps main.js hands the controller, so a test
    // can drive onProgress/onMissing directly.
    asr: {
      configure(d) { capturedAsrDeps = d; },
      currentJob: () => null, stop() {}, cancel: async () => ({}),
      owner: () => null,
      start: asrStart || (async () => ({ outcome: 'missing' })),
      resume: asrResume || (async () => ({ outcome: 'missing' })),
    },
    fmt: {
      notesToMarkdown: () => '', toSrt: () => '', toTxt: () => '',
      transcriptText: (segments) => (segments || [])
        .map((s) => `[${Math.floor(s.start)}] ${s.text}`).join('\n'),
    },
    sanitizeName: (name) => name || 'video',
    download() {},
    toast: (text) => toasts.push(text),
    rpc: async (type) => {
      rpcCalls.push(type);
      if (type === 'audioStream') {
        return asrStream || { ok: false, reason: 'no_media_yet' };
      }
      return {
        videoId: 'vid0000000A',
        title: 'A Video',
        author: 'A Channel',
        duration: 60,
        captionTracks: noCaptions ? [] : [{ name: 'English', lang: 'en', kind: 'asr' }],
      };
    },
    pickTrack: (tracks) => tracks[0],
    fetchSegments: async () => ({
      segments: SEGMENTS,
      track: { name: 'English', lang: 'en', kind: 'asr' },
    }),
    groupSegments: (segments) => segments,
    bg,
  };

  // Production parity: main.js serializes cache writes through
  // navigator.locks; the sandbox must too, or two in-flight AI operations
  // race the same record with a stale read (the browser never allows it).
  let lockChain = Promise.resolve();
  sandbox.navigator = {
    locks: {
      request: (_name, _opts, work) => {
        const run = lockChain.then(() => work());
        lockChain = run.then(() => {}, () => {});
        return run;
      },
    },
  };
  vm.createContext(sandbox);
  for (const file of ['content/cache.js', 'content/cache-quality.js', 'content/translation-core.js']) {
    vm.runInContext(readFileSync(join(EXTENSION_DIR, file), 'utf8'), sandbox, { filename: file });
  }
  vm.runInContext(MAIN_SOURCE, sandbox, { filename: 'main.js' });

  const send = (action) =>
    new Promise((resolve) => { sandbox.__listener({ type: 'DTA_ACTION', action }, {}, resolve); });

  return {
    statuses, toasts, translations, removed, storage, calls, rpcCalls, shown,
    send,
    statusTexts: () => statuses.map((s) => s.text),
    /** The deps main.js gave the ASR controller (onProgress et al). */
    asrDeps: () => capturedAsrDeps,
    /** A storage failure shaped like Chrome's; the message is selectable. */
    setQuota: (mode, message) => {
      quotaMode = mode;
      if (message) quotaMessage = message;
    },
  };
}

/** Wait until the predicate holds (or the deadline passes). */
async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const text = typeof label === 'function' ? label() : label;
  throw new Error(`timeout waiting for ${text}`);
}

/**
 * Wait for the boot of the content script: `init()` is async, so an action
 * sent too early would be dropped as a stale operation.
 */
async function waitForInit(app) {
  await waitFor(() => app.rpcCalls.length > 0, 'the boot');
}

/** Load the captions and wait until the source is in the cache. */
async function loadCaptions(app) {
  await waitForInit(app);
  await app.send('load');
  await waitFor(
    () => app.storage.has('dta:vid0000000A'),
    () => `the captions (statuses: ${JSON.stringify(app.statusTexts())})`
  );
}

// The suites below skip themselves when the integration is not applied.
// This test does NOT skip: the integration is shipped, so the suites have
// to run. A stale marker must never hide a failure behind a silent skip.
test('the translation integration is applied and its suites actually run', () => {
  assert.equal(HAS_REPAIR, true, 'main.js must contain the merge-by-index repair');
  assert.equal(HAS_QUOTA, true, 'main.js must contain the quota handling');
});

describe('main.js missing-line repair', { skip: HAS_REPAIR ? false : 'the repair is not applied yet' }, () => {
  it('a skipped line is asked for once more, on its own', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: 'third line' }], missing: [2], usage: { prompt_tokens: 10, completion_tokens: 5 } },
        { ok: true, data: [{ i: 2, t: '丙' }], missing: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    assert.equal(app.calls.length, 2, 'exactly one follow-up request');
    assert.equal(app.calls[0].items.length, 3, 'the first request carries the whole batch');
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.calls[1].items)),
      [{ i: 2, text: 'third line' }],
      'the follow-up carries nothing but the missing line'
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', '丙'],
      'the repaired line lands on its own line'
    );
  });

  it('a line that stays untranslated keeps its text and is counted', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: 'third line' }], missing: [2] },
        { ok: true, data: [{ i: 2, t: 'third line' }], missing: [2] },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    const status = app.statusTexts().find((t) => t.includes('翻译完成'));
    assert.match(status, /1 条未翻译/, 'the count is reported out loud');
    assert.match(status, /保留原文/);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', 'third line'],
      'the untranslated line keeps its original text'
    );
  });

  it('a complete answer costs exactly one request', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    assert.equal(app.calls.length, 1, 'no follow-up when nothing was skipped');
    const status = app.statusTexts().find((t) => t.includes('翻译完成'));
    assert.equal(status.includes('未翻译'), false, 'nothing is reported as untranslated');
  });

  it('a failed follow-up keeps the original text and reports it', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: 'third line' }], missing: [2] },
        { ok: false, error: 'HTTP 503: busy' },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    const status = app.statusTexts().find((t) => t.includes('翻译完成'));
    assert.match(status, /1 条未翻译/);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', 'third line'],
      'the untranslated line keeps its original text'
    );
  });

  it('a BLANK translation is repaired and, if it stays blank, keeps the original text', async () => {
    // The worker reports a skipped line in `missing`, but a line answered
    // with an empty string is NOT in `missing` — the content side has to
    // notice the blank on its own. A blank must never land in the subtitle
    // as an empty line: the original text is the fallback.
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '' }], missing: [] },
        { ok: true, data: [{ i: 2, t: '' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    assert.equal(app.calls.length, 2, 'the blank line is asked for once more');
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.calls[1].items)),
      [{ i: 2, text: 'third line' }],
      'the follow-up carries nothing but the blank line'
    );
    const status = app.statusTexts().find((t) => t.includes('翻译完成'));
    assert.match(status, /1 条未翻译/, 'the blank line is counted out loud');
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', 'third line'],
      'a line that is still missing keeps its original text, not an empty line'
    );
  });

  it('a blank line that the repair fills in is translated, not counted', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '' }], missing: [] },
        { ok: true, data: [{ i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    assert.equal(app.calls.length, 2);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', '丙'],
      'the repaired line lands on its own line'
    );
    const status = app.statusTexts().find((t) => t.includes('翻译完成'));
    assert.equal(status.includes('未翻译'), false, 'nothing is reported as untranslated');
  });
});

describe('main.js storage hardening', { skip: HAS_QUOTA ? false : 'the quota handling is not applied yet' }, () => {
  it('a quota failure prunes the inactive records and retries once', async () => {
    const storage = new Map();
    for (let i = 0; i < 15; i += 1) {
      storage.set(`dta:old${i}`, { schemaVersion: 2, videoId: `old${i}`, lastAccessedAt: i, updatedAt: i });
    }
    const app = createContentScript({
      storage,
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);

    // The write of the translation hits the quota once, then succeeds.
    app.setQuota('once');
    await app.send('translate');
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('存储空间不足')),
      'the quota message'
    );

    assert.ok(
      app.statusTexts().some((t) => /已清理\s*\d+\s*条旧缓存后重试成功/.test(t)),
      `the retry after the cleanup is reported, got: ${JSON.stringify(app.statusTexts())}`
    );
    assert.ok(app.removed.length > 0, 'the inactive old records were dropped');
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.translations.at(-1))),
      ['甲', '乙', '丙'],
      'the translation itself is not affected by the quota'
    );
  });

  it('a quota failure that survives the retry is shown, not swallowed', async () => {
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    app.setQuota('always');
    await app.send('translate');
    await waitFor(() => app.toasts.length > 0, 'the visible error');

    assert.ok(
      app.toasts.some((t) => t.includes('缓存未能保存')),
      `the user is told, got: ${JSON.stringify(app.toasts)}`
    );
    assert.ok(
      app.statuses.some((s) => s.isError && s.text.includes('存储空间不足')),
      'the status line carries the error'
    );
  });

  it('the FINAL status still reports the failed cache write', async () => {
    // The red status set by the storage failure used to be erased by the
    // "✓ 翻译完成" that followed it microseconds later — the user was told
    // the translation succeeded while the cache had not been saved. The
    // LAST status has to carry the failure.
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    app.setQuota('always');
    await app.send('translate');
    await waitFor(() => app.toasts.length > 0, 'the visible error');

    const last = app.statuses.at(-1);
    assert.match(last.text, /缓存未保存/, 'the last status still says the cache was not saved');
    assert.equal(last.isError, true, 'the last status carries the error class');
  });

  it("a quota failure keeps the CURRENT video's record, notes and translations", async () => {
    // The current video used to be pruned like any other: it was protected
    // only while an ASR job was running. The retry then wrote a FRESH
    // record, and the notes and the other translations of that video were
    // gone for good.
    //
    // The other records are seeded NEWER than the current video on
    // purpose: recency alone would then evict the current record FIRST,
    // so only the explicit "never prune cacheKey()" rule can save it. With
    // older seeds this test passed with or without the rule.
    const storage = new Map();
    const stampOthers = () => {
      const future = Date.now() + 60_000;
      for (let i = 0; i < 15; i += 1) {
        storage.set(`dta:old${i}`, {
          schemaVersion: 2, videoId: `old${i}`, lastAccessedAt: future + i, updatedAt: future + i,
        });
      }
    };
    stampOthers();
    const app = createContentScript({
      storage,
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    // loadCaptions stamped the current record with Date.now(): the others
    // have to be newer than THAT.
    stampOthers();

    // A previous visit left notes and another translation on this video.
    const before = storage.get('dta:vid0000000A');
    assert.ok(before.lastAccessedAt < storage.get('dta:old0').lastAccessedAt,
      'the current record must be the OLDEST, or the rule is not under test');
    before.translations['简体中文|other-model|abc'] = { segments: ['旧译'], complete: true, updatedAt: 1 };
    before.notes['简体中文|other-model|abc|notes-v3'] = { data: { overview: '旧笔记' }, updatedAt: 1 };

    app.setQuota('once');
    await app.send('translate');
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('存储空间不足')),
      'the quota message'
    );

    assert.equal(app.removed.includes('dta:vid0000000A'), false, 'the current video was not dropped');
    const kept = storage.get('dta:vid0000000A');
    assert.ok(kept, 'the current video still has a record');
    assert.ok(kept.notes['简体中文|other-model|abc|notes-v3'], 'the notes survived');
    assert.ok(kept.translations['简体中文|other-model|abc'], 'the other translations survived');
    assert.ok(
      app.removed.some((key) => key.startsWith('dta:old')),
      'the newer inactive records were dropped instead'
    );
  });

  it('a quota failure keeps exactly QUOTA_KEEP_LIMIT records (the floor is 10)', async () => {
    // The floor is a promise: a cleanup must not shrink the cache below
    // 10 records. With the floor back at 5 this test fails.
    const storage = new Map();
    const future = Date.now() + 60_000;
    for (let i = 0; i < 15; i += 1) {
      storage.set(`dta:old${i}`, {
        schemaVersion: 2, videoId: `old${i}`, lastAccessedAt: future + i, updatedAt: future + i,
      });
    }
    const app = createContentScript({
      storage,
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    assert.equal(
      [...storage.keys()].filter((key) => key.startsWith('dta:')).length, 16,
      'the cache is over the floor before the cleanup'
    );

    app.setQuota('once');
    await app.send('translate');
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('存储空间不足')),
      'the quota message'
    );

    const survivors = [...storage.keys()].filter((key) => key.startsWith('dta:'));
    assert.equal(survivors.length, 10, 'exactly the floor survives, current video included');
    assert.ok(survivors.includes('dta:vid0000000A'), 'the current video is one of them');
    assert.equal(app.removed.length, 6, 'the rest were dropped');
  });

  it('a write-RATE limit is reported but never prunes the cache', async () => {
    // Chrome's "MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded" is a
    // throttle, not a full cache: the records fit, the extension is just
    // writing too fast. Pruning there would destroy up to the whole cache
    // for nothing. The match must be the byte quota specifically.
    const storage = new Map();
    const future = Date.now() + 60_000;
    for (let i = 0; i < 15; i += 1) {
      storage.set(`dta:old${i}`, {
        schemaVersion: 2, videoId: `old${i}`, lastAccessedAt: future + i, updatedAt: future + i,
      });
    }
    const app = createContentScript({
      storage,
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    app.setQuota('once', 'MAX_WRITE_OPERATIONS_PER_MINUTE quota exceeded');
    await app.send('translate');
    await waitFor(() => app.toasts.length > 0, 'the visible error');

    assert.equal(app.removed.length, 0, 'a rate limit must not prune a single record');
    assert.equal(
      [...storage.keys()].filter((key) => key.startsWith('dta:')).length, 16,
      'the cache is intact'
    );
    const last = app.statuses.at(-1);
    assert.match(last.text, /缓存未保存/, 'the failure is still reported in the final status');
    assert.equal(last.isError, true, 'with the error class');
  });

  it('the stored translation record carries the still-missing count', async () => {
    // The count is what lets the next visit say "M 条未翻译" without
    // re-translating. Dropping it from the stored record must fail here.
    const cache = require(join(EXTENSION_DIR, 'content', 'cache.js'));
    const key = cache.translationKey('简体中文', 'deepseek-flash', cache.makeSourceHash(SEGMENTS));
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: 'third line' }], missing: [2] },
        { ok: true, data: [{ i: 2, t: 'third line' }], missing: [2] },
      ],
    });
    await loadCaptions(app);
    await app.send('translate');
    await waitFor(() => app.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');

    const entry = app.storage.get('dta:vid0000000A')?.translations?.[key];
    assert.ok(entry, 'the translation was stored');
    assert.equal(entry.complete, true, 'it is stored as complete: no re-billing next visit');
    assert.deepEqual(
      JSON.parse(JSON.stringify(entry.segments)),
      ['甲', '乙', 'third line'],
      'the segments are stored as shown'
    );
    assert.equal(entry.missingCount, 1, 'the still-missing count is stored beside the segments');

    // A complete translation stores 0, not "unknown".
    const complete = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(complete);
    await complete.send('translate');
    await waitFor(() => complete.statusTexts().some((t) => t.includes('翻译完成')), 'the translation');
    assert.equal(complete.storage.get('dta:vid0000000A').translations[key].missingCount, 0);
  });

  it('a cleanup that found nothing to drop does not brag about "0 条"', async () => {
    // With a single record the cleanup prunes nothing; the message must
    // not read "已清理 0 条旧缓存".
    const app = createContentScript({
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    app.setQuota('once');
    await app.send('translate');
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('存储空间不足')),
      'the quota message'
    );

    assert.equal(app.removed.length, 0, 'nothing was there to prune');
    assert.ok(
      app.statusTexts().every((t) => !/已清理\s*0\s*条/.test(t)),
      `no "0 条" anywhere, got: ${JSON.stringify(app.statusTexts())}`
    );
    assert.ok(
      app.statusTexts().some((t) => t.includes('重试成功')),
      'the successful retry is still reported'
    );
    const last = app.statuses.at(-1);
    assert.equal(last.isError, false, 'a recovered write is not an error');
    assert.equal(/已清理/.test(last.text), false, 'the final status carries no prune caveat');
  });

  it('a quota failure reports how many records were dropped', async () => {
    const storage = new Map();
    for (let i = 0; i < 15; i += 1) {
      storage.set(`dta:old${i}`, { schemaVersion: 2, videoId: `old${i}`, lastAccessedAt: i, updatedAt: i });
    }
    const app = createContentScript({
      storage,
      answers: [
        { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] },
      ],
    });
    await loadCaptions(app);
    app.setQuota('once');
    await app.send('translate');
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('存储空间不足')),
      'the quota message'
    );

    const dropped = app.removed.filter((key) => key !== 'dta:vid0000000A');
    assert.ok(dropped.length > 0, 'something was dropped');
    assert.ok(
      app.statusTexts().some((t) => /已清理\s*\d+\s*条旧缓存/.test(t)),
      'the number of dropped records is on the status line, not only in a toast'
    );
    const last = app.statuses.at(-1);
    assert.match(
      last.text,
      /已清理\s*\d+\s*条旧缓存/,
      'the final status still says how much was dropped'
    );
  });
});

describe('main.js restore of a partly translated result', { skip: HAS_REPAIR ? false : 'the repair is not applied yet' }, () => {
  it('a translation with missingCount > 0 restores with the count visible', async () => {
    // A partly translated result is cached as complete, so the next visit
    // restores it as a full cache hit. Without the count, the user never
    // learns that a few lines are still in the original language.
    const cache = require(join(EXTENSION_DIR, 'content', 'cache.js'));
    const hash = cache.makeSourceHash(SEGMENTS);
    const storage = new Map();
    storage.set('dta:vid0000000A', {
      schemaVersion: 2,
      videoId: 'vid0000000A',
      title: 'A Video',
      updatedAt: 1,
      lastAccessedAt: 1,
      source: {
        kind: 'youtube', trackLang: 'en', trackName: 'English',
        provider: '', model: '', segments: SEGMENTS, sourceHash: hash, status: 'done',
      },
      translations: {
        [`简体中文|deepseek-flash|${hash}`]: {
          segments: ['甲', '乙', 'third line'], complete: true, missingCount: 1, updatedAt: 1,
        },
      },
      notes: {},
      activeJob: null,
    });
    const app = createContentScript({ storage });
    await waitForInit(app);
    await waitFor(() => app.statusTexts().some((t) => t.includes('已恢复缓存')), 'the restore');

    const status = app.statusTexts().filter((t) => t.includes('已恢复缓存')).at(-1);
    assert.match(status, /1 条未翻译/, 'the untranslated count is visible after a restore');
    assert.ok(
      app.toasts.some((t) => t.includes('1 条未翻译')),
      'the count is toasted too, so it survives the status line being reused'
    );
  });

  it('the count is toasted ONCE per visit, even when the cache restores twice', async () => {
    // readCache restores the record it read, then writes; when the write's
    // own read sees a different source ("another tab" wrote one), it
    // restores again. The user must be told once, not once per restore.
    const cache = require(join(EXTENSION_DIR, 'content', 'cache.js'));
    const hash = cache.makeSourceHash(SEGMENTS);
    const record = {
      schemaVersion: 2,
      videoId: 'vid0000000A',
      title: 'A Video',
      updatedAt: 1,
      lastAccessedAt: 1,
      source: {
        kind: 'youtube', trackLang: 'en', trackName: 'English',
        provider: '', model: '', segments: SEGMENTS, sourceHash: hash, status: 'done',
      },
      translations: {
        [`简体中文|deepseek-flash|${hash}`]: {
          segments: ['甲', '乙', 'third line'], complete: true, missingCount: 1, updatedAt: 1,
        },
      },
      notes: {},
      activeJob: null,
    };
    const storage = new Map([['dta:vid0000000A', record]]);
    const otherSegments = [{ start: 0, end: 6, text: 'another tab' }];
    const otherHash = cache.makeSourceHash(otherSegments);
    let flipped = false;
    const app = createContentScript({
      storage,
      // The second full read (the one inside the write) sees another tab's
      // record: a different source, also with an untranslated line.
      onGet: (keys, store, statuses) => {
        if (keys !== null || flipped) return;
        if (!statuses.some((s) => s.text.includes('已恢复缓存'))) return;
        flipped = true;
        store.set('dta:vid0000000A', {
          ...record,
          source: { ...record.source, segments: otherSegments, sourceHash: otherHash },
          translations: {
            [`简体中文|deepseek-flash|${otherHash}`]: {
              segments: ['另一'], complete: true, missingCount: 1, updatedAt: 1,
            },
          },
        });
      },
    });
    await waitForInit(app);
    await waitFor(
      () => app.statusTexts().filter((t) => t.includes('已恢复缓存')).length >= 2,
      'the second restore'
    );

    assert.equal(
      app.statusTexts().filter((t) => t.includes('已恢复缓存')).length, 2,
      'the scenario really restored twice'
    );
    assert.equal(
      app.toasts.filter((t) => t.includes('条未翻译')).length, 1,
      `the count is toasted once per visit, got: ${JSON.stringify(app.toasts)}`
    );
  });

  it('a stale-era cached transcript (giant unpunctuated blocks) is pruned, never restored', async () => {
    // Old pipeline versions cached local-GPU output as giant blocks with no
    // punctuation. Restoring them re-serves that broken experience forever:
    // the quality gate must drop the record so the chain re-fetches fresh.
    const cache = require(join(EXTENSION_DIR, 'content', 'cache.js'));
    const block = '大家好欢迎来到频道今天这期节目和大家分享一篇智库的报告'.repeat(4);
    const giant = [
      { start: 0, end: 120, text: block },
      { start: 120, end: 260, text: `${block}之二` },
    ];
    const record = {
      schemaVersion: 2,
      videoId: 'vid0000000A',
      title: 'Old Video',
      updatedAt: 1,
      lastAccessedAt: 1,
      source: {
        kind: 'asr', trackLang: 'zh', trackName: '本地转写 (faster-whisper GPU)',
        provider: 'local', model: 'turbo', segments: giant,
        sourceHash: cache.makeSourceHash(giant), status: 'done',
      },
      translations: {}, notes: {}, activeJob: null,
    };
    const storage = new Map([['dta:vid0000000A', record]]);
    const app = createContentScript({ storage });
    await waitForInit(app);
    assert.ok(
      !app.statusTexts().some((t) => t.includes('已恢复缓存')),
      'the stale-era transcript must never be restored'
    );
    const giantShown = app.shown.segments.some(({ segs }) =>
      Array.isArray(segs) && segs.some((s) => String(s?.text || '').includes('智库的报告')));
    assert.equal(giantShown, false, 'the giant blocks never reached the panel');
    await waitFor(
      () => app.removed.includes('dta:vid0000000A'),
      'the stale record is pruned so the next visit re-fetches'
    );
  });

  it('a no-caption auto flow submits WITH the captured audio stream (browser lane)', async () => {
    // The wall-proof lane: the page world captured a deciphered googlevideo
    // URL and the submission must carry it so the service can download from
    // the CDN directly instead of hitting the bot-walled youtube.com page.
    const starts = [];
    const app = createContentScript({
      cfg: { autoLoad: true, autoAsr: true },
      noCaptions: true,
      asrStream: {
        ok: true,
        url: 'https://rr4.googlevideo.com/videoplayback?itag=250&pot=ab12',
        itag: 250,
        durationSec: 1518,
      },
      asrStart: async (options) => {
        starts.push(options);
        return { outcome: 'missing' };
      },
    });
    await waitForInit(app);
    await waitFor(() => starts.length === 1, 'the auto flow submitted once');
    assert.equal(starts[0].audioUrl, 'https://rr4.googlevideo.com/videoplayback?itag=250&pot=ab12');
    assert.equal(starts[0].audioDuration, 1518);
    assert.equal(starts[0].audioItag, 250);
  });

  it('a no-caption auto flow without a capture still submits (yt-dlp lane)', async () => {
    const starts = [];
    const app = createContentScript({
      cfg: { autoLoad: true, autoAsr: true },
      noCaptions: true,
      asrStream: { ok: false, reason: 'no_media_yet' },
      asrStart: async (options) => {
        starts.push(options);
        return { outcome: 'missing' };
      },
    });
    await waitForInit(app);
    await waitFor(() => starts.length === 1, 'the auto flow submitted once');
    assert.equal(starts[0].audioUrl, undefined, 'no lane fields on a plain submit');
  });

  it('provisional subtitles stream in from partialSegments, then the final source replaces them', async () => {
    // A chunked cloud job takes tens of seconds: the finished chunks are
    // shown as they land instead of making the user wait for the merge.
    const app = createContentScript({});
    await waitForInit(app);
    const deps = app.asrDeps();
    assert.ok(deps?.onProgress, 'main.js registered an onProgress');

    const first = [
      { start: 0, end: 3, text: '先完成的分片一' },
      { start: 3, end: 6, text: '先完成的分片二' },
    ];
    deps.onProgress({ status: 'transcribing', progress: 30, partialSegments: first });
    assert.equal(app.shown.segments.at(-1).segs, first, 'the finished chunks reached the panel');

    const renders = app.shown.segments.length;
    deps.onProgress({ status: 'transcribing', progress: 31, partialSegments: first });
    assert.equal(app.shown.segments.length, renders, 'an unchanged partial is not re-rendered');

    const grown = [...first, { start: 6, end: 9, text: '新完成的分片三' }];
    deps.onProgress({ status: 'transcribing', progress: 55, partialSegments: grown });
    assert.equal(app.shown.segments.at(-1).segs, grown, 'a grown partial replaces the display');

    await loadCaptions(app); // the final source arrives and sets sourceReady
    const finalCount = app.shown.segments.length;
    deps.onProgress({ status: 'transcribing', progress: 60, partialSegments: grown });
    assert.equal(app.shown.segments.length, finalCount, 'partials are ignored once the source is final');
  });
});

describe('main.js storage failure in the other write paths', () => {
  const COMPLETE = { ok: true, data: [{ i: 0, t: '甲' }, { i: 1, t: '乙' }, { i: 2, t: '丙' }], missing: [] };

  it('localAsr re-asserts a failed source save in its FINAL status', async () => {
    // The red status set by the failed saveSource used to be erased by
    // "✓ 本地转写完成" right after it — the same class of bug as the
    // translation path, in the other path that saves.
    const app = createContentScript({
      cfg: { autoTranslate: false },
      asrStart: async () => ({
        outcome: 'done',
        poll: { segments: SEGMENTS, title: 'A Video', duration: 60 },
        owner: { id: 'owner-1', jobId: 'job-1' },
      }),
    });
    await waitForInit(app);
    await waitFor(
      () => app.statusTexts().some((t) => t.includes('检测到有字幕轨')),
      'the end of the boot'
    );
    app.setQuota('always');
    await app.send('asr');
    await waitFor(() => app.statusTexts().some((t) => t.includes('本地转写完成')), 'the ASR completion');

    const last = app.statuses.at(-1);
    assert.equal(last.tab, 'subs');
    assert.match(last.text, /^✓ 本地转写完成/, 'the completion is still reported');
    assert.match(last.text, /缓存未保存/, 'the failed save is re-asserted in the FINAL status');
    assert.equal(last.isError, true, 'with the error class');
  });

  it('makeNotes re-asserts a failed note save in its FINAL status', async () => {
    // The failed saveNoteState was reported on the SUBS tab and toasted,
    // while the NOTES tab went on to say "✓ 笔记已生成" — the user had to
    // look at another tab to learn the note was not cached.
    const app = createContentScript({ answers: [COMPLETE] });
    await loadCaptions(app);
    app.setQuota('always');
    await app.send('notes');
    await waitFor(() => app.statusTexts().some((t) => t.includes('笔记已生成')), 'the notes');

    const last = app.statuses.at(-1);
    assert.equal(last.tab, 'notes', 'the final word is on the notes tab');
    assert.match(last.text, /^✓ 笔记已生成/, 'the note is still reported as generated');
    assert.match(last.text, /缓存未保存/, 'the failed save is re-asserted in the FINAL status');
    assert.equal(last.isError, true, 'with the error class');
  });
});

describe('manual caption loading with no caption track', () => {
  it('starts ASR immediately instead of showing an error and waiting for another click', async () => {
    let starts = 0;
    const app = createContentScript({
      noCaptions: true,
      cfg: { autoAsr: true, autoLoad: true, autoModeV3: 0, onlyNoCaptions: false },
      asrStart: async () => {
        starts += 1;
        return { outcome: 'missing' };
      },
    });
    await waitFor(() => starts === 1, 'the boot ASR');
    await waitFor(() => app.statusTexts().some((t) => t.includes('直接开始')), 'the boot ASR status');
    starts = 0;
    app.statuses.length = 0;
    await app.send('load');
    await waitFor(() => starts === 1, 'the manual load starts the same ASR flow');

    assert.equal(starts, 1, 'the manual load starts the same ASR flow immediately');
    assert.equal(app.statusTexts().some((t) => t.startsWith('获取失败')), false);
    assert.ok(app.statusTexts().some((t) => t.includes('直接开始') && t.includes('转写')));
  });

  it('keeps the error when the user disabled automatic ASR', async () => {
    let starts = 0;
    const app = createContentScript({
      noCaptions: true,
      cfg: { autoAsr: false },
      asrStart: async () => { starts += 1; return { outcome: 'missing' }; },
    });
    await waitForInit(app);
    await app.send('load');

    assert.equal(starts, 0);
    assert.ok(app.statusTexts().some((t) => t.includes('获取失败：此视频没有字幕轨')));
  });
});

describe('stale ASR markers from a dead session', () => {
  const staleRecord = (job) => ({
    schemaVersion: 2, title: 'A Video',
    source: { kind: 'youtube', provider: 'youtube', model: '',
      segments: [], sourceHash: 'h', status: 'missing', trackLang: '', trackName: '' },
    translations: {}, notes: {},
    activeJob: job,
    lastAccessedAt: Date.now(), updatedAt: Date.now(),
  });

  it('a never-submitted marker is cleared and a fresh job starts instead of resuming a ghost', async () => {
    const storage = new Map();
    storage.set('dta:vid0000000A', staleRecord({
      kind: 'asr', jobId: 'deadbeef1234', status: 'queued',
      submitted: false, ownerId: 'old-owner', updatedAt: Date.now() - 60000,
    }));
    let starts = 0, resumes = 0;
    const app = createContentScript({
      noCaptions: true, storage,
      cfg: { autoAsr: true, autoLoad: true },
      asrStart: async () => { starts += 1; return { outcome: 'missing' }; },
      asrResume: async () => { resumes += 1; return { outcome: 'missing' }; },
    });
    await waitForInit(app);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(resumes, 0, 'a marker that was never submitted must not be resumed');
    assert.equal(starts, 1, 'a fresh job starts instead');
    const record = storage.get('dta:vid0000000A');
    assert.equal(record.activeJob?.jobId ?? null, null,
      'the stale marker was dropped from the cache record');
  });

  it('a resume the service forgot is re-submitted as a fresh job', async () => {
    const storage = new Map();
    storage.set('dta:vid0000000A', staleRecord({
      kind: 'asr', jobId: 'lostjob123456', status: 'queued',
      submitted: true, ownerId: 'owner-1', updatedAt: Date.now(),
    }));
    const starts = [];
    let resumes = 0;
    const app = createContentScript({
      noCaptions: true, storage,
      cfg: { autoAsr: true, autoLoad: true },
      asrStart: async (opts) => { starts.push(opts.jobId); return { outcome: 'missing' }; },
      asrResume: async () => { resumes += 1; return { outcome: 'missing' }; },
    });
    await waitForInit(app);
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(resumes, 1, 'the stale marker was resumed first');
    assert.equal(starts.length, 1, 'and then a FRESH job was submitted');
    assert.notEqual(starts[0], 'lostjob123456',
      'the fresh job gets its own new id, not the dead one');
    assert.ok(app.statusTexts().some((t) => t.includes('重新提交')),
      'the panel says the job is being re-submitted');
  });

  it('a resume that lands on an ERRORED job re-submits fresh once (outage-era markers self-heal)', async () => {
    // The bot-wall era left submitted markers of jobs that errored. On
    // every reopen the old marker was resumed, the old error re-shown, and
    // today's working pipeline never entered. The resume must drop the
    // marker and start ONE fresh job in the same visit.
    const storage = new Map();
    storage.set('dta:vid0000000A', staleRecord({
      kind: 'asr', jobId: 'erroredjob123', status: 'error',
      submitted: true, ownerId: 'owner-1', updatedAt: Date.now(),
    }));
    const starts = [];
    let resumes = 0;
    const app = createContentScript({
      noCaptions: true, storage,
      cfg: { autoAsr: true, autoLoad: true },
      asrStart: async (opts) => { starts.push(opts.jobId); return { outcome: 'missing' }; },
      asrResume: async () => {
        resumes += 1;
        const err = new Error('云端转写失败：YouTube 拦截了本机下载（机器人墙）');
        err.asrJobFailed = true; // the real controller throws this shape
        throw err;
      },
    });
    await waitForInit(app);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(resumes, 1, 'the old marker was resumed once');
    assert.ok(app.statusTexts().some((t) => t.includes('失败')),
      'the old failure is shown, not hidden');
    assert.equal(starts.length, 1, 'a FRESH submission happened in the same visit');
    assert.ok(!starts[0], 'the fresh job carries no legacy jobId');
    assert.ok(app.statusTexts().some((t) => t.includes('自动重新提交')),
      'the panel tells the user it re-submitted automatically');
    // NOTE: the marker clear itself goes through setActiveJob(null, owner)
    // with the owner the REAL controller returns (the harness stub answers
    // null, so the record check would test the stub, not the product).
  });
});

describe('automatic subtitle mode switches', () => {
  it('autoLoad=false disables both caption loading and no-caption ASR', async () => {
    let starts = 0;
    const app = createContentScript({
      noCaptions: true,
      cfg: { autoLoad: false, autoAsr: true },
      asrStart: async () => { starts += 1; return { outcome: 'missing' }; },
    });
    await waitForInit(app);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(starts, 0);
    assert.equal(app.statusTexts().some((t) => t.includes('自动本地 GPU 转写中')), false);
  });

  it('autoAsr=false never falls back or claims to be transcribing', async () => {
    let starts = 0;
    const app = createContentScript({
      noCaptions: true,
      cfg: { autoLoad: true, autoAsr: false },
      asrStart: async () => { starts += 1; return { outcome: 'missing' }; },
    });
    await waitForInit(app);
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(starts, 0);
    assert.equal(app.statusTexts().some((t) => t.includes('自动本地 GPU 转写中')), false);
  });
});

describe('main.js with a storage that hands objects back with SORTED keys', () => {
  // chrome.storage.local keeps JSON: the segments stored as {start, end, text}
  // come back as {end, start, text}. The v0.8 acceptance harness found that the
  // source hash was computed over JSON.stringify, so it changed after a reload
  // and the translation and the note of the first visit were never restored.
  const CFG = { autoTranslate: true, autoAsr: true, onlyNoCaptions: false, autoLoad: true };
  const TRANSLATED = { ok: true, data: SEGMENTS.map((s, i) => ({ i, t: `译${i}` })), missing: [] };

  it('a second visit restores the translation and the note without a new request', async () => {
    const storage = new Map();
    const first = createContentScript({
      storage, serialize: true, answers: [TRANSLATED], cfg: CFG, noCaptions: true,
      asrStart: async () => ({
        outcome: 'done',
        poll: { segments: SEGMENTS, title: 'A Video', duration: 60, provider: 'local', mode: 'local' },
        owner: { id: 'sorted-owner', jobId: 'sorted-1' },
      }),
    });
    await loadCaptions(first);
    await waitFor(() => first.translations.length >= 1, 'the translation of the first visit');
    await first.send('notes');
    await waitFor(() => first.statusTexts().some((t) => t.includes('笔记已生成')), 'the note of the first visit');
    assert.deepEqual(Object.keys(first.storage.get('dta:vid0000000A').source.segments[0]),
      ['end', 'start', 'text'], 'the storage really hands sorted keys back');

    const second = createContentScript({
      storage, serialize: true, cfg: CFG,
      answers: [{ ok: false, error: 'MUST_NOT_BE_CALLED' }],
    });
    await waitForInit(second);
    await waitFor(() => second.statusTexts().some((t) => t.includes('已恢复缓存')), 'the restore');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(second.calls.length, 0, 'the second visit sent no TRANSLATE request');
    const restored = second.shown.segments.find((entry) => Array.isArray(entry.trans));
    assert.ok(restored, 'the restored translation reached the panel');
    assert.equal(restored.trans.length, SEGMENTS.length);
    assert.equal(second.shown.notes.length, 1, 'the stored note was rendered without a request');
  });
});
