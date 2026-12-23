/**
 * The CROSS-LAYER guard of the final fix wave.
 *
 * Every other suite pins ONE layer in isolation: the service worker is
 * driven alone (integration-retry.test.mjs), the content script is driven
 * alone (cache.test.mjs). That is exactly how the content-level retry
 * survived three review rounds: the worker retried a 429 four times (as
 * designed) and the content script retried the failed batch once more — so
 * one batch cost EIGHT requests end to end.
 *
 * These tests drive the REAL main.js AND the REAL sw.js together against a
 * stand-in provider and count the requests that actually leave the
 * browser:
 *
 *   - a 401 must cost exactly ONE request end to end,
 *   - a 429 must cost at most FOUR attempts end to end (the worker's own
 *     bounded retry), never eight.
 *
 * Run: node --test tests/*.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cache = require('../DeepTubeAssistant/content/cache.js');
const notesPipeline = require('../DeepTubeAssistant/content/notes-pipeline.js');
const translation = require('../DeepTubeAssistant/content/translation-core.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_DIR = join(ROOT, 'DeepTubeAssistant');
const SW_PATH = join(EXTENSION_DIR, 'sw.js');
const SW_SOURCE = readFileSync(SW_PATH, 'utf8');
const MAIN_SOURCE = readFileSync(join(EXTENSION_DIR, 'content', 'main.js'), 'utf8');
const ASR_CONTROLLER_SOURCE = readFileSync(
  join(EXTENSION_DIR, 'content', 'asr-controller.js'), 'utf8');

const VIDEO_ID = 'abcdefghijk';
const STORAGE_KEY = `dta:${VIDEO_ID}`;
const segs = [
  { start: 0, end: 1, text: 'hello' },
  { start: 1, end: 2, text: 'world' },
];
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const flush = async (turns = 40) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * The real service worker against a stand-in provider.
 *
 * Every request is counted; `setTimeout` records the requested delay
 * instead of waiting, so the retry schedule is observable without the
 * suite spending seven seconds on it.
 */
