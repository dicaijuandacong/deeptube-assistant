import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const cache = require('../DeepTubeAssistant/content/cache.js');
const notesPipeline = require('../DeepTubeAssistant/content/notes-pipeline.js');
// The manifest loads the translation core into the content script world
// before main.js, so the harness must expose it too.
const translation = require('../DeepTubeAssistant/content/translation-core.js');

const segs = [{ start: 0, end: 1, text: 'hello' }];
// The prompt version of the notes pipeline. The cache fingerprints the notes
// with it, so a note written by an older prompt is never restored as current.
const NOTES_VERSION = 'notes-v3';

test('translation fingerprint changes with language/model/source', () => {
  const hash = cache.makeSourceHash(segs);
  const base = cache.translationKey('简体中文', 'deepseek-flash', hash);
  assert.notEqual(base, cache.translationKey('English', 'deepseek-flash', hash));
  assert.notEqual(base, cache.translationKey('简体中文', 'deepseek-v4-pro', hash));
  assert.notEqual(base, cache.translationKey('简体中文', 'deepseek-flash', 'different'));
});

test('source fingerprint changes when segment text or timing changes', () => {
  const hash = cache.makeSourceHash(segs);
  assert.notEqual(hash, cache.makeSourceHash([{ ...segs[0], text: 'changed' }]));
  assert.notEqual(hash, cache.makeSourceHash([{ ...segs[0], end: 2 }]));
});

test('source fingerprint survives a chrome.storage round trip (sorted keys)', () => {
  // chrome.storage.local hands objects back with their keys SORTED: the very
  // segments that were stored as {start, end, text} come back as
  // {end, start, text}. A hash over JSON.stringify would then differ after a
  // reload, and the translation and the note stored under the first hash
  // would never be found again (the v0.8 acceptance found exactly that).
  const sorted = JSON.parse(JSON.stringify(segs, (_key, value) =>
    (value && typeof value === 'object' && !Array.isArray(value))
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value));
  assert.deepEqual(Object.keys(sorted[0]), ['end', 'start', 'text'], 'the round trip really sorts the keys');
  assert.equal(cache.makeSourceHash(sorted), cache.makeSourceHash(segs));
  // extra properties never took part in the fingerprint and still do not
  assert.equal(cache.makeSourceHash([{ ...segs[0], extra: 1 }]), cache.makeSourceHash(segs));
});

test('legacy cache migrates without dropping segments', () => {
  const migrated = cache.migrateLegacy('abc', { segs, trans: ['你好'], notes: null });
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(migrated.source.segments, segs);
  assert.equal(Object.keys(migrated.translations).length, 1);
});

test('prune keeps active jobs and newest records', () => {
  const records = {
    a: { lastAccessedAt: 1 }, b: { lastAccessedAt: 2 }, c: { lastAccessedAt: 3 },
  };
  assert.deepEqual(Object.keys(cache.prune(records, new Set(['a']), 2)), ['a', 'c']);
});

test('prune defaults to 50 and only existing active records consume slots', () => {
  const records = Object.fromEntries(
    Array.from({ length: 55 }, (_, i) => [`v${i}`, { lastAccessedAt: i + 1 }])
  );
  const pruned = cache.prune(records, new Set(['v0']));
  assert.equal(Object.keys(pruned).length, 50);
  assert.ok(pruned.v0, 'the active oldest record must survive');
  assert.ok(pruned.v54, 'the newest record must survive');

  const overLimit = cache.prune(records, new Set(['v0', 'v1', 'v2']), 2);
  assert.equal(Object.keys(overLimit).length, 3, 'active jobs may exceed the limit');

  const ghostActive = cache.prune(
    { a: { lastAccessedAt: 1 }, b: { lastAccessedAt: 2 }, c: { lastAccessedAt: 3 } },
    new Set(['not-in-records']),
    2
  );
  assert.deepEqual(Object.keys(ghostActive), ['b', 'c']);
});

test('legacy derivatives retain unknown provenance instead of matching the current model', () => {
  const migrated = cache.migrateLegacy('abc', {
    segs,
    trans: ['你好'],
    notes: { overview: '旧笔记' },
  });
  const hash = cache.makeSourceHash(segs);
  assert.ok(migrated.translations[cache.translationKey('简体中文', 'legacy', hash)]);
  assert.ok(migrated.notes[cache.noteKey('简体中文', 'legacy', hash, 'legacy')]);
  assert.equal(migrated.translations[cache.translationKey('简体中文', 'deepseek-flash', hash)], undefined);
  assert.equal(migrated.notes[cache.noteKey('简体中文', 'deepseek-flash', hash, NOTES_VERSION)], undefined);
});

const MAIN_SOURCE = readFileSync(
  new URL('../DeepTubeAssistant/content/main.js', import.meta.url),
  'utf8'
);
// The ASR controller is a content script of its own (see the manifest order):
// main.js configures it, so the harness has to load it first.
const ASR_CONTROLLER_SOURCE = readFileSync(
  new URL('../DeepTubeAssistant/content/asr-controller.js', import.meta.url),
  'utf8'
);
const VIDEO_ID = 'abcdefghijk';
const STORAGE_KEY = `dta:${VIDEO_ID}`;
const makeRecord = (id = VIDEO_ID, segments = segs) => {
  const record = cache.migrateLegacy(id, { segs: segments });
  record.source.status = 'done';
  return record;
};
const captionedInfo = {
  videoId: VIDEO_ID, title: 'Captioned', captionTracks: [
    { baseUrl: 'https://example.invalid/timedtext', lang: 'en', kind: '', name: 'English' },
  ],
};
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const flush = async (turns = 30) => {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve));
};
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const until = async (predicate, turns = 100) => {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition not reached');
};

