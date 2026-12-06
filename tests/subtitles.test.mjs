import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = readFileSync(join(ROOT, 'DeepTubeAssistant', 'content', 'subtitles.js'), 'utf8');

function makeElement() {
  return {
    style: {}, children: [], textContent: '', removed: false,
    append(...nodes) { this.children.push(...nodes); },
    remove() { this.removed = true; },
  };
}

test('the side panel mounts larger, readable subtitle typography', () => {
  function node() {
    return {
      style: {}, children: [], textContent: '', innerHTML: '',
      append(...nodes) { this.children.push(...nodes); },
      addEventListener() {},
      querySelector() { return node(); },
    };
  }
  const shadow = node();
  const panelNode = node();
  shadow.querySelector = (selector) => selector === '.panel' ? panelNode : node();
  const host = node();
  host.attachShadow = () => shadow;
  const sandbox = {
    console,
    document: { contains: () => false, body: { append() {} } },
  };
  sandbox.window = sandbox;
  sandbox.DTA = {
    el: (_tag, attrs = {}, children = []) => {
      const element = attrs.id === 'deeptube-host' ? host : node();
      element.textContent = children.join('');
      return element;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(
    readFileSync(join(ROOT, 'DeepTubeAssistant', 'content', 'panel.js'), 'utf8'),
    sandbox,
    { filename: 'panel.js' },
  );

  sandbox.DTA.panel.mount();
  const css = shadow.children[0].textContent;
  const rule = (name) => css.match(new RegExp(`\\.${name}\\s*\\{([^}]+)\\}`))?.[1] || '';
  const size = (name) => parseFloat(rule(name).match(/font-size:\s*([\d.]+)px/)?.[1]);

  assert.ok(size('orig') >= 16, `original text should be at least 16px, got ${rule('orig')}`);
  assert.ok(size('trans') >= 16.5, `translated text should be at least 16.5px, got ${rule('trans')}`);
  assert.ok(size('ts') >= 12.5, `timestamps should remain readable, got ${rule('ts')}`);
  assert.ok(parseFloat(rule('orig').match(/line-height:\s*([\d.]+)/)?.[1]) >= 1.5,
    'larger text keeps comfortable line spacing');
});

test('the video overlay renders larger, bold, high-contrast bilingual subtitles', () => {
  const player = makeElement();
  const video = {
    currentTime: 1,
    addEventListener() {}, removeEventListener() {},
  };
  const sandbox = {
    console,
    document: {
      getElementById: (id) => id === 'movie_player' ? player : null,
      contains: (node) => !node.removed,
    },
  };
  sandbox.window = sandbox;
  sandbox.DTA = { el: () => makeElement() };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: 'subtitles.js' });

  sandbox.DTA.subs.attach(
    video,
    [{ start: 0, end: 2, text: '原文' }],
    ['译文'],
  );

  const overlay = player.children[0];
  const original = overlay.children[0];
  const translated = overlay.children[1];
  assert.equal(overlay.style.display, 'block');
  assert.equal(original.textContent, '原文');
  assert.equal(translated.textContent, '译文');
  assert.ok(parseInt(original.style.fontSize, 10) >= 28,
    `original font should be prominently larger, got ${original.style.fontSize}`);
  assert.ok(parseInt(translated.style.fontSize, 10) >= 20,
    `translated font should be prominently larger, got ${translated.style.fontSize}`);
  assert.ok(Number(original.style.fontWeight) >= 700);
  assert.ok(Number(translated.style.fontWeight) >= 600);
  assert.match(overlay.style.backgroundColor || '', /^rgba\(/,
    'a translucent backing keeps text readable over bright video frames');
  assert.ok((overlay.style.textShadow || '').length >= 40,
    'a real outline/shadow protects the text over detailed frames');
});
