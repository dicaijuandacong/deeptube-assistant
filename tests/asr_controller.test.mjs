/**
 * Task 4 — the ASR controller (DeepTubeAssistant/content/asr-controller.js).
 *
 * The controller owns the remote half of the ASR lifecycle: it submits a
 * job, polls it, stops when the page moves on and cancels a running job.
 * The durable half (the `activeJob` marker of the versioned cache) is
 * injected through `persist`, so the cache keeps its own ownership rules.
 *
 * Run: node --test tests/*.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const asr = require('../DeepTubeAssistant/content/asr-controller.js');

/** A controller with a scripted service and a recording cache. */
function harness(options = {}) {
  const log = [];
  const sent = [];
  const saved = [];
  const cleared = [];
  const missing = [];
  const statuses = options.statuses || [{ ok: true, status: "transcribing", progress: 50 }];
  // The poll loop must never run forever: after this many polls the
  // controller is told that the page moved on.
  const stopAfterPolls = options.stopAfterPolls ?? 20;
  let pollIndex = 0;

  const controller = asr.create();
  controller.configure({
    sleep: async () => {},
    pollIntervalMs: 1,
    isLive: () => pollIndex < stopAfterPolls,
    bg: async (message) => {
      log.push(message.type);
      sent.push(message);
      if (message.type === "ASR_START") {
        // The service adopts the client generated id (like the real one).
        return {
          ok: true,
          jobId: options.jobId || message.payload.jobId || "job-1",
        };
      }
      if (message.type === "ASR_CANCEL") {
        return options.cancelFails
          ? { ok: false, error: "SERVICE_DOWN" }
          : { ok: true, status: options.cancelStatus || "cancelled" };
      }
      if (message.type === "ASR_STATUS") {
        const answer = statuses[Math.min(pollIndex, statuses.length - 1)];
        pollIndex += 1;
        return answer;
      }
      return { ok: false, error: `UNKNOWN_${message.type}` };
    },
    persist: {
      save: async (job, owner) => {
        log.push("persist.save");
        saved.push({ job: { ...job }, owner: { ...owner } });
        if (options.acquired === false) {
          return { written: false, acquired: false, record: options.record };
        }
        return { written: true, acquired: true };
      },
      clear: async (job, owner) => {
        log.push("persist.clear");
        cleared.push({ job: { ...job }, owner: { ...owner } });
        return { written: true };
      },
    },
    onMissing: (job) => missing.push(job),
  });
  return { controller, log, sent, saved, cleared, missing };
}

const DONE = [{ ok: true, status: "done", progress: 100, segments: [] }];

test('start submits the job once and persists the id before the first poll', async () => {
  const h = harness({ statuses: DONE });
  const result = await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  assert.equal(result.outcome, "done");
  assert.deepEqual(h.log, ["persist.save", "ASR_START", "persist.save", "ASR_STATUS"]);
  assert.match(h.saved[0].job.jobId, /^[0-9a-f]{12}$/, "the marker carries the client id");
  assert.equal(h.saved[1].job.jobId, h.saved[0].job.jobId);
  assert.equal(h.saved[1].job.kind, "asr");
  assert.equal(h.saved[1].job.status, "queued");
  assert.equal(h.saved[1].owner.id, "owner-1");
});

test('the submission carries the client generated job id', async () => {
  const h = harness({ statuses: DONE });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  const submission = h.sent.find((message) => message.type === "ASR_START");
  assert.match(submission.payload.jobId, /^[0-9a-f]{12}$/);
  assert.equal(submission.payload.url, "https://youtu.be/x");
  assert.equal(submission.payload.videoId, "");
});

test('the submission carries the browser-lane audio fields when present', async () => {
  // The service downloads the captured googlevideo URL directly — the
  // fields must survive the controller unchanged.
  const h = harness({ statuses: DONE });
  await h.controller.start({
    url: "https://youtu.be/x", ownerId: "owner-1",
    audioUrl: "https://rr4.googlevideo.com/videoplayback?itag=250&pot=abc",
    audioDuration: 1518, audioItag: 250, title: "标题",
  });
  const submission = h.sent.find((message) => message.type === "ASR_START");
  assert.equal(submission.payload.audioUrl, "https://rr4.googlevideo.com/videoplayback?itag=250&pot=abc");
  assert.equal(submission.payload.audioDuration, 1518);
  assert.equal(submission.payload.audioItag, 250);
  assert.equal(submission.payload.title, "标题");
});

test('the submission has empty browser-lane fields when not supplied', async () => {
  const h = harness({ statuses: DONE });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  const submission = h.sent.find((message) => message.type === "ASR_START");
  assert.equal(submission.payload.audioUrl, "");
  assert.equal(submission.payload.audioDuration, 0);
  assert.equal(submission.payload.title, "");
});