/** Execute the real no-build content orchestrator with browser APIs stubbed. */
async function createMainHarness({
  stored = {}, cfg = {}, info, bg, videoId = VIDEO_ID,
  storageHooks = {}, fetchSegments: fetchSegmentsImpl, sharedStorage = null, uuid = null,
  asrSleep = null,
} = {}) {
  const storage = sharedStorage || clone(stored);
  let currentVideoId = videoId;
  storage.cfg = {
    targetLang: '简体中文', model: 'model-a', enabled: true,
    onlyNoCaptions: true, autoModeV3: 1, autoLoad: true, autoTranslate: false, autoAsr: true,
    ...cfg,
  };
  const events = [];
  const counts = {};
  const statuses = [];
  const segmentsCalls = [];
  const notesCalls = [];
  const metaCalls = [];
  const removeCalls = [];
  const bgMessages = [];
  const hooks = {};
  const documentListeners = {};
  const storageListeners = [];
  const makeVideoInfo = (id) => clone(typeof info === 'function' ? info(id) : info || {
    videoId: id, title: `Mock video ${id}`, author: '', duration: 1, captionTracks: [],
  });
  const notes = { overview: '当前模型笔记', chapters: [], keyPoints: [], glossary: [], tags: [] };
  const panel = {
    mount() {}, open() { events.push('panel:open'); }, close() {}, toggle() {},
    destroy() { events.push('panel:destroy'); },
    onAction(fn) { hooks.action = fn; }, onSeek(fn) { hooks.seek = fn; },
    setVideoMeta(...args) { metaCalls.push(clone(args)); }, setLanguages() {}, getSelectedLanguage() { return ''; },
    setStatus(_tab, text) { statuses.push(text); },
    setSegments(...args) { segmentsCalls.push(clone(args)); },
    setTranslations() {}, renderNotes(value) { notesCalls.push(clone(value)); },
    setBusy() {}, highlight() {},
  };
  const local = {
    async get(keys) {
      events.push(keys === null ? 'storage:get:all' : `storage:get:${keys}`);
      if (storageHooks.get) await storageHooks.get(keys, storage, events);
      if (keys === null) return clone(storage);
      if (typeof keys === 'string') return { [keys]: clone(storage[keys]) };
      const out = {};
      for (const key of keys) out[key] = clone(storage[key]);
      return out;
    },
    async set(values) {
      events.push(`storage:set:${Object.keys(values).join(',')}`);
      if (storageHooks.beforeSet) await storageHooks.beforeSet(values, storage, events);
      Object.assign(storage, clone(values));
      if (storageHooks.set) await storageHooks.set(values, storage, events);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      removeCalls.push([...list]);
      events.push(`storage:remove:${list.join(',')}`);
      if (storageHooks.remove) await storageHooks.remove(list, storage, events);
      for (const key of list) delete storage[key];
    },
  };
  const sandbox = {
    console, URL,
    crypto: uuid ? { randomUUID: () => uuid } : undefined,
    location: {
      href: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      search: `?v=${VIDEO_ID}`, pathname: '/watch', origin: 'https://www.youtube.com',
    },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      readyState: 'complete', querySelector() { return null; },
      addEventListener(type, fn) { (documentListeners[type] ||= []).push(fn); },
    },
    chrome: {
      storage: { local, onChanged: { addListener(fn) { storageListeners.push(fn); } } },
      runtime: { onMessage: { addListener() {} }, lastError: null, getURL: (path) => path },
    },
    setTimeout(fn) { fn(); return 0; }, clearTimeout() {},
  };
  sandbox.window = sandbox;
  sandbox.DTA = {
    cache,
    notesPipeline,
    translation,
    store: { get: local.get, set: local.set },
    panel,
    subs: {
      enabled: true, attach() {}, setTranslations() {},
      setEnabled(on) { events.push(`subs:${on}`); },
    },
    immersive: { enabled: false, toggle: async () => false },
    getVideoId: () => currentVideoId,
    findVideoEl: () => null,
    groupSegments: (segments) => segments,
    pickTrack: (tracks) => tracks[0] || null,
    fetchSegments: async (...args) => {
      events.push('fetchSegments');
      if (fetchSegmentsImpl) return fetchSegmentsImpl(...args);
      return { segments: segs, track: { name: 'English', lang: 'en', kind: '' } };
    },
    rpc: async (type) => {
      events.push(`rpc:${type}`);
      if (type === 'videoInfo') return makeVideoInfo(currentVideoId);
      return {};
    },
    bg: async (message) => {
      events.push(`bg:${message.type}`);
      counts[message.type] = (counts[message.type] || 0) + 1;
      bgMessages.push(message);
      if (bg) return bg(message);
      // The service adopts the client generated job id (like the real one).
      if (message.type === 'ASR_START') {
        return { ok: true, jobId: message.payload?.jobId || 'job-1' };
      }
      if (message.type === 'ASR_STATUS') {
        return {
          ok: true, status: 'done', progress: 100, title: 'Mock video', duration: 1,
          segments: segs,
        };
      }
      if (message.type === 'TRANSLATE') {
        return {
          ok: true,
          data: message.payload.items.map((item) => ({ i: item.i, t: `译:${item.text}` })),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        };
      }
      if (message.type === 'NOTES_CHUNK') {
        return {
          ok: true,
          data: {
            title: '分段标题',
            overview: '分段概述',
            chapters: [{
              start: message.payload.chunkStart,
              title: `part ${message.payload.chunkIndex}`,
              summary: 'part summary',
            }],
            keyPoints: ['part takeaway'],
            glossary: [],
            tags: ['分段标签'],
          },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        };
      }
      if (message.type === 'NOTES_MERGE') {
        return { ok: true, data: notes, usage: { prompt_tokens: 1, completion_tokens: 1 } };
      }
      return { ok: false, error: `unexpected:${message.type}` };
    },
    fmt: {
      // The notes pipeline formats the cues itself — the transcript is never
      // truncated and never doubled with the translation.
      transcriptText: (segments) => (segments || [])
        .map((s) => `[${Math.floor(s.start)}] ${s.text}`).join('\n'),
      notesToMarkdown: () => '', toSrt: () => '', toTxt: () => '',
    },
    toast() {}, sanitizeName: (name) => name,
  };
  vm.createContext(sandbox);
  vm.runInContext(ASR_CONTROLLER_SOURCE, sandbox, { filename: 'content/asr-controller.js' });
  vm.runInContext(MAIN_SOURCE, sandbox, { filename: 'content/main.js' });
  // A test that keeps a job polling for a while replaces the controller's
  // sleep: the default one resolves inside the microtask queue, and a poll
  // that never ends would starve every `await` of this harness.
  if (asrSleep) sandbox.DTA.asr.configure({ sleep: asrSleep });
  await flush();
  return {
    storage, events, counts, statuses, segmentsCalls, notesCalls, metaCalls, removeCalls, panel,
    bgMessages,
    action: (name) => hooks.action(name),
    navigate(id) {
      currentVideoId = id;
      sandbox.location.href = `https://www.youtube.com/watch?v=${id}`;
      sandbox.location.search = `?v=${id}`;
      for (const fn of documentListeners['yt-navigate-finish'] || []) fn();
    },
    changeCfg(nextCfg) {
      const oldValue = storage.cfg;
      storage.cfg = { ...oldValue, ...nextCfg };
      for (const fn of storageListeners) {
        fn({ cfg: { oldValue, newValue: storage.cfg } }, 'local');
      }
    },
  };
}

