/**
 * DeepTube Assistant — the ASR job controller (content script).
 *
 * One job, one lifecycle:
 *
 *     submit ──▶ poll ──▶ done
 *                   ├──▶ error       (the service failed)
 *                   ├──▶ cancelled   (the service cancelled the job)
 *                   ├──▶ missing     (the service does not know the job)
 *                   └──▶ stopped     (the page moved on / the extension off)
 *
 * The controller owns the *remote* half of that lifecycle; the caller owns
 * the durable half — the `activeJob` marker of the versioned cache (Task 1)
 * — and injects it through `persist`. The controller never writes the cache
 * itself, so the Web Lock, the ownership check and the generation guards of
 * the cache stay in one place (main.js).
 *
 * `persist` is injected PER OPERATION: every call of `start()`/`resume()`
 * carries the context of its own operation, so a late write of a stale
 * operation can never land in the cache record of another video.
 *
 * Everything that touches the network goes through the service worker
 * (`DTA.bg`), so the API key never reaches this file and never shows up in
 * a log line here: only job ids do.
 *
 * Plain no-build UMD: in the browser the controller attaches to the global
 * `DTA` namespace, under Node the factory is exported for the unit tests.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.DTA = root.DTA || {};
  root.DTA.asr = api.create();
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const DEFAULT_POLL_MS = 2500;
  const MIN_POLL_MS = 50;
  const noop = () => {};

  /** A 12 character hex job id (the shape the local service accepts). */
  function newJobId(root) {
    const bytes = new Uint8Array(6);
    const webcrypto = (root && root.crypto) ||
      (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
    if (webcrypto && webcrypto.getRandomValues) webcrypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  /**
   * Create a controller. Every instance owns its own job state, so the unit
   * tests can run several independent lifecycles.
   */
  function create() {
    let deps = {
      /** The transport: `DTA.bg` by default (the service worker). */
      bg: null,
      /** The sleep between two polls (the tests replace it). */
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      /** The poll interval in ms (a number or a function). */
      pollIntervalMs: DEFAULT_POLL_MS,
      /** False as soon as the extension is disabled. */
      isLive: () => true,
      /** The durable side of the job (overridden per operation). */
      persist: {
        save: async () => ({ written: false, acquired: false }),
        clear: async () => ({ written: false }),
      },
      /** Called with every status answer of the service. */
      onProgress: noop,
      /** Called when the service does not know the job any more. */
      onMissing: noop,
    };

    /** The job this page owns: `{id, jobId}`. */
    let owner = null;
    /** True while the job can still make progress at the service. */
    let inFlight = false;
    /** The `persist` of the running operation (its own cache context). */
    let activePersist = deps.persist;
    /** The id of a job whose submission is still in flight. */
    let pendingStart = null;
    /** Set by stop()/cancel(): no further poll may be scheduled. */
    let stopped = false;

    const transport = () => deps.bg || (root.DTA && root.DTA.bg) || null;

    const pollInterval = () => {
      const raw = typeof deps.pollIntervalMs === 'function'
        ? deps.pollIntervalMs() : deps.pollIntervalMs;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) return DEFAULT_POLL_MS;
      return Math.max(MIN_POLL_MS, Math.round(value));
    };

    /** Send one message to the service worker; never throws. */
    async function send(message) {
      const bg = transport();
      if (!bg) return { ok: false, error: "NO_TRANSPORT" };
      try {
        return (await bg(message)) || { ok: false, error: "EMPTY_RESPONSE" };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    /** The job is still worth polling? */
    function alive(guard) {
      if (stopped) return false;
      if (deps.isLive && !deps.isLive()) return false;
      if (guard && !guard()) return false;
      return true;
    }

    /** Forget the persisted job (the caller owns the cache write). */
    async function dropMarker(jobId, persist) {
      if (!owner || owner.jobId !== jobId) return;
      try {
        await (persist || activePersist).clear({ kind: "asr", jobId }, owner);
      } catch (e) {
        // A failing cache write must not break the lifecycle.
      }
    }

    /** Poll one job until it settles. */
    async function poll(jobId, guard, persist) {
      for (;;) {
        if (!alive(guard)) return { outcome: "stopped", jobId };
        await deps.sleep(pollInterval());
        if (!alive(guard)) return { outcome: "stopped", jobId };
        const status = await send({ type: "ASR_STATUS", payload: { jobId } });
        if (!alive(guard)) return { outcome: "stopped", jobId };
        if (!status.ok) {
          const error = String(status.error || "ASR_STATUS_FAILED");
          if (error === "ASR_HTTP_404" || error === "ASR_HTTP_410") {
            // The service does not know this job any more: it cannot be
            // resumed. The stale marker is dropped and the caller is asked
            // to offer a fresh submission instead of polling forever.
            inFlight = false;
            await dropMarker(jobId, persist);
            deps.onMissing({ jobId }, error);
            return { outcome: "missing", jobId, error };
          }
          throw new Error(error);
        }
        deps.onProgress(status);
        if (status.status === "done") {
          inFlight = false;   // the job is settled: it must not be cancelled
          return { outcome: "done", jobId, poll: status };
        }
        if (status.status === "cancelled") {
          inFlight = false;
          await dropMarker(jobId, persist);
          return { outcome: "cancelled", jobId, poll: status };
        }
        if (status.status === "error") {
          inFlight = false;
          const error = new Error(status.error || "ASR_FAILED");
          error.asrJobFailed = true;  // the job is dead: it must not be resumed
          throw error;
        }
      }
    }

    /**
     * Submit a new job. The pending marker is written BEFORE the job is
     * submitted, so a second tab sees "a job is starting" instead of
     * submitting the same URL a second time.
     */
    async function start(options = {}) {
      const url = String(options.url || "");
      const videoId = String(options.videoId || "");
      const guard = options.guard || null;
      const persist = options.persist || deps.persist;
      if (!url) throw new Error("ASR_URL_MISSING");
      stopped = false;
      owner = null;
      inFlight = false;
      activePersist = persist;

      const candidate = { id: options.ownerId || null, jobId: null };
      // The job id is generated HERE and written into the marker BEFORE the
      // submission: a reload in that window resumes the very same job
      // instead of leaving a jobId-less marker that wedges the video.
      const jobId = String(options.jobId || newJobId(root));
      owner = { id: candidate.id, jobId };
      const marked = await persist.save(
        { kind: "asr", jobId, status: "queued", submitted: false, updatedAt: Date.now() },
        owner);
      if (!marked || !marked.acquired) {
        // Another tab owns the marker. A job that was already submitted is
        // adopted (the same job, no second one); a marker of a submission
        // that is still in flight belongs to the other tab.
        const other = marked && marked.record ? marked.record.activeJob : null;
        if (!other || !other.jobId || other.submitted !== true) {
          owner = null;   // this page owns nothing
          return { outcome: "blocked", owner: null, ownsWork: false };
        }
        owner = { id: other.ownerId || candidate.id, jobId: other.jobId };
        inFlight = true;
        const result = await poll(other.jobId, guard, persist);
        return { ...result, owner, ownsWork: true };
      }
      if (guard && !guard()) {
        // The page moved on while the marker was written: the stale start
        // must not happen, and the marker of a job that was never submitted
        // must not survive either.
        await dropMarker(jobId, persist);
        return { outcome: "stale", owner, ownsWork: true };
      }

      // The submission is remembered: a cancel that arrives before the id
      // is known still cancels the job that is being created.
      const submission = send({
        type: "ASR_START",
        payload: {
          url, videoId, jobId,
          // Browser lane (optional): a deciphered googlevideo URL the page
          // world captured; the service downloads from the CDN directly.
          audioUrl: String(options.audioUrl || ""),
          audioDuration: Number(options.audioDuration) || 0,
          audioItag: Number(options.audioItag) || 0,
          title: String(options.title || ""),
          // Lane telemetry: why the capture failed, for the service log.
          debugCapture: String(options.debugCapture || ""),
        },
      });
      pendingStart = submission.then((answer) =>
        (answer && answer.ok ? String(answer.jobId || "") : ""));
      const answer = await submission;
      const submitted = await pendingStart;
      pendingStart = null;
      if (!answer || !answer.ok) {
        const error = new Error((answer && answer.error) || "ASR_START_FAILED");
        error.asrJobFailed = true;  // no job was created: nothing to resume
        throw error;
      }
      if (!submitted) {
        const error = new Error("ASR_JOB_ID_MISSING");
        error.asrJobFailed = true;
        throw error;
      }
      owner = { id: candidate.id, jobId: submitted };
      inFlight = true;
      // The real id is persisted before the first poll: a reload in between
      // must still be able to resume the job.
      const written = await persist.save(
        {
          kind: "asr", jobId: submitted, status: "queued", submitted: true,
          startedAt: Date.now(), updatedAt: Date.now(),
        },
        owner);
      if (!written || !written.written) {
        // The marker could not be written: the job id is kept so the caller
        // can reconcile it onto its own key (the job itself is running).
        return { outcome: "unmarked", owner, ownsWork: true };
      }
      const result = await poll(submitted, guard, persist);
      return { ...result, owner, ownsWork: true };
    }

    /**
     * Resume a persisted job. It NEVER submits a new URL — as long as the
     * persisted job is pollable, the same job id is polled again.
     */
    async function resume(activeJob = {}, options = {}) {
      const jobId = String(activeJob.jobId || "");
      if (!jobId) throw new Error("ASR_JOB_ID_MISSING");
      const guard = options.guard || activeJob.guard || null;
      const persist = options.persist || deps.persist;
      stopped = false;
      activePersist = persist;
      owner = { id: activeJob.ownerId || (owner && owner.id) || null, jobId };
      // A resumed job is running at the service: it must be reported as
      // in-flight work, otherwise a global disable would leave it running
      // on the GPU (nothing would cancel it).
      inFlight = true;
      const result = await poll(jobId, guard, persist);
      return { ...result, owner, ownsWork: true };
    }

    /**
     * Cancel a running job. The persisted marker is cleared only AFTER the
     * cancel request reached the service — a request that never arrived
     * would silently orphan a running job.
     *
     * A job that has ALREADY FINISHED is not cancelled: the service refuses
     * to touch a succeeded job and answers `{ok:true, status:"done"}` without
     * changing anything. The marker SURVIVES in that case: it is the only
     * pointer to the finished transcript. Dropping it would make the next
     * visit find no cache and no marker and start a second (paid)
     * transcription of the same video — the exact failure this controller
     * exists to prevent. Leaving it lets the next visit resume THIS job
     * and fetch the finished segments from the durable record.
     */
    async function cancel(jobId) {
      // Without an explicit id only an IN-FLIGHT job is cancelled: a settled
      // job would be flipped to "cancelled" at the service and its durable
      // record would be corrupted.
      let id = String(jobId || ((owner && inFlight && owner.jobId) || ""));
      stopped = true;
      if (!id && pendingStart) {
        // The job was submitted a moment ago: wait for its id and cancel
        // that one instead of leaving it untracked.
        try {
          id = String((await pendingStart) || "");
        } catch (e) {
          id = "";
        }
        pendingStart = null;
      }
      if (!id) return { ok: false, error: "ASR_NO_JOB" };
      const response = await send({ type: "ASR_CANCEL", payload: { jobId: id } });
      const finished = Boolean(response.ok) && String(response.status || "") === "done";
      if (response.ok && !finished) {
        await dropMarker(id, activePersist);
        if (owner && owner.jobId === id) {
          // The job is not ours any more: a second disable must not cancel
          // it a second time.
          owner = null;
        }
      } else if (finished) {
        // The job is settled — it must not be reported as in-flight work any
        // more — but its owner (and therefore its marker) stays: the next
        // visit resumes THIS job instead of starting a second one.
        inFlight = false;
      }
      return response.ok
        ? {
          ok: true, jobId: id,
          status: (response && response.status) || "cancelled",
          finished,
        }
        : { ok: false, jobId: id, error: response.error };
    }

    /** Stop the polling without touching the service. */
    function stop() {
      stopped = true;
    }

    /** The job this page owns (`null` when there is none). */
    const currentOwner = () => (owner ? { ...owner } : null);

    /**
     * The job id this page owns — but only while it can still make progress
     * at the service. A settled job (done / cancelled / unknown) is NOT
     * reported: cancelling it would corrupt its durable record.
     */
    const currentJob = () =>
      (owner && owner.jobId && inFlight ? { jobId: owner.jobId, ownerId: owner.id } : null);

    /** Merge new dependencies into the controller. */
    function configure(next = {}) {
      const persist = next.persist ? { ...deps.persist, ...next.persist } : deps.persist;
      deps = { ...deps, ...next, persist };
      return instance;
    }

    const instance = {
      configure, start, resume, cancel, stop,
      owner: currentOwner, currentJob,
    };
    return instance;
  }

  return { create, DEFAULT_POLL_MS, MIN_POLL_MS };
});
