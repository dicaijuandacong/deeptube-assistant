/**
 * Task 6 review — the toolbar popup.
 *
 * The popup translates one snippet of text. A model that answers with a
 * blank used to leave an EMPTY box on the screen: the user could not tell
 * a failed translation from a translation that was simply empty. The popup
 * now says so and keeps the original text visible.
 *
 * Run: node --test tests/*.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * The popup under test. `DTA_POPUP_FILE` points the suite at another
 * copy — that is how a change can be dry-run against a scratch copy
 * before it is applied to the extension.
 */
const POPUP_PATH = process.env.DTA_POPUP_FILE ||
  join(ROOT, 'DeepTubeAssistant', 'popup', 'popup.js');
const POPUP_SOURCE = readFileSync(POPUP_PATH, 'utf8');

/**
 * The popup in a sandbox: a fake DOM whose elements record their text, a
 * fake chrome.storage and a fake service worker that answers TRANSLATE.
 *
 * `stored` is the stored config: the test can change it in place (an
 * options-page save happening while the popup is open).
 */
function createPopup(reply, stored = { cfg: { targetLang: '简体中文', enabled: true } }) {
  const elements = new Map();
  const listeners = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        textContent: '',
        value: '',
        checked: false,
        classList: { toggle() {} },
        addEventListener(type, fn) { listeners.set(`${id}:${type}`, fn); },
      });
    }
    return elements.get(id);
  };
  const sandbox = {
    console, Promise, Error, Object, Array, JSON, String, Boolean, Number, Math, Date,
    setTimeout, clearTimeout,
    document: {
      getElementById: (id) => element(id),
      querySelectorAll: () => [],
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({ cfg: { ...stored.cfg } }),
          set: async (values) => { Object.assign(stored.cfg, values.cfg); },
        },
      },
      runtime: { sendMessage: async () => reply, openOptionsPage: async () => {} },
      tabs: { query: async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=x' }],
        sendMessage: async () => {} },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(POPUP_SOURCE, sandbox, { filename: 'popup/popup.js' });
  return { element, listeners, text: () => element('textResult').textContent, stored };
}

/** Wait until the popup has finished booting and wired its handlers. */
async function waitForInit(popup) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (popup.listeners.has('translateText:click')) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timeout waiting for the popup to boot');
}

/** Type a snippet and press "翻译". */
async function translate(popup, text) {
  popup.element('textInput').value = text;
  await popup.listeners.get('translateText:click')();
  // The handler awaits the worker; let the assignment land.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return popup.text();
}

test('the popup shows the translation', async () => {
  const popup = createPopup({ ok: true, data: [{ i: 0, t: '你好' }] });
  await waitForInit(popup);
  const text = await translate(popup, 'hello');
  assert.equal(text, '你好');
});

test('a blank translation is not an empty box: the original stays visible', async () => {
  const popup = createPopup({ ok: true, data: [{ i: 0, t: '' }] });
  await waitForInit(popup);
  const text = await translate(popup, 'hello');
  assert.notEqual(text, '', 'the user must not face an empty box');
  assert.match(text, /未翻译/, 'the blank is called out');
  assert.match(text, /hello/, 'the original text is still visible');
});

test('a failed translation reports the error', async () => {
  const popup = createPopup({ ok: false, error: 'HTTP 401: invalid api key' });
  await waitForInit(popup);
  const text = await translate(popup, 'hello');
  assert.match(text, /失败/, 'the error is reported');
});

test('a popup left open across an options save does not revert a just-changed API key', async () => {
  // The popup read the config when it opened. The options page then saved
  // a NEW key. A switch in the still-open popup must not write the OLD key
  // back — the popup re-reads the stored config before it writes.
  const stored = {
    cfg: { targetLang: '简体中文', enabled: true, apiKey: 'old-key', model: 'm' },
  };
  const popup = createPopup({ ok: true, data: [{ i: 0, t: '你好' }] }, stored);
  await waitForInit(popup);
  stored.cfg.apiKey = 'new-key';          // the options page saved a new key
  popup.element('enabled').checked = false;  // the user flips the switch in the popup
  await popup.listeners.get('enabled:change')();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stored.cfg.apiKey, 'new-key', 'the popup must not revert the new key');
  assert.equal(stored.cfg.enabled, false, 'the popup change itself is saved');
});

test('a popup action re-reads the config before it writes', async () => {
  const stored = { cfg: { targetLang: '简体中文', enabled: true, apiKey: 'old-key' } };
  const popup = createPopup({ ok: true, data: [{ i: 0, t: '你好' }] }, stored);
  await waitForInit(popup);
  stored.cfg.apiKey = 'new-key';
  popup.element('textInput').value = 'hello';
  await popup.listeners.get('translateText:click')();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(stored.cfg.apiKey, 'new-key');
});