function createServiceWorker(responder) {
  const requests = [];
  const delays = [];
  const sandbox = {
    console, URL, JSON, Promise, Error, Object, Array, Number, String, Boolean, Math, Map, Set,
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return responder(requests.length);
    },
    setTimeout: (fn, ms) => { delays.push(ms); fn(); return 0; },
    clearTimeout: () => {},
    chrome: {
      storage: {
        local: {
          get: async () => ({
            cfg: {
              apiKey: 'test-key-placeholder',
              apiBase: 'https://example.invalid',
              model: 'test-model',
            },
          }),
        },
      },
      runtime: { onMessage: { addListener(fn) { sandbox.__listener = fn; } } },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {}; // the SW upgrade hooks
  sandbox.skipWaiting = async () => {};
  sandbox.clients = { claim: async () => {} };
  sandbox.importScripts = (...files) => {
    for (const file of files) {
      const local = join(EXTENSION_DIR, file);
      const path = existsSync(local) ? local : join(EXTENSION_DIR, file);
      vm.runInContext(readFileSync(path, 'utf8'), sandbox, { filename: file });
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(SW_SOURCE, sandbox, { filename: 'sw.js' });
  return {
    requests,
    delays,
    send: (message) => new Promise((resolve) => { sandbox.__listener(message, {}, resolve); }),
  };
}

/** A Response stand-in with the header bag the worker reads. */
const response = (status, { body = '', headers = {} } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: `STATUS_${status}`,
  headers: {
    get: (name) => {
      const key = Object.keys(headers).find((k) => k.toLowerCase() === String(name).toLowerCase());
      return key ? String(headers[key]) : null;
    },
  },
  text: async () => body,
  json: async () => JSON.parse(body || '{}'),
});

/** The real content orchestrator with browser APIs stubbed. */
async function createContent({ sw }) {
  const storage = {
    [STORAGE_KEY]: (() => {
      const record = cache.migrateLegacy(VIDEO_ID, { segs });
      record.source.status = 'done';
      return record;
    })(),
    cfg: {
      targetLang: '简体中文', model: 'test-model', enabled: true,
      onlyNoCaptions: true, autoModeV3: 1, autoLoad: true, autoTranslate: false, autoAsr: false,
    },
  };
  const statuses = [];
  const counts = {};
  const panel = {
    mount() {}, open() {}, close() {}, toggle() {}, destroy() {},
    onAction(fn) { hooks.action = fn; }, onSeek() {},
    setVideoMeta() {}, setLanguages() {}, getSelectedLanguage() { return ''; },
    setStatus(_tab, text) { statuses.push(text); },
    setSegments() {}, setTranslations() {}, renderNotes() {}, setBusy() {}, highlight() {},
  };
  const hooks = {};
  const local = {
    async get(keys) {
      if (keys === null) return clone(storage);
      if (typeof keys === 'string') return { [keys]: clone(storage[keys]) };
      const out = {};
      for (const key of keys) out[key] = clone(storage[key]);
      return out;
    },
    async set(values) { Object.assign(storage, clone(values)); },
    async remove(keys) {
      for (const key of (Array.isArray(keys) ? keys : [keys])) delete storage[key];
    },
  };
  const sandbox = {
    console, URL,
    location: {
      href: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      search: `?v=${VIDEO_ID}`, pathname: '/watch', origin: 'https://www.youtube.com',
    },
    navigator: { clipboard: { writeText: async () => {} } },
    document: { readyState: 'complete', querySelector() { return null; }, addEventListener() {} },
    chrome: {
      storage: { local, onChanged: { addListener() {} } },
      runtime: { onMessage: { addListener() {} }, lastError: null, getURL: (path) => path },
    },
    setTimeout(fn) { fn(); return 0; }, clearTimeout() {},
  };
  sandbox.window = sandbox;
  sandbox.DTA = {
    cache, notesPipeline, translation,
    store: { get: local.get, set: local.set },
    panel,
    subs: { enabled: true, attach() {}, setTranslations() {}, setEnabled() {} },
    immersive: { enabled: false, toggle: async () => false },
    getVideoId: () => VIDEO_ID,
    findVideoEl: () => null,
    groupSegments: (segments) => segments,
    pickTrack: (tracks) => tracks[0] || null,
    fetchSegments: async () => ({ segments: segs, track: { name: 'English', lang: 'en', kind: '' } }),
    rpc: async (type) => (type === 'videoInfo'
      ? { videoId: VIDEO_ID, title: 'Mock', author: '', duration: 1, captionTracks: [] }
      : {}),
    // The content script talks to the REAL worker.
    bg: async (message) => {
      counts[message.type] = (counts[message.type] || 0) + 1;
      return sw.send(message);
    },
    fmt: {
      transcriptText: (segments) => (segments || []).map((s) => s.text).join(' '),
      notesToMarkdown: () => '', toSrt: () => '', toTxt: () => '',
    },
    toast() {}, sanitizeName: (name) => name,
  };
  vm.createContext(sandbox);
  vm.runInContext(ASR_CONTROLLER_SOURCE, sandbox, { filename: 'content/asr-controller.js' });
  vm.runInContext(MAIN_SOURCE, sandbox, { filename: 'content/main.js' });
  await flush();
  return { storage, statuses, counts, action: (name) => hooks.action(name) };
}

test('cross-layer: a 401 costs exactly ONE provider request end to end', async () => {
  const sw = createServiceWorker(() => response(401, { body: 'invalid api key' }));
  const content = await createContent({ sw });
  await content.action('translate');
  await flush(60);

  assert.equal(sw.requests.length, 1,
    `a 401 must not be asked again: ${sw.requests.length} request(s) left the browser`);
  assert.deepEqual(sw.delays, [], 'a 401 must not wait');
  assert.ok(content.statuses.some((text) => text.includes('批次失败')),
    `the failure must reach the user: ${JSON.stringify(content.statuses)}`);
});

test('cross-layer: a 429 costs at most FOUR provider requests end to end', async () => {
  const sw = createServiceWorker(() => response(429, { body: 'slow down' }));
  const content = await createContent({ sw });
  await content.action('translate');
  await flush(60);

  assert.ok(sw.requests.length <= 4,
    `the bounded retry must hold end to end: ${sw.requests.length} request(s)`);
  assert.ok(sw.requests.length >= 2,
    'the rate limit must really be retried');
  assert.deepEqual(sw.delays, [1000, 2000, 4000].slice(0, sw.requests.length - 1),
    `the waits follow the schedule: ${JSON.stringify(sw.delays)}`);
});

test('cross-layer: a successful batch costs exactly ONE provider request', async () => {
  const reply = JSON.stringify({
    items: segs.map((segment, index) => ({ i: index, t: `译:${segment.text}` })),
  });
  const sw = createServiceWorker(() => response(200, {
    body: JSON.stringify({ choices: [{ message: { content: reply } }], usage: {} }),
  }));
  const content = await createContent({ sw });
  await content.action('translate');
  await flush(60);

  assert.equal(sw.requests.length, 1, 'one batch is one request');
  assert.deepEqual(sw.delays, []);
});

test('cross-layer: a 400 (a malformed request) is not retried either', async () => {
  const sw = createServiceWorker(() => response(400, { body: 'bad request' }));
  const content = await createContent({ sw });
  await content.action('translate');
  await flush(60);

  assert.equal(sw.requests.length, 1, 'a client error is final');
  assert.deepEqual(sw.delays, []);
});