test('cache is read/migrated before videoInfo and a cached no-caption visit emits zero ASR_START', async () => {
  const h = await createMainHarness({
    stored: {
      [STORAGE_KEY]: {
        segs, trans: ['旧翻译'], notes: { overview: '旧笔记' },
        trackName: 'English', trackLang: 'en', title: 'Legacy video',
      },
    },
  });
  const cacheRead = h.events.findIndex((event) =>
    event === 'storage:get:all' || event === `storage:get:${STORAGE_KEY}`);
  const infoRead = h.events.indexOf('rpc:videoInfo');
  assert.ok(cacheRead >= 0, 'cache must be read');
  assert.ok(infoRead > cacheRead, 'cache read must precede videoInfo');
  assert.equal(h.counts.ASR_START || 0, 0);
  assert.equal(h.storage[STORAGE_KEY].schemaVersion, 2);
  assert.deepEqual(h.segmentsCalls.at(-1), [segs, null]);
  assert.equal(h.notesCalls.length, 0, 'legacy notes must not be claimed as current-model notes');
});

test('versioned cache restores only the matching translation and notes fingerprints', async () => {
  const hash = cache.makeSourceHash(segs);
  const record = cache.migrateLegacy(VIDEO_ID, { segs });
  record.lastAccessedAt = 1;
  record.translations = {
    [cache.translationKey('简体中文', 'model-a', hash)]: {
      segments: ['你好'], complete: true, updatedAt: 1,
    },
  };
  record.notes = {
    [cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)]: {
      data: { overview: '命中笔记' }, updatedAt: 1,
    },
  };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  assert.equal(h.counts.ASR_START || 0, 0);
  assert.deepEqual(h.segmentsCalls.at(-1), [segs, ['你好']]);
  assert.deepEqual(h.notesCalls, [{ overview: '命中笔记' }]);
  assert.ok(h.storage[STORAGE_KEY].lastAccessedAt > 1);
});

test('cold ASR and subsequent AI work are saved under versioned fingerprints', async () => {
  const h = await createMainHarness();
  assert.equal(h.counts.ASR_START, 1);
  await h.action('translate');
  await h.action('notes');
  await flush();
  const record = h.storage[STORAGE_KEY];
  assert.equal(record.schemaVersion, 2);
  const hash = cache.makeSourceHash(segs);
  assert.equal(record.source.sourceHash, hash);
  assert.deepEqual(record.source.segments, segs);
  const translated = record.translations[cache.translationKey('简体中文', 'model-a', hash)];
  assert.deepEqual(translated.segments, ['译:hello']);
  const noted = record.notes[cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)];
  // A one-part video skips the merge: the note is the part result itself.
  assert.equal(noted.data.overview, '分段概述');
  assert.equal(noted.data.title, '分段标题');
  assert.deepEqual(noted.data.tags, ['分段标签']);
  assert.equal(record.activeJob, null);
});

test('an active cached ASR job resumes polling without a second ASR_START', async () => {
  const record = cache.migrateLegacy(VIDEO_ID, {});
  record.activeJob = { kind: 'asr', jobId: 'existing-job', startedAt: 1 };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  assert.equal(h.counts.ASR_START || 0, 0);
  assert.equal(h.counts.ASR_STATUS, 1);
  assert.equal(h.storage[STORAGE_KEY].activeJob, null);
  assert.deepEqual(h.storage[STORAGE_KEY].source.segments, segs);
});

test('an incomplete translation is not restored as a complete cache hit', async () => {
  const hash = cache.makeSourceHash(segs);
  const record = cache.migrateLegacy(VIDEO_ID, { segs });
  record.translations = {
    [cache.translationKey('简体中文', 'model-a', hash)]: {
      segments: ['只有部分批次'], complete: false, updatedAt: 1,
    },
  };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  assert.deepEqual(h.segmentsCalls.at(-1), [segs, null]);
});

test('restore selects exact fingerprints and rejects source/model/language/prompt decoys', async () => {
  const hash = cache.makeSourceHash(segs);
  const otherHash = cache.makeSourceHash([{ ...segs[0], text: 'other' }]);
  const record = makeRecord();
  record.translations = {
    [cache.translationKey('简体中文', 'model-a', hash)]: { segments: ['正确'], complete: true },
    [cache.translationKey('简体中文', 'model-a', otherHash)]: { segments: ['错源'], complete: true },
    [cache.translationKey('简体中文', 'model-b', hash)]: { segments: ['错模型'], complete: true },
    [cache.translationKey('English', 'model-a', hash)]: { segments: ['wrong language'], complete: true },
  };
  record.notes = {
    [cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)]: { data: { overview: '正确笔记' } },
    [cache.noteKey('简体中文', 'model-a', otherHash, NOTES_VERSION)]: { data: { overview: '错源' } },
    [cache.noteKey('简体中文', 'model-a', hash, 'notes-v1')]: { data: { overview: '错提示词' } },
  };
  const hit = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  assert.deepEqual(hit.segmentsCalls.at(-1), [segs, ['正确']]);
  assert.deepEqual(hit.notesCalls, [{ overview: '正确笔记' }]);

  const miss = await createMainHarness({
    stored: { [STORAGE_KEY]: record }, cfg: { targetLang: 'English', model: 'model-b' },
  });
  assert.deepEqual(miss.segmentsCalls.at(-1), [segs, null]);
  assert.equal(miss.notesCalls.length, 0);
});

test('deferred translation cannot write old output under a same-length replacement source', async () => {
  const replacement = [{ start: 0, end: 1, text: 'other' }];
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord() }, info: captionedInfo,
    fetchSegments: async () => ({
      segments: replacement, track: { name: 'Replacement', lang: 'en', kind: '' },
    }),
    bg: (message) => message.type === 'TRANSLATE' ? gate.promise : { ok: false },
  });
  const translating = h.action('translate');
  await until(() => h.counts.TRANSLATE === 1);
  await h.action('load');
  gate.resolve({ ok: true, data: [{ i: 0, t: 'stale translation' }] });
  await translating;
  await flush();
  assert.equal(h.storage[STORAGE_KEY].source.sourceHash, cache.makeSourceHash(replacement));
  assert.deepEqual(Object.keys(h.storage[STORAGE_KEY].translations || {}), []);
});

