/**
 * Task 6 — the integration guard for the service worker.
 *
 * These tests run the REAL sw.js against a fake endpoint, so they prove the
 * shipped policy and not only the library: a 401 must cost exactly one
 * request, a 503 must cost at most four, and the error strings the UI
 * shows must not change.
 *
 * The patch that wires sw-lib.js into sw.js is delivered with the report
 * and may not be applied yet. Until it is, these tests skip themselves
 * instead of failing the suite — they wake up the moment the integration
 * lands.
 *
 * Run: node --test tests/*.test.mjs
 */
import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'DeepTubeAssistant');
/**
 * The worker under test. `DTA_SW_FILE` points the suite at another copy —
 * that is how the delivered patch is dry-run against a scratch copy before
 * it is applied to the extension.
 */
const SW_PATH = process.env.DTA_SW_FILE || join(EXTENSION_DIR, 'sw.js');
const SW_SOURCE = readFileSync(SW_PATH, 'utf8');
const SW_DIR = dirname(SW_PATH);

/** The integration is present when the worker pulls the library in and uses it. */
const HAS_RETRY = SW_SOURCE.includes('sw-lib.js') && SW_SOURCE.includes('DeepTubeRetry');
/** The TRANSLATE route reports the lines the model skipped. */
const HAS_MISSING = /\breturn\s*\{[^{}]*\bmissing\b/.test(SW_SOURCE);

/**
 * The real service worker against a fake endpoint: no key, no network.
 * `fetch` answers with `responder(request)`, `setTimeout` records the
 * requested delay instead of waiting.
 */
function createServiceWorker(responder, { apiKey = 'test-key-placeholder' } = {}) {
  const requests = [];
  const delays = [];
  const sandbox = {
    console, URL, JSON, Promise, Error, Object, Array, Number, String, Boolean, Math, Map, Set,
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return responder(requests.length);
    },
    setTimeout: (fn, ms) => {
      delays.push(ms);
      fn();
      return 0;
    },
    clearTimeout: () => {},
    chrome: {
      storage: {
        local: {
          get: async () => ({
            cfg: apiKey
              ? { apiKey, apiBase: 'https://example.invalid', model: 'test-model' }
              : { apiBase: 'https://example.invalid', model: 'test-model' },
          }),
        },
      },
      runtime: { onMessage: { addListener(fn) { sandbox.__listener = fn; } } },
    },
  };
  sandbox.self = sandbox;
  sandbox.addEventListener = () => {}; // the SW upgrade hooks
  sandbox.skipWaiting = async () => {};
  sandbox.clients = { claim: async () => {} };
  sandbox.globalThis = sandbox;
  // The worker loads its library the way the browser does.
  sandbox.importScripts = (...files) => {
    for (const file of files) {
      // Next to the worker copy when it is there, otherwise the extension.
      const local = join(SW_DIR, file);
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

/** An OpenAI-shaped chat completion carrying `content` as the reply. */
const chatBody = (content) =>
  JSON.stringify({ choices: [{ message: { content } }], usage: {} });

// The suites below skip themselves when the integration is not applied.
// This test does NOT skip: the integration is shipped, so the suites have
// to run. A stale marker must never hide a failure behind a silent skip.
test('the retry integration is applied and its suites actually run', () => {
  assert.equal(HAS_RETRY, true, 'sw.js must pull in the retry library');
  assert.equal(HAS_MISSING, true, 'sw.js must report the missing indices');
});

describe('sw.js retry integration', { skip: HAS_RETRY ? false : 'the retry integration is not applied yet' }, () => {
  it('a 401 costs exactly ONE request and is not waited on', async () => {
    const sw = createServiceWorker(() => response(401, { body: 'invalid api key' }));
    const reply = await sw.send({ type: 'TEST' });

    assert.equal(reply.ok, false);
    assert.match(reply.error, /^HTTP 401: invalid api key$/);
    assert.equal(sw.requests.length, 1, 'an auth failure must not be retried');
    assert.deepEqual(sw.delays, [], 'an auth failure must not wait');
  });

  it('a 403 and a 400 cost exactly one request too', async () => {
    for (const status of [400, 403]) {
      const sw = createServiceWorker(() => response(status, { body: 'nope' }));
      const reply = await sw.send({ type: 'TEST' });
      assert.equal(reply.ok, false);
      assert.match(reply.error, new RegExp(`^HTTP ${status}: nope$`));
      assert.equal(sw.requests.length, 1, `HTTP ${status} must not be retried`);
    }
  });

  it('a 503 is retried at most four times and then reports the status', async () => {
    const sw = createServiceWorker(() => response(503, { body: 'busy' }));
    const reply = await sw.send({ type: 'TEST' });

    assert.equal(reply.ok, false);
    assert.match(reply.error, /^HTTP 503: busy$/);
    assert.equal(sw.requests.length, 4, 'four attempts at most');
    assert.deepEqual(sw.delays, [1000, 2000, 4000], 'the waits follow the schedule');
  });

  it('a network error is retried and reported as NETWORK', async () => {
    const sw = createServiceWorker(() => { throw new Error('connection reset'); });
    const reply = await sw.send({ type: 'TEST' });

    assert.equal(reply.ok, false);
    assert.match(reply.error, /^NETWORK: connection reset$/);
    assert.equal(sw.requests.length, 4);
    assert.deepEqual(sw.delays, [1000, 2000, 4000]);
  });

  it('a numeric Retry-After header is honoured', async () => {
    const sw = createServiceWorker(() => response(429, { headers: { 'Retry-After': '7' } }));
    const reply = await sw.send({ type: 'TEST' });

    assert.equal(reply.ok, false);
    assert.match(reply.error, /^HTTP 429/);
    assert.equal(sw.requests.length, 4);
    assert.deepEqual(sw.delays, [7000, 7000, 7000]);
  });

  it('a success after a retry is returned as a success', async () => {
    const sw = createServiceWorker((n) => (n < 3 ? response(503) : response(200, { body: '{"choices":[{"message":{"content":"pong"}}]}' })));
    const reply = await sw.send({ type: 'TEST' });

    assert.equal(reply.ok, true);
    assert.equal(reply.data, 'pong');
    assert.equal(sw.requests.length, 3);
  });

  it('a missing key still costs no request at all', async () => {
    const sw = createServiceWorker(() => response(200), { apiKey: '' });
    const reply = await sw.send({ type: 'TEST' });
    assert.equal(reply.ok, false);
    assert.equal(reply.error, 'NO_KEY');
    assert.equal(sw.requests.length, 0);
  });
});

describe('sw.js TRANSLATE missing indices', { skip: HAS_MISSING ? false : 'the missing-index report is not applied yet' }, () => {
  it('the lines the model skipped are reported by index', async () => {
    const reply = '{"items":[{"i":0,"t":"甲"}]}';
    const sw = createServiceWorker(() => response(200, { body: chatBody(reply) }));
    const result = await sw.send({
      type: 'TRANSLATE',
      payload: {
        items: [{ i: 0, text: 'a' }, { i: 1, text: 'b' }],
        targetLang: '简体中文',
        videoTitle: 'Video',
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    // The worker runs in its own realm, so its objects are compared as JSON.
    assert.deepEqual(
      JSON.parse(JSON.stringify(result.data)),
      [{ i: 0, t: '甲' }, { i: 1, t: 'b' }],
      'the data shape is unchanged'
    );
    assert.deepEqual(JSON.parse(JSON.stringify(result.missing)), [1], 'the skipped line is reported');
  });

  it('a complete answer reports no missing line', async () => {
    const reply = '{"items":[{"i":0,"t":"甲"},{"i":1,"t":"乙"}]}';
    const sw = createServiceWorker(() => response(200, { body: chatBody(reply) }));
    const result = await sw.send({
      type: 'TRANSLATE',
      payload: {
        items: [{ i: 0, text: 'a' }, { i: 1, text: 'b' }],
        targetLang: '简体中文',
        videoTitle: 'Video',
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.missing, []);
  });

  it('a numeric index sent as a string is matched like a number', async () => {
    // The worker and the content side must agree on what an index is: a
    // model that answers "1" instead of 1 means line 1. The worker used to
    // accept only real integers, so such a line was reported as missing
    // and was asked for again for ever.
    const reply = '{"items":[{"i":0,"t":"甲"},{"i":"1","t":"乙"}]}';
    const sw = createServiceWorker(() => response(200, { body: chatBody(reply) }));
    const result = await sw.send({
      type: 'TRANSLATE',
      payload: {
        items: [{ i: 0, text: 'a' }, { i: 1, text: 'b' }],
        targetLang: '简体中文',
        videoTitle: 'Video',
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
      JSON.parse(JSON.stringify(result.data)),
      [{ i: 0, t: '甲' }, { i: 1, t: '乙' }],
      'the string index is matched, not dropped'
    );
    assert.deepEqual(JSON.parse(JSON.stringify(result.missing)), [], 'nothing is missing');
  });
});
