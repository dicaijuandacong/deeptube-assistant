/**
 * Task 6 — the bounded network retry (DeepTubeAssistant/sw-lib.js) and the
 * missing-line repair (DeepTubeAssistant/content/translation-core.js).
 *
 * The retry has ONE expensive failure mode: retrying an auth failure. A 401
 * never gets better by asking again, and every wasted attempt costs the user
 * tokens and time, so the classification tests below pin it down hard.
 *
 * Run: node --test tests/*.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const retry = require('../DeepTubeAssistant/sw-lib.js');
const translation = require('../DeepTubeAssistant/content/translation-core.js');

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** A minimal Response stand-in: only what the retry helper reads. */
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

/** A sleep that records the requested delay instead of waiting. */
const fakeClock = () => {
  const delays = [];
  return { delays, sleep: async (ms) => { delays.push(ms); } };
};

/* ------------------------------------------------------------------ */
/* retry classification                                                 */
/* ------------------------------------------------------------------ */

test('retry classification: 429 and 5xx retry, 400/401/403 never do', () => {
  assert.equal(retry.isRetryable(429), true);
  assert.equal(retry.isRetryable(500), true);
  assert.equal(retry.isRetryable(503), true);
  assert.equal(retry.isRetryable(599), true);

  assert.equal(retry.isRetryable(400), false);
  assert.equal(retry.isRetryable(401), false);
  assert.equal(retry.isRetryable(403), false);
  assert.equal(retry.isRetryable(404), false);
  assert.equal(retry.isRetryable(422), false);

  assert.equal(retry.isRetryable(200), false);
  assert.equal(retry.isRetryable(204), false);
  assert.equal(retry.isRetryable(undefined), false);
});

test('a status of 0 is NOT retryable: there is no response to try again', () => {
  // A real fetch THROWS on a network failure — it never answers with a
  // status of 0. A status of 0 therefore means "something answered with
  // nothing", and asking again would only waste the user's quota.
  assert.equal(retry.isRetryable(0), false);
});

/* ------------------------------------------------------------------ */
/* the shipped policy                                                   */
/* ------------------------------------------------------------------ */

test('the shipped policy is 4 attempts, and 4 attempts consume 3 waits', () => {
  // The wait schedule has four entries but four attempts need only three
  // waits between them, so the 8s entry is the tail of the schedule and
  // is never reached with MAX_ATTEMPTS = 4. The shipped policy and this
  // comment have to agree.
  assert.equal(retry.MAX_ATTEMPTS, 4);
  assert.deepEqual(retry.DELAYS, [1000, 2000, 4000, 8000]);
  const waits = [];
  for (let attempt = 1; attempt < retry.MAX_ATTEMPTS; attempt += 1) waits.push(retry.delayFor(attempt));
  assert.deepEqual(waits, [1000, 2000, 4000], 'three waits for four attempts');
  assert.equal(waits.length, retry.MAX_ATTEMPTS - 1, 'one wait fewer than the attempts');
  assert.equal(retry.delayFor(retry.MAX_ATTEMPTS), 8000, 'the tail entry is the clamp');
});

/* ------------------------------------------------------------------ */
/* Retry-After                                                         */
/* ------------------------------------------------------------------ */

test('a numeric Retry-After wins over the schedule', () => {
  assert.equal(retry.delayFor(2, '7'), 7000);
  assert.equal(retry.delayFor(2, 7), 7000);
  assert.equal(retry.delayFor(1, '0'), 0);
  assert.equal(retry.delayFor(1, '2.5'), 2500);
});

test('a missing or unparsable Retry-After falls back to the schedule', () => {
  assert.equal(retry.delayFor(1), 1000);
  assert.equal(retry.delayFor(1, null), 1000);
  assert.equal(retry.delayFor(1, ''), 1000);
  assert.equal(retry.delayFor(1, 'later'), 1000);
  // An HTTP-date is not a number: the schedule is used instead.
  assert.equal(retry.delayFor(1, 'Wed, 21 Oct 2015 07:28:00 GMT'), 1000);
});