test('a translation that ran under the old config is kept under the OLD fingerprint', async () => {
  // The language/model changed while the request was in flight. The answer
  // must NOT land under the new fingerprint (it was produced for the old
  // one) — but it was PAID for, so it is kept under the fingerprint it
  // belongs to instead of being thrown away.
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord() },
    bg: (message) => message.type === 'TRANSLATE' ? gate.promise : { ok: false },
  });
  const translating = h.action('translate');
  await until(() => h.counts.TRANSLATE === 1);
  h.changeCfg({ targetLang: 'English', model: 'model-b' });
  gate.resolve({ ok: true, data: [{ i: 0, t: 'old config output' }] });
  await translating;
  await flush();

  const hash = cache.makeSourceHash(segs);
  const oldKey = cache.translationKey('简体中文', 'model-a', hash);
  const newKey = cache.translationKey('English', 'model-b', hash);
  const stored = h.storage[STORAGE_KEY].translations || {};
  assert.equal(stored[newKey], undefined,
    'the old answer must never be stored under the new fingerprint');
  assert.ok(stored[oldKey], 'the paid batches are kept under the old fingerprint');
  assert.deepEqual(stored[oldKey].segments, ['old config output']);
  assert.equal(stored[oldKey].complete, true);
  assert.equal(stored[oldKey].missingCount, 0);
});

test('a configuration change that does not touch the language or the model does not abort the translation', async () => {
  // The master switch, "only no captions" and the poll interval have
  // nothing to do with the translation: changing them must not throw the
  // paid work away (that was the "silent discard" defect).
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord() },
    bg: (message) => message.type === 'TRANSLATE' ? gate.promise : { ok: false },
  });
  const translating = h.action('translate');
  await until(() => h.counts.TRANSLATE === 1);
  h.changeCfg({ onlyNoCaptions: false, asrPollMs: 1000, autoLoad: false });
  gate.resolve({ ok: true, data: [{ i: 0, t: '译文' }] });
  await translating;
  await flush();

  const hash = cache.makeSourceHash(segs);
  const key = cache.translationKey('简体中文', 'model-a', hash);
  assert.ok(h.storage[STORAGE_KEY].translations[key], 'the translation is saved');
  assert.deepEqual(h.storage[STORAGE_KEY].translations[key].segments, ['译文']);
  assert.equal(h.storage[STORAGE_KEY].translations[key].complete, true);
  // The operation COMPLETED — it was not aborted and salvaged afterwards:
  // the status line carries the success message (an aborted operation
  // leaves "翻译中 0/1" behind, which is exactly the silent stall).
  assert.ok(h.statuses.some((text) => text.includes('翻译完成')),
    `the translation must complete, not be salvaged: ${JSON.stringify(h.statuses)}`);
  assert.ok(h.statuses.some((text) => text.includes('翻译中 1/1')),
    `the batch counter must reach the end: ${JSON.stringify(h.statuses)}`);
});

test('a failed batch keeps the paid lines as a complete cache entry', async () => {
  // 20 lines are two batches (18 + 2): the first one succeeds, the second
  // one fails. A batch-level failure must not throw the lines that WERE
  // translated away: the partial translation is stored as a complete entry
  // with the number of lines that are still untranslated, so the next visit
  // does not pay for them a second time.
  const longSegs = Array.from({ length: 20 }, (_, i) => ({ start: i, end: i + 1, text: `line ${i}` }));
  const hash = cache.makeSourceHash(longSegs);
  const key = cache.translationKey('简体中文', 'model-a', hash);
  let calls = 0;
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord(VIDEO_ID, longSegs) },
    bg: (message) => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          data: message.payload.items.map((item) => ({ i: item.i, t: `译:${item.text}` })),
        };
      }
      return { ok: false, error: 'HTTP 503: busy' };
    },
  });
  await h.action('translate');
  await flush();
  const stored = h.storage[STORAGE_KEY].translations?.[key];
  assert.ok(stored, 'the translation is stored');
  assert.equal(stored.complete, true,
    'a partial translation is restored as a full cache hit');
  assert.equal(stored.missingCount, 2, 'the two untranslated lines are counted');
  assert.equal(stored.segments.length, 20);
  assert.equal(stored.segments[0], '译:line 0', 'the paid line keeps its translation');
  assert.equal(stored.segments[19], 'line 19', 'the unpaid line keeps its original text');
});

test('deferred translation cannot mutate a newly navigated video cache', async () => {
  const otherId = 'zyxwvutsrqp';
  const otherSegs = [{ start: 0, end: 1, text: 'new video' }];
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord(), [`dta:${otherId}`]: makeRecord(otherId, otherSegs) },
    bg: (message) => message.type === 'TRANSLATE' ? gate.promise : { ok: false },
  });
  const translating = h.action('translate');
  await until(() => h.counts.TRANSLATE === 1);
  h.navigate(otherId);
  await flush();
  gate.resolve({ ok: true, data: [{ i: 0, t: 'stale navigation output' }] });
  await translating;
  await flush();
  assert.deepEqual(Object.keys(h.storage[`dta:${otherId}`].translations || {}), []);
  assert.deepEqual(h.storage[`dta:${otherId}`].source.segments, otherSegs);
});

test('deferred notes cannot write under a replacement source', async () => {
  const replacement = [{ start: 0, end: 1, text: 'other' }];
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord() }, info: captionedInfo,
    fetchSegments: async () => ({
      segments: replacement, track: { name: 'Replacement', lang: 'en', kind: '' },
    }),
    bg: (message) => message.type === 'NOTES_CHUNK' ? gate.promise : { ok: false },
  });
  const noting = h.action('notes');
  await until(() => h.counts.NOTES_CHUNK === 1);
  await h.action('load');
  gate.resolve({ ok: true, data: { overview: 'stale notes' } });
  await noting;
  await flush();
  assert.deepEqual(Object.keys(h.storage[STORAGE_KEY].notes || {}), []);
});

test('the notes chunk request carries the original transcript only', async () => {
  // Two parts (the second one starts after the 20 minute mark), so the
  // pipeline really runs a chunk request AND a merge request.
  const longSegs = [
    { start: 0, end: 60, text: 'first part' },
    { start: 1200, end: 1260, text: 'second part' },
  ];
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: makeRecord(VIDEO_ID, longSegs) } });
  await h.action('translate');
  await h.action('notes');
  await flush();
  const request = h.bgMessages.find((message) => message.type === 'NOTES_CHUNK');
  assert.ok(request, 'the notes pipeline must send a chunk request');
  assert.ok(request.payload.transcript.includes('first part'), 'the original cue must be in the prompt');
  assert.equal(request.payload.transcript.includes('译:'), false,
    'the translation must not be doubled into the notes prompt');
  assert.ok(h.bgMessages.some((message) => message.type === 'NOTES_MERGE'),
    'a multi-part pipeline must merge the chunk results');
});

