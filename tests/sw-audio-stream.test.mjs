/**
 * sw.js — the webRequest audio stream capture and GET_AUDIO_STREAM handler.
 *
 * YouTube's media engine fetches segments inside a dedicated worker, which
 * the page world cannot see. The service worker's webRequest capture is the
 * authoritative lane: it sees every request of the profile, workers included.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const SW_SOURCE = readFileSync(
  join(import.meta.dirname, '..', 'DeepTubeAssistant', 'sw.js'), 'utf8');

/** sw.js loaded with the chrome surface stubbed; returns its hooks. */
function loadSw() {
  const listeners = {};
  const sessionStore = new Map();
  const sandbox = {
    console,
    URL,
    Promise, JSON, Set, Map, Object, Array, Number, String, Boolean, Math, Date,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 20)),
    clearTimeout,
    importScripts: () => {},
    chrome: {
      runtime: {
        onMessage: {
          addListener: (fn) => { listeners.message = fn; },
        },
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
        },
        // The capture persists here so it survives service-worker sleep.
        session: {
          get: async (key) => (sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {}),
          set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
          remove: async (key) => sessionStore.delete(key),
        },
      },
      webRequest: {
        onBeforeRequest: {
          addListener: (fn) => { listeners.webRequest = fn; },
        },
      },
      webNavigation: {
        onCommitted: { addListener: (fn) => { listeners.navCommitted = fn; } },
      },
      tabs: {
        onRemoved: { addListener: () => {} },
        onActivated: { addListener: (fn) => { listeners.tabActivated = fn; } },
        get: async (tabId) => ({ id: tabId, url: 'https://www.youtube.com/watch?v=vid0000000A' }),
      },
    },
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {}; // the upgrade hooks register at startup
  sandbox.skipWaiting = async () => {};
  sandbox.clients = { claim: async () => {} };
  vm.createContext(sandbox);
  vm.runInContext(SW_SOURCE, sandbox, { filename: 'sw.js' });

  const ask = (msg, sender = { tab: { id: 42 } }) =>
    new Promise((resolve) => listeners.message(msg, sender, resolve));

  return { listeners, ask, sessionStore };
}

/** Feed a media request through the capture. */
function feed(listeners, tabId, url) {
  listeners.webRequest({ url, tabId, type: 'media' });
}

describe('sw audio stream capture', () => {
  it('captures a googlevideo URL per tab and strips range params', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, 42, 'https://rr3---sn-x.googlevideo.com/videoplayback?itag=250&range=100-200&rn=5&rbuf=1&pot=abc');
    const answer = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [{ itag: 250, bitrate: 71000 }] } });
    assert.equal(answer.ok, true);
    assert.equal(answer.itag, 250);
    const u = new URL(answer.url);
    assert.equal(u.searchParams.get('range'), null);
    assert.equal(u.searchParams.get('rn'), null);
    assert.equal(u.searchParams.get('rbuf'), null);
    assert.equal(u.searchParams.get('pot'), 'abc');
  });

  it('picks the smallest-bitrate matching candidate', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=140&range=0-1');
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=250&range=0-1');
    const answer = await ask({
      type: 'GET_AUDIO_STREAM',
      payload: { audioItags: [{ itag: 250, bitrate: 71000 }, { itag: 140, bitrate: 129000 }] },
    });
    assert.equal(answer.itag, 250);
  });

  it('reports no_audio_match with the seen itags when nothing matches', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=137&range=0-1');
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=999&range=0-1');
    const answer = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [{ itag: 250, bitrate: 71000 }] } });
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, 'no_audio_match');
    // vm-boundary arrays fail deepStrictEqual on prototype; normalize.
    assert.deepEqual(
      JSON.parse(JSON.stringify(answer.seenItags)).sort(), [137, 999]);
  });

  it('keeps captures separated per tab', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=250');
    const other = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [250] } }, { tab: { id: 43 } });
    assert.equal(other.ok, false);
    assert.equal(other.reason, 'no_capture');
  });

  it('ignores non-googlevideo and itag-less requests', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, 42, 'https://www.youtube.com/watch?v=x');
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?foo=bar');
    const answer = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [250] } });
    assert.equal(answer.ok, false);
  });

  it('persists captures to chrome.storage.session (survives SW sleep)', async () => {
    const { listeners, sessionStore } = loadSw();
    feed(listeners, 42, 'https://x.googlevideo.com/videoplayback?itag=250&range=0-99');
    await new Promise((r) => setTimeout(r, 80)); // the persist write is debounced
    const stored = sessionStore.get('dta-media:42');
    assert.ok(stored, 'the capture was persisted for the tab');
    assert.equal(stored[250].includes('range='), false, 'range params stripped before persisting');
  });

  it('resurrects the capture from the session store when memory is empty', async () => {
    const { ask, sessionStore } = loadSw();
    // A "previous SW generation" captured it; this SW's memory is cold.
    sessionStore.set('dta-media:42', { 250: 'https://x.googlevideo.com/videoplayback?itag=250&pot=zz' });
    const answer = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [{ itag: 250, bitrate: 71000 }] } });
    assert.equal(answer.ok, true, 'the answer came from the session store, not memory');
    assert.equal(answer.itag, 250);
  });

  it('attributes WORKER-issued requests (tabId -1) to the active YouTube tab', async () => {
    // The exact field scenario: YouTube's media worker fetches segments with
    // tabId -1 — an early version dropped them all and the lane went blind.
    const { listeners, ask } = loadSw();
    // The user is on a YouTube watch tab:
    listeners.tabActivated({ tabId: 42, windowId: 1 });
    await new Promise((r) => setTimeout(r, 30));
    // The media worker issues a request with tabId -1:
    feed(listeners, -1, 'https://x.googlevideo.com/videoplayback?itag=250&range=0-99');
    const answer = await ask(
      { type: 'GET_AUDIO_STREAM', payload: { audioItags: [{ itag: 250, bitrate: 71000 }] } },
      { tab: { id: 42 } });
    assert.equal(answer.ok, true, 'a worker request was attributed to the YouTube tab');
    assert.equal(answer.itag, 250);
  });

  it('drops worker requests when no YouTube tab was ever active', async () => {
    const { listeners, ask } = loadSw();
    feed(listeners, -1, 'https://x.googlevideo.com/videoplayback?itag=250&range=0-99');
    const answer = await ask({ type: 'GET_AUDIO_STREAM', payload: { audioItags: [250] } });
    assert.equal(answer.ok, false, 'no tab to attribute to, nothing captured');
  });
});