test('a huge Retry-After is capped so the worker cannot hang on it', () => {
  assert.equal(retry.delayFor(1, '3600'), retry.MAX_RETRY_AFTER_MS);
  assert.ok(retry.MAX_RETRY_AFTER_MS <= 30000, 'the wait stays inside the worker lifetime');
});

/* ------------------------------------------------------------------ */
/* the delay schedule                                                  */
/* ------------------------------------------------------------------ */

test('the delay sequence is bounded: 1s, 2s, 4s, 8s and never more', () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => retry.delayFor(n)), [1000, 2000, 4000, 8000]);
  assert.deepEqual(retry.DELAYS, [1000, 2000, 4000, 8000]);
  assert.equal(retry.delayFor(99), 8000, 'the tail is clamped, never unbounded');
  assert.equal(retry.delayFor(0), 1000, 'a nonsensical attempt index still yields a bounded delay');
  assert.equal(retry.delayFor(-3), 1000);
});

/* ------------------------------------------------------------------ */
/* the bounded retry helper                                            */
/* ------------------------------------------------------------------ */

test('the helper retries a 503 at most four times', async () => {
  let calls = 0;
  const clock = fakeClock();
  const res = await retry.withHttpRetry(async () => {
    calls += 1;
    return response(503, { body: 'busy' });
  }, { sleep: clock.sleep });

  assert.equal(calls, 4, 'four attempts at most');
  assert.equal(res.status, 503, 'the last response is handed back to the caller');
  assert.deepEqual(clock.delays, [1000, 2000, 4000], 'the waits follow the schedule');
});

test('a 401 is NOT retried: one request, no waiting', async () => {
  let calls = 0;
  const clock = fakeClock();
  const res = await retry.withHttpRetry(async () => {
    calls += 1;
    return response(401, { body: 'bad key' });
  }, { sleep: clock.sleep });

  assert.equal(calls, 1, 'an auth failure must cost exactly one request');
  assert.deepEqual(clock.delays, [], 'an auth failure must not wait');
  assert.equal(res.status, 401);
});

test('a 403 and a 400 are not retried either', async () => {
  for (const status of [400, 403]) {
    let calls = 0;
    const clock = fakeClock();
    const res = await retry.withHttpRetry(async () => {
      calls += 1;
      return response(status);
    }, { sleep: clock.sleep });
    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
    assert.deepEqual(clock.delays, []);
    assert.equal(res.status, status);
  }
});

test('a network error is retried and the last error is thrown', async () => {
  let calls = 0;
  const clock = fakeClock();
  await assert.rejects(
    () => retry.withHttpRetry(async () => {
      calls += 1;
      throw new Error('network down');
    }, { sleep: clock.sleep }),
    /network down/
  );
  assert.equal(calls, 4, 'the network failure is retried up to the bound');
  assert.deepEqual(clock.delays, [1000, 2000, 4000]);
});

test('the helper honours a numeric Retry-After header', async () => {
  let calls = 0;
  const clock = fakeClock();
  const res = await retry.withHttpRetry(async () => {
    calls += 1;
    return response(429, { headers: { 'Retry-After': '7' } });
  }, { sleep: clock.sleep });

  assert.equal(calls, 4);
  assert.deepEqual(clock.delays, [7000, 7000, 7000], 'the server decides the wait');
  assert.equal(res.status, 429);
});

test('a retry that succeeds returns the successful response', async () => {
  let calls = 0;
  const clock = fakeClock();
  const res = await retry.withHttpRetry(async () => {
    calls += 1;
    return calls < 3 ? response(503) : response(200, { body: 'ok' });
  }, { sleep: clock.sleep });

  assert.equal(res.ok, true);
  assert.equal(calls, 3);
  assert.deepEqual(clock.delays, [1000, 2000]);
});