test('a short video needs one chunk request and no merge request', async () => {
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: makeRecord() } });
  await h.action('notes');
  await flush();
  assert.equal(h.counts.NOTES_CHUNK, 1);
  assert.equal(h.counts.NOTES_MERGE || 0, 0, 'a one-part video must not pay for a merge');
  const hash = cache.makeSourceHash(segs);
  const noted = h.storage[STORAGE_KEY].notes[cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)];
  assert.ok(noted.data, 'the note is stored');
  assert.equal(noted.data.title, '分段标题');
  assert.equal(noted.data.overview, '分段概述');
  assert.deepEqual(noted.data.tags, ['分段标签']);
});

test('the resume status names the first part that is still missing', async () => {
  const longSegs = [
    { start: 0, end: 60, text: 'part one' },
    { start: 1200, end: 1260, text: 'part two' },
    { start: 2400, end: 2460, text: 'part three' },
  ];
  const hash = cache.makeSourceHash(longSegs);
  const record = makeRecord(VIDEO_ID, longSegs);
  record.notes = {
    [cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)]: {
      data: null,
      // a hole in the middle: part 2 is done, part 1 is not
      checkpoints: [
        { index: 0, total: 3, start: 0, end: 60, notes: { chapters: [], keyPoints: [], glossary: [] } },
        { index: 2, total: 3, start: 2400, end: 2460, notes: { chapters: [], keyPoints: [], glossary: [] } },
      ],
      updatedAt: 1,
    },
  };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  await h.action('notes');
  await flush();
  assert.ok(
    h.statuses.some((text) => text.includes('从第 2 段继续')),
    `the status must name the first missing part: ${JSON.stringify(h.statuses)}`
  );
  const requested = h.bgMessages
    .filter((message) => message.type === 'NOTES_CHUNK')
    .map((message) => message.payload.chunkIndex);
  assert.deepEqual(requested, [1], 'only the missing part is requested');
});

test('the notes of an older prompt version are dropped when the current one is written', async () => {
  const hash = cache.makeSourceHash(segs);
  const record = makeRecord();
  record.notes = {
    [cache.noteKey('简体中文', 'model-a', hash, 'notes-v1')]: {
      data: { overview: '旧版本笔记' }, updatedAt: 1,
    },
  };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  await h.action('notes');
  await flush();
  const notes = h.storage[STORAGE_KEY].notes;
  assert.equal(notes[cache.noteKey('简体中文', 'model-a', hash, 'notes-v1')], undefined,
    'the stale note of the old prompt version is gone');
  assert.ok(notes[cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)]);
});

test('an interrupted notes run resumes from the stored checkpoints', async () => {
  // Two parts: the first one is longer than 20 minutes, so the transcript
  // has to be split — and the second part fails.
  const longSegs = [
    { start: 0, end: 60, text: 'part one' },
    { start: 1200, end: 1260, text: 'part two' },
  ];
  const record = makeRecord(VIDEO_ID, longSegs);
  const gate = deferred();
  let failed = false;
  const bg = (message) => {
    if (message.type === 'NOTES_CHUNK' && message.payload.chunkIndex === 1 && !failed) {
      failed = true;
      return gate.promise;
    }
    if (message.type === 'NOTES_CHUNK') {
      return {
        ok: true,
        data: {
          chapters: [{ start: message.payload.chunkStart, title: 'part', summary: 's' }],
          keyPoints: [`takeaway ${message.payload.chunkIndex}`], glossary: [],
        },
      };
    }
    if (message.type === 'NOTES_MERGE') {
      return {
        ok: true,
        data: {
          title: 't', overview: 'o', chapters: [], keyPoints: [], glossary: [], tags: [],
        },
      };
    }
    return { ok: false };
  };

  const first = await createMainHarness({ stored: { [STORAGE_KEY]: record }, bg });
  const noting = first.action('notes');
  await until(() => first.counts.NOTES_CHUNK === 2);
  gate.resolve({ ok: false, error: 'boom' });
  await noting;
  await flush(60);

  const hash = cache.makeSourceHash(longSegs);
  const key = cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION);
  const stored = first.storage[STORAGE_KEY].notes[key];
  assert.ok(stored, 'the checkpoints must be stored under the note fingerprint');
  assert.equal(stored.checkpoints.length, 1, 'the finished part is checkpointed');
  assert.equal(stored.checkpoints[0].index, 0);
  assert.equal(stored.data, null, 'no finished note yet');

  // The second run only asks for the part that is still missing.
  const second = await createMainHarness({ stored: { [STORAGE_KEY]: first.storage[STORAGE_KEY] }, bg });
  await second.action('notes');
  await flush(60);
  const chunkRequests = second.bgMessages.filter((message) => message.type === 'NOTES_CHUNK');
  assert.equal(chunkRequests.length, 1, 'the checkpointed part is not requested again');
  assert.equal(chunkRequests[0].payload.chunkIndex, 1);
  const saved = second.storage[STORAGE_KEY].notes[key];
  assert.ok(saved.data, 'the merged note is stored');
  assert.equal(saved.checkpoints.length, 2);
});

test('a checkpoint write never carries a note of another model into this fingerprint', async () => {
  const hash = cache.makeSourceHash(segs);
  const record = makeRecord();
  record.notes = {
    [cache.noteKey('简体中文', 'model-a', hash, NOTES_VERSION)]: {
      data: { overview: '模型 A 的笔记' }, updatedAt: 1,
    },
  };
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: record },
    bg: (message) => (message.type === 'NOTES_CHUNK'
      ? { ok: true, data: { chapters: [], keyPoints: [], glossary: [] } }
      : { ok: false, error: 'merge-failed' }),
  });
  assert.deepEqual(h.notesCalls, [{ overview: '模型 A 的笔记' }]);
  // The model changes while the old note is still on screen.
  h.changeCfg({ model: 'model-b' });
  const noting = h.action('notes');
  await until(() => h.counts.NOTES_CHUNK === 1);
  await noting;
  await flush(60);
  const keyB = cache.noteKey('简体中文', 'model-b', hash, NOTES_VERSION);
  const storedB = h.storage[STORAGE_KEY].notes[keyB];
  assert.ok(storedB, 'the new model gets its own entry');
  assert.notEqual(storedB.data && storedB.data.overview, '模型 A 的笔记',
    'the note of the other model is not copied over');
  assert.equal(storedB.checkpoints.length, 1);
});

