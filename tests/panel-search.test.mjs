/**
 * panel-search.js — the pure matching rules behind the panel search box.
 *
 * YouTube-transcript semantics: case-insensitive, matches the original line
 * OR its translation, highlights every occurrence, and Enter seeks the
 * video to a match's timestamp.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const ps = createRequire(import.meta.url)('../DeepTubeAssistant/content/panel-search.js');

describe('panelSearch.matching', () => {
  it('matches case-insensitively in the original text', () => {
    assert.equal(ps.matchesLine('明年GDP增速下调', '', 'gdp'), true);
    assert.equal(ps.matchesLine('明年GDP增速下调', '', 'GDP'), true);
    assert.equal(ps.matchesLine('完全无关的句子', '', 'gdp'), false);
  });

  it('matches through the translation as well', () => {
    assert.equal(ps.matchesLine('hello world', '你好世界', '世界'), true);
    assert.equal(ps.matchesLine('hello world', '你好世界', 'wOrLd'), true);
  });

  it('an empty needle matches everything (the unfiltered list)', () => {
    assert.equal(ps.matchesLine('', '', ''), true);
    assert.equal(ps.matchesLine('任意', '', ''), true);
  });
});

describe('panelSearch.highlightSegments', () => {
  it('splits around every occurrence, keeping the original casing', () => {
    const runs = ps.highlightSegments('the GDP of China, gdp again', 'gdp');
    assert.deepEqual(runs.map((r) => (r.hit ? `[${r.text}]` : r.text)).join(''),
      'the [GDP] of China, [gdp] again');
    assert.deepEqual(runs.filter((r) => r.hit).map((r) => r.text), ['GDP', 'gdp']);
  });

  it('returns the whole text as one plain run without a needle', () => {
    assert.deepEqual(ps.highlightSegments('普通句子', ''), [{ hit: false, text: '普通句子' }]);
  });

  it('handles adjacent occurrences without infinite loops', () => {
    const runs = ps.highlightSegments('aaa', 'aa');
    assert.deepEqual(runs, [
      { hit: true, text: 'aa' },
      { hit: false, text: 'a' },
    ]);
  });

  it('empty text yields a single empty run', () => {
    assert.deepEqual(ps.highlightSegments('', 'x'), [{ hit: false, text: '' }]);
  });
});

describe('panelSearch.seekTime', () => {
  it('uses the line start as the jump target', () => {
    assert.equal(ps.seekTime({ start: 317.4 }), 317.4);
    assert.equal(ps.seekTime({}), 0);
    assert.equal(ps.seekTime(null), 0);
  });
});