/* ------------------------------------------------------------------ */
/* missing translation lines                                           */
/* ------------------------------------------------------------------ */

test('missing lines are identified by index', () => {
  assert.deepEqual(
    translation.missingItems([{ i: 0, text: 'a' }, { i: 1, text: 'b' }], [{ i: 0, t: '甲' }]),
    [{ i: 1, text: 'b' }]
  );
});

test('a blank translation counts as missing', () => {
  const input = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }, { i: 2, text: 'c' }];
  const missing = translation.missingItems(input, [
    { i: 0, t: '甲' },
    { i: 1, t: '   ' },
    { i: 2, t: null },
  ]);
  assert.deepEqual(missing.map((x) => x.i), [1, 2]);
});

test('a complete output has no missing lines', () => {
  const input = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }];
  assert.deepEqual(translation.missingItems(input, [{ i: 0, t: '甲' }, { i: 1, t: '乙' }]), []);
});

test('an output line that was never asked for is ignored', () => {
  const input = [{ i: 0, text: 'a' }];
  assert.deepEqual(translation.missingItems(input, [{ i: 0, t: '甲' }, { i: 7, t: 'extra' }]), []);
});

test('a missing output leaves every input line missing', () => {
  const input = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }];
  assert.deepEqual(translation.missingItems(input, null).map((x) => x.i), [0, 1]);
});

/* ------------------------------------------------------------------ */
/* merge by index                                                      */
/* ------------------------------------------------------------------ */

test('merge by index keeps the input order and falls back to the original text', () => {
  const input = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }, { i: 2, text: 'c' }];
  const merged = translation.mergeByIndex(input, [{ i: 1, t: '乙' }]);

  assert.deepEqual(merged.items, [
    { i: 0, t: 'a' },
    { i: 1, t: '乙' },
    { i: 2, t: 'c' },
  ]);
  assert.deepEqual(merged.missing.map((x) => x.i), [0, 2]);
  assert.equal(merged.missingCount, 2);
});

test('a complete merge reports nothing missing', () => {
  const input = [{ i: 0, text: 'a' }, { i: 1, text: 'b' }];
  const merged = translation.mergeByIndex(input, [{ i: 1, t: '乙' }, { i: 0, t: '甲' }]);
  assert.deepEqual(merged.items, [{ i: 0, t: '甲' }, { i: 1, t: '乙' }]);
  assert.deepEqual(merged.missing, []);
  assert.equal(merged.missingCount, 0);
});

test('the merge ignores an output line that is not an input line', () => {
  const input = [{ i: 0, text: 'a' }];
  const merged = translation.mergeByIndex(input, [{ i: 0, t: '甲' }, { i: 9, t: 'extra' }]);
  assert.equal(merged.items.length, 1);
  assert.deepEqual(merged.items, [{ i: 0, t: '甲' }]);
  assert.equal(merged.missingCount, 0);
});

test('the merge never invents a translation for a blank one', () => {
  const input = [{ i: 0, text: 'a' }];
  const merged = translation.mergeByIndex(input, [{ i: 0, t: '' }]);
  assert.deepEqual(merged.items, [{ i: 0, t: 'a' }]);
  assert.equal(merged.missingCount, 1);
});

/* ------------------------------------------------------------------ */
/* the index rule                                                      */
/* ------------------------------------------------------------------ */

test('the index rule is tolerant: "2" means 2, and a non-index is no index', () => {
  // The service worker and the content side must agree on what an index
  // is — the worker uses this very function to match the model's answer.
  assert.equal(translation.toIndex(2), 2);
  assert.equal(translation.toIndex('2'), 2);
  assert.equal(translation.toIndex(' 2 '), 2);
  assert.equal(translation.toIndex(-2), -2);
  assert.equal(translation.toIndex('2.5'), null);
  assert.equal(translation.toIndex('two'), null);
  assert.equal(translation.toIndex(undefined), null);
  assert.equal(translation.toIndex(null), null);
  assert.equal(translation.toIndex(2.5), null);
});