test('successful empty ASR is cached as done, clears its job, and is not repeated', async () => {
  const emptyBg = (message) => {
    if (message.type === 'ASR_START') return { ok: true, jobId: 'empty-job' };
    if (message.type === 'ASR_STATUS') {
      return { ok: true, status: 'done', title: 'Silent', duration: 1, segments: [] };
    }
    return { ok: false };
  };
  const first = await createMainHarness({ bg: emptyBg });
  assert.equal(first.counts.ASR_START, 1);
  assert.equal(first.storage[STORAGE_KEY].source.status, 'done');
  assert.deepEqual(first.storage[STORAGE_KEY].source.segments, []);
  assert.equal(first.storage[STORAGE_KEY].activeJob, null);

  const second = await createMainHarness({
    stored: { [STORAGE_KEY]: first.storage[STORAGE_KEY] }, bg: emptyBg,
  });
  assert.equal(second.counts.ASR_START || 0, 0);
  assert.equal(second.counts.ASR_STATUS || 0, 0);
  assert.ok(second.statuses.some((text) => text.includes('已恢复缓存：0 条字幕')));
});

test('ASR completion cannot clear a competing tab active job', async () => {
  const record = makeRecord(VIDEO_ID, []);
  record.source.status = 'missing';
  record.activeJob = { kind: 'asr', jobId: 'own-job', ownerId: 'owner-a', startedAt: 1 };
  const gate = deferred();
  let inject = false;
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: record },
    storageHooks: {
      get(keys, storage) {
        if (inject && keys === null) {
          storage[STORAGE_KEY].activeJob = {
            kind: 'asr', jobId: 'other-job', ownerId: 'owner-b', startedAt: 2,
          };
        }
      },
    },
    bg: (message) => message.type === 'ASR_STATUS' ? gate.promise : { ok: false },
  });
  await until(() => h.counts.ASR_STATUS === 1);
  inject = true;
  gate.resolve({ ok: true, status: 'done', title: 'Done', segments: segs });
  await flush(60);
  assert.equal(h.storage[STORAGE_KEY].activeJob.jobId, 'other-job');
});

test('pruning rechecks latest storage and never removes a newly active record', async () => {
  const stored = { [STORAGE_KEY]: { segs, lastAccessedAt: 999 } };
  for (let i = 0; i < 51; i++) {
    stored[`dta:v${i}`] = { lastAccessedAt: i + 1, updatedAt: i + 1, activeJob: null };
  }
  let injected = false;
  const h = await createMainHarness({
    stored,
    storageHooks: {
      set(values, storage) {
        if (!injected && values[STORAGE_KEY]) {
          injected = true;
          storage['dta:v0'].activeJob = { kind: 'asr', jobId: 'new-active', startedAt: 99 };
          storage['dta:v0'].updatedAt = 100;
        }
      },
    },
  });
  assert.equal(h.storage['dta:v0'].activeJob.jobId, 'new-active');
  assert.equal(h.removeCalls.flat().includes('dta:v0'), false);
});

test('SPA navigation during active-job persistence blocks the stale ASR_START', async () => {
  const otherId = 'zyxwvutsrqp';
  const otherSegs = [{ start: 0, end: 1, text: 'new video' }];
  const gate = deferred();
  let blocked = false;
  const h = await createMainHarness({
    stored: { [`dta:${otherId}`]: makeRecord(otherId, otherSegs) },
    storageHooks: {
      async set(values) {
        if (!blocked && values[STORAGE_KEY]?.activeJob) {
          blocked = true;
          await gate.promise;
        }
      },
    },
  });
  await until(() => blocked);
  h.navigate(otherId);
  await flush();
  gate.resolve();
  await flush(60);
  assert.equal(h.counts.ASR_START || 0, 0);
  assert.deepEqual(h.storage[`dta:${otherId}`].source.segments, otherSegs);

  // The aborted pending marker must not make the original video permanently
  // unrecoverable: revisiting it may start a fresh owned job.
  h.navigate(VIDEO_ID);
  await flush(60);
  assert.equal(h.counts.ASR_START, 1, JSON.stringify({
    record: h.storage[STORAGE_KEY],
    rpcs: h.events.filter((event) => event.startsWith('rpc:')),
    writes: h.events.filter((event) => event.startsWith('storage:set')),
  }));
});

test('two cold tabs cannot acquire the same pending ASR owner ID', async () => {
  const shared = {};
  const startGate = deferred();
  const first = await createMainHarness({
    sharedStorage: shared, uuid: 'tab-a',
    bg: (message) => message.type === 'ASR_START' ? startGate.promise : { ok: false },
  });
  await until(() => first.counts.ASR_START === 1);
  const pendingOwner = shared[STORAGE_KEY].activeJob.ownerId;
  const second = await createMainHarness({ sharedStorage: shared, uuid: 'tab-b' });
  assert.equal(second.counts.ASR_START || 0, 0, 'the second tab submits no second job');
  // The second tab may resume the SAME job (it polls the same job id), but
  // it never becomes the owner of the pending marker.
  const marker = shared[STORAGE_KEY].activeJob;
  assert.ok(!marker || marker.ownerId === pendingOwner,
    `the pending owner must not change: ${JSON.stringify(marker)}`);
  startGate.resolve({ ok: true, jobId: 'first-job' });
  await flush(60);
});

test('navigation after ASR_START persists the returned ID for later resume', async () => {
  const otherId = 'zyxwvutsrqp';
  const gate = deferred();
  const h = await createMainHarness({
    stored: { [`dta:${otherId}`]: makeRecord(otherId, [{ start: 0, end: 1, text: 'B' }]) },
    bg: (message) => message.type === 'ASR_START' ? gate.promise :
      (message.type === 'ASR_STATUS' ? { ok: true, status: 'done', segments: segs } : { ok: false }),
  });
  await until(() => h.counts.ASR_START === 1);
  h.navigate(otherId);
  await flush();
  gate.resolve({ ok: true, jobId: 'returned-after-navigation' });
  await flush(60);
  assert.equal(h.storage[STORAGE_KEY].activeJob.jobId, 'returned-after-navigation');

  h.navigate(VIDEO_ID);
  await flush(60);
  assert.equal(h.counts.ASR_START, 1);
  assert.equal(h.counts.ASR_STATUS, 1);
});

test('legacy migration cannot overwrite a newer schema-2 source from another writer', async () => {
  const replacement = [{ start: 0, end: 1, text: 'new versioned source' }];
  let gets = 0;
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: { segs, title: 'legacy' } },
    storageHooks: {
      get(keys, storage) {
        if (keys !== null) return;
        gets++;
        if (gets === 2) storage[STORAGE_KEY] = makeRecord(VIDEO_ID, replacement);
      },
    },
  });
  assert.equal(h.storage[STORAGE_KEY].schemaVersion, 2);
  assert.deepEqual(h.storage[STORAGE_KEY].source.segments, replacement);
});

