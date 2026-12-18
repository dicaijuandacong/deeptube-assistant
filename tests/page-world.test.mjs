/**
 * page-world.js — the audioStream RPC and googlevideo capture.
 *
 * The browser lane's durability hinges on this: the captured URL is the one
 * the page itself streams, the segment range params are stripped, and the
 * smallest audio itag wins. A vm harness drives the REAL page-world.js.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const PAGE_WORLD = readFileSync(
  join(import.meta.dirname, '..', 'DeepTubeAssistant', 'page-world.js'), 'utf8');

/** A page-world instance with enough of a page around it to be drivable. */
function makeWorld({ playerResponse = null } = {}) {
  const posted = [];
  const listeners = [];
  const sandbox = {
    console,
    URL,
    // A real (but capped) timer: page-world's sleep() promises must settle,
    // or every RPC hangs. The cap keeps the retry loops snappy in tests.
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms || 0, 50)),
    location: {
      origin: 'https://www.youtube.com',
      search: '?v=vid0000000A',
      href: 'https://www.youtube.com/watch?v=vid0000000A',
    },
    document: {
      querySelector: () => ({
        getPlayerResponse: () => playerResponse,
        toggleSubtitles: () => {},
        getOption: () => null,
      }),
      getElementById: () => null,
      addEventListener: () => {},
    },
    XMLHttpRequest: class {
      open() {}
      send() {}
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = (type, fn) => {
    if (type === 'message') listeners.push(fn);
  };
  sandbox.postMessage = (msg) => {
    posted.push(msg);
    // The event must be built INSIDE the vm: page-world compares
    // ev.source === window, and a host-built object is never reference-
    // identical to the contextified global.
    const ev = makeEvent(msg);
    for (const fn of [...listeners]) fn(ev);
  };
  sandbox.fetch = () => Promise.resolve({ ok: true });
  vm.createContext(sandbox);
  const makeEvent = vm.runInContext(
    '(data) => ({ data, source: window, origin: location.origin })', sandbox);
  vm.runInContext(PAGE_WORLD, sandbox, { filename: 'page-world.js' });

  const rpc = (type, payload = {}) =>
    new Promise((resolve, reject) => {
      const id = `t${posted.length}`;
      const onMsg = (ev) => {
        const m = ev.data;
        if (!m || m.ns !== 'dta:page' || m.dir !== 'res' || m.id !== id) return;
        const i = listeners.indexOf(onMsg);
        if (i >= 0) listeners.splice(i, 1);
        m.ok ? resolve(m.data) : reject(new Error(m.error));
      };
      listeners.push(onMsg);
      sandbox.postMessage({ ns: 'dta:page', dir: 'req', id, type, payload });
    });

  /** Simulate the page's media engine fetching an audio segment: the
   *  patched window.fetch (installed by page-world) runs noteMedia. */
  const simulateMediaFetch = (url) => sandbox.fetch(url, {});

  return { sandbox, posted, rpc, simulateMediaFetch };
}

describe('page-world audioStream', () => {
  it('captures the audio segment URL the page fetches and strips range params', async () => {
    const w = makeWorld({ playerResponse: { videoDetails: { videoId: 'vid0000000A', lengthSeconds: '1518' } } });
    w.simulateMediaFetch(
      'https://rr4---sn-xyz.googlevideo.com/videoplayback?itag=250&range=0-5000&rn=7&rbuf=0&mn=sn-xyz&pot=abc');
    const answer = await w.rpc('audioStream');
    assert.equal(answer.ok, true);
    assert.equal(answer.itag, 250);
    assert.equal(answer.durationSec, 1518);
    const u = new URL(answer.url);
    assert.equal(u.searchParams.get('itag'), '250');
    assert.equal(u.searchParams.get('range'), null, 'the segment range was stripped');
    assert.equal(u.searchParams.get('rn'), null);
    assert.equal(u.searchParams.get('rbuf'), null);
    assert.equal(u.searchParams.get('pot'), 'abc', 'the po token survived');
    assert.equal(u.searchParams.get('mn'), 'sn-xyz', 'other params survived');
  });

  it('prefers the SMALLEST bitrate audio itag among captures', async () => {
    const w = makeWorld({ playerResponse: { videoDetails: { videoId: 'vid0000000A', lengthSeconds: '60' } } });
    w.simulateMediaFetch('https://x.googlevideo.com/videoplayback?itag=140&range=0-100');
    w.simulateMediaFetch('https://x.googlevideo.com/videoplayback?itag=599&range=0-100');
    const answer = await w.rpc('audioStream');
    assert.equal(answer.itag, 599, 'the ~30kbps opus beats the 128kbps aac');
  });

  it('ignores video and unknown itags entirely', async () => {
    const w = makeWorld({ playerResponse: { videoDetails: { videoId: 'vid0000000A', lengthSeconds: '60' } } });
    w.simulateMediaFetch('https://x.googlevideo.com/videoplayback?itag=137&range=0-100');
    w.simulateMediaFetch('https://x.googlevideo.com/videoplayback?itag=999&range=0-100');
    w.simulateMediaFetch('https://evil.example.com/videoplayback?itag=250&range=0-100');
    const answer = await w.rpc('audioStream');
    assert.equal(answer.ok, false, 'nothing capturable was accepted');
  });

  it('falls back to a plain-URL audio format from the player response', async () => {
    const w = makeWorld({
      playerResponse: {
        videoDetails: { videoId: 'vid0000000A', lengthSeconds: '90' },
        streamingData: {
          adaptiveFormats: [
            { itag: 140, mimeType: 'audio/mp4', bitrate: 130000, signatureCipher: 'sp=s#' },
            { itag: 250, mimeType: 'audio/webm', bitrate: 71000, url: 'https://x.googlevideo.com/videoplayback?itag=250&pot=zz' },
          ],
        },
      },
    });
    const answer = await w.rpc('audioStream');
    assert.equal(answer.ok, true);
    assert.equal(answer.itag, 250);
    assert.match(answer.url, /itag=250/);
  });

  it('reports no_media_yet when the page has nothing usable', async () => {
    const w = makeWorld({
      playerResponse: {
        videoDetails: { videoId: 'vid0000000A' },
        streamingData: { adaptiveFormats: [
          { itag: 140, mimeType: 'audio/mp4', signatureCipher: 'sp=s#' },
        ] },
      },
    });
    const answer = await w.rpc('audioStream');
    assert.equal(answer.ok, false);
    assert.equal(answer.reason, 'no_media_yet');
  });
});
