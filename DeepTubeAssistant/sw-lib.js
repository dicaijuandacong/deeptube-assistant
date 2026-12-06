/**
 * DeepTube Assistant — the bounded network retry for the service worker.
 *
 * Plain no-build UMD: the service worker pulls it in with
 * `importScripts('sw-lib.js')`, Node loads it with `require()` for the unit
 * tests. The same file serves both, so the tested policy IS the shipped
 * policy.
 *
 * The policy in one place:
 *   - at most 4 attempts per request (1 + up to 3 retries);
 *   - the waits between them follow [1s, 2s, 4s, 8s] — but four attempts
 *     need only THREE waits, so the waits a single request actually
 *     spends are 1s, 2s and 4s. The 8s entry is the tail of the schedule
 *     and is reached only when MAX_ATTEMPTS is raised above 4 (the wait
 *     is always clamped to the last entry, so it never grows unbounded);
 *   - a numeric Retry-After header wins over that schedule;
 *   - a network error, a 429 and any 5xx are retried;
 *   - a 400, a 401 and a 403 are NEVER retried — an auth failure does not
 *     get better by asking again, and every wasted attempt costs the user.
 *
 * No API key ever reaches this file: it only sees responses.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DeepTubeRetry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Attempts per request, the first one included. */
  const MAX_ATTEMPTS = 4;
  /**
   * The wait before the next attempt, in milliseconds.
   *
   * Four attempts need three waits between them, so the waits a request
   * actually spends are the first three entries (1s, 2s, 4s). The last
   * entry (8s) is the tail of the schedule: it is reached only when
   * MAX_ATTEMPTS is raised, and it is the value the wait is clamped to so
   * that the delay never grows without bound.
   */
  const DELAYS = [1000, 2000, 4000, 8000];
  /**
   * The ceiling for a server asked for a Retry-After. A worker that waits
   * for an hour is a worker that never answers, so the wait is bounded.
   */
  const MAX_RETRY_AFTER_MS = 30000;

  /**
   * A status worth trying again.
   *
   * Only two families qualify: the rate limit (429) and the server side
   * (5xx). Every client error — 400, 401, 403 and the rest — is final.
   *
   * A status of 0 is NOT retryable. A real fetch THROWS when the network
   * fails; it never answers with a status of 0. A 0 therefore means "a
   * response arrived without a status", and asking again would only burn
   * the user's quota for nothing.
   */
  function isRetryable(status) {
    const code = Number(status);
    if (!Number.isFinite(code)) return false;
    if (code === 429) return true;
    return code >= 500 && code <= 599;
  }

  /**
   * The Retry-After value in milliseconds, or null when it is not a number.
   * Only the numeric form is honoured; an HTTP-date is ignored and the
   * schedule is used instead.
   */
  function parseRetryAfter(value) {
    if (value === null || value === undefined || value === '') return null;
    let seconds = NaN;
    if (typeof value === 'number') {
      seconds = value;
    } else if (typeof value === 'string' && value.trim() !== '') {
      seconds = Number(value.trim());
    }
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.round(seconds * 1000);
  }

  /**
   * The wait before the next attempt.
   *
   * `attempt` is the 1-based number of the attempt that just failed, so
   * attempt 1 waits 1s, attempt 2 waits 2s and so on. The tail is clamped:
   * the wait never grows past the last entry of the schedule.
   * A numeric `retryAfter` replaces the schedule and is capped at
   * MAX_RETRY_AFTER_MS.
   */
  function delayFor(attempt, retryAfter) {
    const number = Number(attempt);
    const index = Number.isFinite(number)
      ? Math.min(DELAYS.length - 1, Math.max(0, Math.floor(number) - 1))
      : 0;
    const base = DELAYS[index];
    const requested = parseRetryAfter(retryAfter);
    if (requested === null) return base;
    return Math.min(requested, MAX_RETRY_AFTER_MS);
  }

  /** The wait the helper uses; injectable so the tests never really wait. */
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** The Retry-After header of a response, whatever shape it has. */
  function readHeader(response, name) {
    try {
      const headers = response && response.headers;
      if (!headers) return null;
      if (typeof headers.get === 'function') return headers.get(name);
      if (typeof headers === 'object') {
        const key = Object.keys(headers).find(
          (k) => k.toLowerCase() === String(name).toLowerCase()
        );
        return key ? String(headers[key]) : null;
      }
    } catch (e) {
      // A broken header bag must never break the retry.
    }
    return null;
  }

  /** Release the body of a response that is thrown away. */
  async function discard(response) {
    try {
      if (response && response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel();
      }
    } catch (e) {
      // The body is already gone — nothing left to release.
    }
  }

  /**
   * Run an HTTP task until it answers with something worth keeping.
   *
   * `task` returns a Response-like object. The helper returns:
   *   - the response, when it is a success;
   *   - the response, when its status is final (400/401/403 and friends) —
   *     the caller formats the error, the helper does not hide it;
   *   - the response, when the retries are used up — the caller sees the
   *     real status of the last attempt;
   *   - a throw, when every attempt failed with a network error.
   *
   * The body of a response is never read here: the caller still has to be
   * able to call `res.text()` on the response it receives.
   */
  async function withHttpRetry(task, options = {}) {
    const attempts = Math.max(1, Number(options.attempts) || MAX_ATTEMPTS);
    const wait = options.sleep || sleep;
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let response = null;
      try {
        response = await task(attempt);
      } catch (error) {
        lastError = error;
        if (attempt >= attempts) throw error;
        const requested = options.retryAfter ? options.retryAfter(error) : undefined;
        await wait(delayFor(attempt, requested));
        continue;
      }
      if (!response || response.ok) return response;
      if (!isRetryable(response.status) || attempt >= attempts) return response;
      // Read the header BEFORE the body is released: once the body is
      // cancelled the response is disturbed, and a disturbed response must
      // never be the reason a Retry-After goes missing.
      const retryAfter = readHeader(response, 'Retry-After');
      await discard(response);
      await wait(delayFor(attempt, retryAfter));
    }
    throw lastError || new Error('RETRY_EXHAUSTED');
  }

  // The public surface is exactly what the extension and its tests use.
  // `sleep`, `parseRetryAfter`, `readHeader` and `discard` are internals.
  return {
    MAX_ATTEMPTS,
    DELAYS,
    MAX_RETRY_AFTER_MS,
    delayFor,
    isRetryable,
    withHttpRetry,
  };
});