test('a failed full-translation save is not downgraded to a partial cache entry', async () => {
  const hash = cache.makeSourceHash(segs);
  const key = cache.translationKey('简体中文', 'model-a', hash);
  let failures = 1;
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: makeRecord() },
    storageHooks: {
      beforeSet(values) {
        if (values[STORAGE_KEY]?.translations?.[key] && failures-- > 0) {
          throw new Error('injected storage failure');
        }
      },
    },
  });
  await h.action('translate');
  await flush();
  assert.equal(h.storage[STORAGE_KEY].translations[key], undefined);
});

test('a failed post-ASR_START marker write preserves the returned job ID', async () => {
  let failed = false;
  const h = await createMainHarness({
    storageHooks: {
      beforeSet(values) {
        const job = values[STORAGE_KEY]?.activeJob;
        if (job?.jobId === 'job-1' && !failed) {
          failed = true;
          throw new Error('injected marker-write failure');
        }
      },
    },
    bg: (message) => {
      if (message.type === 'ASR_START') return { ok: true, jobId: 'job-1' };
      return { ok: true, status: 'done', segments: segs };
    },
  });
  await flush(60);
  assert.equal(h.storage[STORAGE_KEY].activeJob.jobId, 'job-1');
});

test('enabled UI still opens while onlyNoCaptions suppresses automatic caption work', async () => {
  const h = await createMainHarness({
    cfg: { onlyNoCaptions: true, autoModeV3: 1 },
    info: {
      videoId: VIDEO_ID, title: 'Captioned', captionTracks: [
        { baseUrl: 'https://example.invalid/timedtext', lang: 'en', kind: '', name: 'English' },
      ],
    },
  });
  assert.ok(h.events.includes('panel:open'));
  assert.equal(h.counts.ASR_START || 0, 0);
  assert.equal(h.events.includes('fetchSegments'), false);
});

test('global disable destroys the UI before cache or videoInfo work', async () => {
  const h = await createMainHarness({ cfg: { enabled: false } });
  assert.ok(h.events.includes('panel:destroy'));
  assert.ok(h.events.includes('subs:false'));
  assert.equal(h.events.includes('rpc:videoInfo'), false);
  assert.equal(h.events.includes('storage:get:all'), false);
});

test('a dead pending marker (no job id) is dropped and the video starts again', async () => {
  // The marker of a submission that never happened must not block the
  // video forever: it is older than one poll interval, so it is dead.
  const old = Date.now() - 60000;
  const record = makeRecord(VIDEO_ID, []);
  record.source.status = 'missing';
  record.activeJob = {
    kind: 'asr', jobId: null, ownerId: 'old-tab:1', startedAt: old, updatedAt: old,
  };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record } });
  await until(() => h.counts.ASR_START === 1);
  assert.equal(h.counts.ASR_START, 1, 'the dead marker no longer blocks the video');
  assert.notEqual(h.storage[STORAGE_KEY].activeJob?.ownerId, 'old-tab:1',
    'the dead marker is gone');
});

/* ---------------- M6 — the two acceptance fixes, pinned ---------------- */

test('M6: a captioned video with a stored job resumes the job, not the caption branch', async () => {
  // The resume was hoisted above the caption branch: a job the user
  // started with the button on a captioned video has to survive a refresh
  // exactly like the automatic one does.
  const record = cache.migrateLegacy(VIDEO_ID, {});
  record.activeJob = { kind: 'asr', jobId: 'existing-job', ownerId: 'tab-a:1', submitted: true, startedAt: 1 };
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: record }, info: captionedInfo });
  assert.equal(h.counts.ASR_START || 0, 0, 'no second job is submitted');
  assert.ok(h.counts.ASR_STATUS >= 1, 'the stored job is polled');
});

test('M6: a restored cache on a captioned video is not called "not processed"', async () => {
  // A restored cache already shows the subtitles: "not processed" would
  // describe a video whose list is on screen as not processed.
  const h = await createMainHarness({ stored: { [STORAGE_KEY]: makeRecord() }, info: captionedInfo });
  assert.equal(h.statuses.some((text) => text.includes('不自动处理')), false,
    `the status must not claim "not processed": ${JSON.stringify(h.statuses)}`);
  assert.ok(h.statuses.at(-1).includes('已恢复缓存'),
    `the last status must be the restore: ${JSON.stringify(h.statuses)}`);
});

/* ---------------- I4 — the engine is on the wire ----------------------- */

test('I4: the engine that produced the transcript is shown and cached', async () => {
  const h = await createMainHarness({
    bg: (message) => {
      if (message.type === 'ASR_START') return { ok: true, jobId: 'cloud-job' };
      if (message.type === 'ASR_STATUS') {
        return {
          ok: true, status: 'done', progress: 100, title: 'Cloud video', duration: 1,
          provider: 'groq', mode: 'cloud', segments: segs,
        };
      }
      return { ok: false };
    },
  });
  await flush(60);
  const record = h.storage[STORAGE_KEY];
  assert.equal(record.source.kind, 'asr');
  assert.equal(record.source.provider, 'groq', 'the real engine is cached');
  assert.equal(record.source.trackName, '云端转写 (groq)');
  assert.ok(h.statuses.some((text) => text.includes('云端转写 (groq)')),
    `the status must name the engine: ${JSON.stringify(h.statuses)}`);
});

test('I4: a local GPU transcription stays "本地转写 (faster-whisper GPU)"', async () => {
  const h = await createMainHarness();
  await flush(60);
  const record = h.storage[STORAGE_KEY];
  assert.equal(record.source.provider, 'faster-whisper');
  assert.equal(record.source.trackName, '本地转写 (faster-whisper GPU)');
  assert.ok(h.statuses.some((text) => text.includes('本地转写完成')));
});

test('I4: a selected cloud provider without a key is reported as the local run it really is', async () => {
  // The service echoes the CONFIGURED provider even when the missing key made
  // it run on the local GPU: "groq" + mode "local" must never be announced as
  // a cloud transcription, and the user learns why the cloud did not run.
  const h = await createMainHarness({
    bg: (message) => {
      if (message.type === 'ASR_START') return { ok: true, jobId: 'no-key-job' };
      if (message.type === 'ASR_STATUS') {
        return {
          ok: true, status: 'done', progress: 100, title: 'No key video', duration: 1,
          provider: 'groq', mode: 'local', segments: segs,
        };
      }
      return { ok: false };
    },
  });
  await flush(60);
  const record = h.storage[STORAGE_KEY];
  assert.equal(record.source.provider, 'faster-whisper');
  assert.equal(record.source.trackName, '本地转写 (faster-whisper GPU)');
  assert.ok(h.statuses.every((text) => !text.includes('云端转写')),
    `a local run is never announced as a cloud one: ${JSON.stringify(h.statuses)}`);
  assert.ok(h.statuses.some((text) => text.includes('本地转写完成')));
  assert.ok(h.statuses.some((text) => text.includes('未配置') && text.includes('groq') && text.includes('Key')),
    `the status says why the cloud engine did not run: ${JSON.stringify(h.statuses)}`);
});

