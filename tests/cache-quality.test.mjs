/**
 * cache-quality.js — the stale-transcript detector.
 *
 * Old pipeline versions (local GPU before word timestamps, SenseVoice before
 * punctuation re-segmentation) cached giant unpunctuated blocks. The quality
 * gate must flag exactly those, and never a healthy source.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const quality = createRequire(import.meta.url)('../DeepTubeAssistant/content/cache-quality.js');

const CJK_LINE = '大家好欢迎来到频道今天这期节目和大家分享一篇报告'; // 24 chars
const unpunctuatedBlock = CJK_LINE.repeat(4); // 96 CJK chars, no punctuation

describe('cacheQuality.check', () => {
  it('passes healthy short cues (the current pipeline shape)', () => {
    const source = {
      segments: [
        { start: 0, end: 4, text: '短句，有标点。' },
        { start: 4, end: 8.5, text: '第二句也有标点！' },
        { start: 8.5, end: 12, text: 'third line in english' },
      ],
    };
    assert.equal(quality.check(source), null);
  });

  it('passes a YouTube-style track with no timing gaps issue', () => {
    const source = {
      segments: [
        { start: 0, end: 14, text: 'a slightly long but legitimate caption cue' },
        { start: 14, end: 27, text: 'another cue thirteen seconds long' },
      ],
    };
    assert.equal(quality.check(source), null);
  });

  it('flags a single giant segment (old local GPU shape)', () => {
    const source = { segments: [{ start: 0, end: 120, text: unpunctuatedBlock }] };
    const issue = quality.check(source);
    assert.equal(issue.rule, 'giant-segment');
  });

  it('flags the boundary just past 45s, and accepts exactly 45s', () => {
    assert.equal(
      quality.check({ segments: [{ start: 0, end: 45, text: 'edge ok' }] }), null);
    assert.equal(
      quality.check({ segments: [{ start: 0, end: 45.1, text: 'edge stale' }] }).rule,
      'giant-segment');
  });

  it('flags a giant average even when no single segment trips the cap', () => {
    const segments = [];
    for (let i = 0; i < 10; i++) {
      segments.push({ start: i * 30, end: i * 30 + 29, text: `cue ${i}` });
    }
    const issue = quality.check({ segments });
    assert.equal(issue.rule, 'giant-average');
  });

  it('skips the average rule when there are too few timed segments', () => {
    const source = {
      segments: [
        { start: 0, end: 30, text: 'one' },
        { start: 30, end: 60, text: 'two' },
        { start: 60, end: 90, text: 'three' },
      ],
    };
    assert.equal(quality.check(source), null);
  });

  it('flags a long unpunctuated CJK block even with normal timing', () => {
    const source = { segments: [{ start: 0, end: 8, text: unpunctuatedBlock }] };
    assert.equal(quality.check(source).rule, 'unpunctuated-cjk');
  });

  it('accepts a long CJK segment when it carries punctuation', () => {
    const punctuated = `大家好，欢迎来到频道。${CJK_LINE}，谢谢观看！`.repeat(2);
    const source = { segments: [{ start: 0, end: 8, text: punctuated }] };
    assert.equal(quality.check(source), null);
  });

  it('ignores the punctuation rule for non-CJK text (duration rules still apply)', () => {
    const english = 'word '.repeat(80).trim();
    assert.equal(
      quality.check({ segments: [{ start: 0, end: 8, text: english }] }), null);
    assert.equal(
      quality.check({ segments: [{ start: 0, end: 90, text: english }] }).rule,
      'giant-segment');
  });

  it('passes empty and malformed sources (never blocks a legit empty cache)', () => {
    assert.equal(quality.check(null), null);
    assert.equal(quality.check({}), null);
    assert.equal(quality.check({ segments: [] }), null);
    assert.equal(quality.check({ segments: 'nope' }), null);
    assert.equal(quality.check({ segments: [{ text: 'no timing at all' }] }), null);
  });

  it('reports a human-readable detail with the rule', () => {
    const issue = quality.check({
      segments: [{ start: 0, end: 300, text: unpunctuatedBlock }],
    });
    assert.ok(issue.detail.length > 0);
  });
});