test('a finished job is never cancelled again', async () => {
  const h = harness({ statuses: DONE });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  // The job settled: it must not be reported as in-flight work any more.
  assert.equal(h.controller.currentJob(), null);
  h.log.length = 0;
  const result = await h.controller.cancel();
  assert.equal(result.ok, false);
  assert.equal(result.error, "ASR_NO_JOB");
  assert.deepEqual(h.log, [], "no second ASR_CANCEL is sent");
});

test('a cancelled job is not owned any more (a second cancel stays silent)', async () => {
  const h = harness({ stopAfterPolls: 1 });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  await h.controller.cancel(h.saved[0].job.jobId);
  assert.equal(h.controller.currentJob(), null);
  h.log.length = 0;
  const again = await h.controller.cancel("");
  assert.equal(again.ok, false);
  assert.deepEqual(h.log, [], "no second ASR_CANCEL is sent");
});

test('a job that is still running stays in flight', async () => {
  const h = harness({ statuses: [{ ok: true, status: "transcribing", progress: 50 }] });
  const started = h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.controller.currentJob().jobId, h.saved[0].job.jobId);
  await started;
});

test('resume polls the persisted job and never submits a new URL', async () => {
  const h = harness({ statuses: DONE });
  const result = await h.controller.resume({ jobId: "job-9", ownerId: "owner-9" });

  assert.equal(result.outcome, "done");
  assert.deepEqual(h.log, ["ASR_STATUS"], "no ASR_START, no cache write");
  assert.deepEqual(h.saved, [], "a resumed job does not write the marker again");
});