/* ---------------- I5 — a service restart resumes the same job ---------- */

test('I5: a service restart re-submits the SAME job id (the chunks are not paid twice)', async () => {
  const starts = [];
  let statuses = 0;
  const h = await createMainHarness({
    bg: (message) => {
      if (message.type === 'ASR_START') {
        starts.push(message.payload.jobId);
        return { ok: true, jobId: message.payload.jobId };
      }
      if (message.type === 'ASR_STATUS') {
        statuses += 1;
        if (statuses === 1) {
          return {
            ok: true, status: 'error',
            error: '服务重启：云端任务的分块进度已保存，请用同一 jobId 重新提交以继续',
          };
        }
        return { ok: true, status: 'done', progress: 100, title: 'T', duration: 1, segments: segs };
      }
      return { ok: false };
    },
  });
  await flush(120);
  assert.equal(starts.length, 2, `the job is submitted again: ${JSON.stringify(starts)}`);
  assert.equal(starts[0], starts[1], 'the SAME job id is re-submitted');
  assert.equal(h.storage[STORAGE_KEY].activeJob, null, 'the finished job clears the marker');
  assert.deepEqual(h.storage[STORAGE_KEY].source.segments, segs, 'the transcript is saved');
});

/* ---------------- I6 — the quota prune is guarded ---------------------- */

test('I6: the quota prune never removes a record another writer just changed', async () => {
  const stored = { [STORAGE_KEY]: makeRecord() };
  for (let i = 0; i < 30; i++) {
    stored[`dta:v${i}`] = { lastAccessedAt: i + 1, updatedAt: i + 1, activeJob: null };
  }
  let injected = false;
  let reads = 0;
  const h = await createMainHarness({
    stored,
    storageHooks: {
      beforeSet(values) {
        // Only the translation write (a non-empty translations entry)
        // hits the quota: the init's cache touch must stay clean.
        const translations = values[STORAGE_KEY]?.translations;
        if (!injected && translations && Object.keys(translations).length > 0) {
          injected = true;
          throw new Error('QUOTA_BYTES quota exceeded');
        }
      },
      get(keys, storage) {
        if (!injected || keys !== null) return;
        reads += 1;
        // The second read of the prune: a concurrent writer has just
        // changed this record since the prune read it the first time.
        if (reads === 2) {
          storage['dta:v0'].updatedAt = 999;
          storage['dta:v0'].lastAccessedAt = 999;
        }
      },
    },
  });
  await h.action('translate');
  await flush(60);
  assert.ok(injected, 'the quota error was injected');
  assert.ok(h.storage['dta:v0'], 'the changed record survives the prune');
  assert.equal(h.storage['dta:v1'], undefined, 'the untouched old records are still pruned');
});

/* ---------------- C1 — the "job just finished" window ------------------ */

test('C1: a job that finishes before the disable keeps its marker', async () => {
  // The service refuses to cancel a succeeded job and answers
  // {ok:true, status:"done"} without touching anything. The marker MUST
  // survive the disable: it is the only pointer to the finished
  // transcript, and the next visit has to resume THAT job.
  const record = cache.migrateLegacy(VIDEO_ID, {});
  record.activeJob = {
    kind: 'asr', jobId: 'done-job', ownerId: 'tab-a:1', submitted: true, startedAt: 1,
  };
  let releaseCancel;
  const cancelGate = new Promise((resolve) => { releaseCancel = resolve; });
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: record },
    // A poll that never ends must yield to the event loop, or it starves
    // every `await` of this harness.
    asrSleep: () => new Promise((resolve) => setImmediate(resolve)),
    bg: (message) => {
      if (message.type === 'ASR_STATUS') {
        return { ok: true, status: 'transcribing', progress: 50 };
      }
      if (message.type === 'ASR_CANCEL') {
        // The service answers only after the poll has given up.
        return cancelGate.then(() => ({ ok: true, status: 'done' }));
      }
      return { ok: false };
    },
  });
  await until(() => h.counts.ASR_STATUS >= 1);
  // The user switches the extension off while the job is still running.
  h.changeCfg({ enabled: false });
  await flush(30);
  assert.equal(h.counts.ASR_CANCEL || 0, 1, 'the job is cancelled at the service');
  // The service says the job has ALREADY finished.
  releaseCancel();
  await flush(30);
  assert.equal(h.storage[STORAGE_KEY].activeJob?.jobId, 'done-job',
    'the marker of a finished job survives the disable');
});

test('C1: the next visit resumes the SAME job instead of paying for it again', async () => {
  const record = cache.migrateLegacy(VIDEO_ID, {});
  record.activeJob = {
    kind: 'asr', jobId: 'done-job', ownerId: 'tab-a:1', submitted: true, startedAt: 1,
  };
  let releaseCancel;
  const cancelGate = new Promise((resolve) => { releaseCancel = resolve; });
  const h = await createMainHarness({
    stored: { [STORAGE_KEY]: record },
    // A poll that never ends must yield to the event loop, or it starves
    // every `await` of this harness.
    asrSleep: () => new Promise((resolve) => setImmediate(resolve)),
    bg: (message) => {
      if (message.type === 'ASR_STATUS') {
        return { ok: true, status: 'transcribing', progress: 50 };
      }
      if (message.type === 'ASR_CANCEL') {
        return cancelGate.then(() => ({ ok: true, status: 'done' }));
      }
      return { ok: false };
    },
  });
  await until(() => h.counts.ASR_STATUS >= 1);
  h.changeCfg({ enabled: false });
  await flush(30);
  releaseCancel();
  await flush(30);

  // The next visit (a fresh page load with the same cache).
  const second = await createMainHarness({
    stored: { [STORAGE_KEY]: h.storage[STORAGE_KEY] },
    bg: (message) => (message.type === 'ASR_STATUS'
      ? { ok: true, status: 'done', progress: 100, title: 'T', duration: 1, segments: segs }
      : { ok: false }),
  });
  await flush(60);
  assert.equal(second.counts.ASR_START || 0, 0, 'no second ASR job is paid for');
  assert.ok(second.counts.ASR_STATUS >= 1, 'the SAME job is polled');
  assert.deepEqual(second.storage[STORAGE_KEY].source.segments, segs,
    'the finished transcript is fetched and cached');
});