test('a resumed job is reported as in-flight work', async () => {
  const h = harness({ statuses: [{ ok: true, status: "transcribing", progress: 50 }] });
  const resumed = h.controller.resume({ jobId: "job-9", ownerId: "owner-9" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  // A resumed job runs at the service: it must be reported, otherwise the
  // global disable would leave it running on the GPU.
  assert.deepEqual(h.controller.currentJob(), { jobId: "job-9", ownerId: "owner-9" });
  await resumed;
});

test('a resumed job is cancelled by the disable path', async () => {
  const h = harness({ statuses: [{ ok: true, status: "transcribing", progress: 50 }] });
  const resumed = h.controller.resume({ jobId: "job-9", ownerId: "owner-9" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  h.log.length = 0;

  // No explicit id: the in-flight (resumed) job is the one that is cancelled.
  const result = await h.controller.cancel();

  assert.equal(result.ok, true);
  assert.equal(result.jobId, "job-9");
  assert.deepEqual(h.log, ["ASR_CANCEL", "persist.clear"]);
  await resumed;
});

test('cancel sends the request and clears the marker only afterwards', async () => {
  const h = harness({ stopAfterPolls: 1 });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  const jobId = h.saved[0].job.jobId;
  h.log.length = 0;

  const result = await h.controller.cancel(jobId);

  assert.equal(result.ok, true);
  assert.deepEqual(h.log, ["ASR_CANCEL", "persist.clear"]);
  assert.equal(h.cleared.length, 1);
  assert.equal(h.cleared[0].job.jobId, jobId);
});

test('a failed cancel keeps the marker (the job must not be orphaned)', async () => {
  const h = harness({ stopAfterPolls: 1, cancelFails: true });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  h.log.length = 0;

  const result = await h.controller.cancel("job-1");

  assert.equal(result.ok, false);
  assert.equal(result.error, "SERVICE_DOWN");
  assert.deepEqual(h.log, ["ASR_CANCEL"], "the marker is not dropped");
  assert.deepEqual(h.cleared, []);
  assert.equal(h.controller.currentJob().jobId, h.saved[0].job.jobId);
});

test('C1: a job that finished before the cancel keeps its marker', async () => {
  // The service refuses to cancel a succeeded job and answers
  // {ok:true, status:"done"} without touching anything. The marker MUST
  // survive: it is the only pointer to the finished transcript. Dropping it
  // would make the next visit start a second (paid) transcription.
  const h = harness({ stopAfterPolls: 1, cancelStatus: "done" });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  const jobId = h.saved[0].job.jobId;
  h.log.length = 0;

  const result = await h.controller.cancel(jobId);

  assert.equal(result.ok, true);
  assert.equal(result.status, "done");
  assert.equal(result.finished, true);
  assert.deepEqual(h.cleared, [], "the marker of a finished job is NOT dropped");
  assert.deepEqual(h.log, ["ASR_CANCEL"], "no cache write happens");
  // The owner survives, so the caller can reconcile the marker onto its key.
  assert.equal(h.controller.owner().jobId, jobId);
});

test('C1: a finished job is not reported as in-flight work any more', async () => {
  const h = harness({ stopAfterPolls: 1, cancelStatus: "done" });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  await h.controller.cancel(h.saved[0].job.jobId);
  assert.equal(h.controller.currentJob(), null,
    "a settled job must not be cancelled a second time");
});

test('a job the service cancelled ends the lifecycle and drops the marker', async () => {
  const h = harness({ statuses: [{ ok: true, status: "cancelled", progress: 0 }] });
  const result = await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  assert.equal(result.outcome, "cancelled");
  assert.equal(h.cleared.length, 1);
  assert.equal(h.cleared[0].job.jobId, h.saved[0].job.jobId);
  assert.equal(h.controller.currentJob(), null);
});

test('the per-operation persist wins over the configured one', async () => {
  const h = harness({ statuses: DONE });
  const calls = [];
  const operationPersist = {
    save: async (job, owner) => {
      calls.push("operation.save");
      return { written: true, acquired: true };
    },
    clear: async () => {
      calls.push("operation.clear");
      return { written: true };
    },
  };
  await h.controller.start(
    { url: "https://youtu.be/x", ownerId: "owner-1", persist: operationPersist });
  assert.deepEqual(calls, ["operation.save", "operation.save"]);
  assert.deepEqual(h.saved, [], "the configured persist was not used");
});

test('a cancel that arrives before the job id is known still cancels the job', async () => {
  const h = harness({ stopAfterPolls: 1 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const controller = h.controller;
  controller.configure({
    bg: async (message) => {
      if (message.type === "ASR_START") {
        await gate;
        return { ok: true, jobId: "late-job" };
      }
      if (message.type === "ASR_CANCEL") return { ok: true, status: "cancelled" };
      return { ok: false, error: "unexpected" };
    },
  });
  const started = controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cancelPromise = controller.cancel();
  release();
  const result = await started;
  const cancelled = await cancelPromise;

  assert.equal(result.outcome, "stopped");
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.jobId, "late-job");
});

test('a marker that another operation owns blocks the start', async () => {
  const h = harness({ acquired: false, record: { activeJob: null } });
  const result = await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  assert.equal(result.outcome, "blocked");
  assert.equal(result.ownsWork, false);
  assert.deepEqual(h.log, ["persist.save"], "nothing is submitted");
  assert.equal(h.controller.currentJob(), null);
});

test('cancel without a job id does nothing', async () => {
  const h = harness();
  const result = await h.controller.cancel("");
  assert.equal(result.ok, false);
  assert.equal(result.error, "ASR_NO_JOB");
  assert.deepEqual(h.log, []);
});

test('a job the service does not know ends in a re-submit offer', async () => {
  const h = harness({ statuses: [{ ok: false, error: "ASR_HTTP_404" }] });
  const result = await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  assert.equal(result.outcome, "missing");
  assert.equal(h.missing.length, 1);
  assert.equal(h.missing[0].jobId, h.saved[0].job.jobId);
  assert.equal(h.cleared.length, 1, "the stale marker is dropped");
  assert.equal(h.controller.currentJob(), null);
});

test('a service failure is reported as an error', async () => {
  const h = harness({ statuses: [{ ok: false, error: "SERVICE_DOWN" }] });
  await assert.rejects(
    () => h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" }),
    /SERVICE_DOWN/);
});

test('a page that moved on before the submit blocks the stale ASR_START', async () => {
  const h = harness();
  const result = await h.controller.start({
    url: "https://youtu.be/x",
    ownerId: "owner-1",
    guard: () => false,
  });
  assert.equal(result.outcome, "stale");
  assert.deepEqual(h.log, ["persist.save", "persist.clear"],
    "no job is submitted and the marker of the unsubmitted job is dropped");
});

test('the poll loop stops when the guard fails during the polling', async () => {
  const h = harness({ statuses: [{ ok: true, status: "transcribing", progress: 50 }] });
  let calls = 0;
  const result = await h.controller.start({
    url: "https://youtu.be/x",
    ownerId: "owner-1",
    // true for the submit and the first poll, false afterwards
    guard: () => calls++ < 3,
  });
  assert.equal(result.outcome, "stopped");
  assert.deepEqual(h.log, ["persist.save", "ASR_START", "persist.save", "ASR_STATUS"]);
});

test('a job owned by another tab is adopted instead of duplicated', async () => {
  const h = harness({
    acquired: false,
    record: {
      activeJob: { kind: "asr", jobId: "job-7", ownerId: "owner-7", submitted: true },
    },
    statuses: DONE,
  });
  const result = await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });

  assert.equal(result.outcome, "done");
  assert.deepEqual(h.log, ["persist.save", "ASR_STATUS"], "no second job is created");
  assert.equal(result.owner.id, "owner-7");
});

test('the controller reports the job it owns', async () => {
  const h = harness({ statuses: DONE });
  await h.controller.start({ url: "https://youtu.be/x", ownerId: "owner-1" });
  assert.deepEqual(h.controller.owner(), { id: "owner-1", jobId: h.saved[0].job.jobId });
});
