/**
 * Task 5 — the checkpointed notes pipeline.
 *
 * Two things are covered here:
 *   1. the pure pipeline (DeepTubeAssistant/content/notes-pipeline.js):
 *      chunking, chapter normalization, checkpoint resume and the merge;
 *   2. the two service worker routes it drives (NOTES_CHUNK / NOTES_MERGE):
 *      the part prompt must carry the original transcript, the merge prompt
 *      must carry the structured part results — never the full transcript.
 *
 * Run: node --test tests/*.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const notes = require('../DeepTubeAssistant/content/notes-pipeline.js');

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** One cue per minute. */
const perMinute = (count, prefix = 'line') =>
  Array.from({ length: count }, (_, i) => ({
    start: i * 60, end: i * 60 + 50, text: `${prefix} ${i}`,
  }));

/* ------------------------------------------------------------------ */
/* chunking                                                            */
/* ------------------------------------------------------------------ */

test('chunks retain the final video segment', () => {
  const segments = Array.from({ length: 100 }, (_, i) => ({ start: i * 60, end: i * 60 + 50, text: `line ${i}` }));
  const chunks = notes.buildNotesChunks(segments, 1200, 24000);
  assert.equal(chunks.at(-1).segments.at(-1).text, 'line 99');
});

test('every cue ends up in exactly one chunk', () => {
  const segments = perMinute(500);
  const chunks = notes.buildNotesChunks(segments);
  const flat = chunks.flatMap((chunk) => chunk.segments);
  assert.equal(flat.length, segments.length);
  assert.deepEqual(flat.map((s) => s.text), segments.map((s) => s.text));
});

test('a chunk closes after 20 minutes of video time', () => {
  const chunks = notes.buildNotesChunks(perMinute(60));
  assert.ok(chunks.length > 1, 'a one hour transcript must be split');
  for (const chunk of chunks) {
    assert.ok(
      chunk.segments.at(-1).start - chunk.start < 1200,
      `a chunk may not span more than 20 minutes (got ${chunk.segments.at(-1).start - chunk.start}s)`
    );
  }
});

test('a chunk closes at 24000 characters', () => {
  const long = 'x'.repeat(1000);
  const segments = Array.from({ length: 100 }, (_, i) => ({ start: i, end: i + 1, text: long }));
  const chunks = notes.buildNotesChunks(segments);
  assert.ok(chunks.length > 1, 'a long transcript must be split by characters');
  for (const chunk of chunks) {
    const cost = chunk.segments.reduce((sum, s) => sum + s.text.length + 12, 0);
    assert.ok(cost <= 24000, `a chunk holds at most 24000 characters (got ${cost})`);
  }
});

test('the prompt overhead is subtracted from the character budget', () => {
  const long = 'x'.repeat(1000);
  const segments = Array.from({ length: 100 }, (_, i) => ({ start: i, end: i + 1, text: long }));
  const chunks = notes.buildNotesChunks(segments);
  for (const chunk of chunks) {
    assert.ok(chunk.chars + chunk.overhead <= 24000,
      `the transcript plus its overhead stays inside the budget (got ${chunk.chars + chunk.overhead})`);
  }
  assert.equal(chunks[0].overhead > 0, true, 'the header costs budget');
  assert.ok(chunks[1].overhead > chunks[0].overhead, 'the context cues cost budget too');
});

test('a cue that exceeds the character boundary is never discarded', () => {
  const huge = 'y'.repeat(30000);
  const segments = [
    { start: 0, end: 1, text: 'first' },
    { start: 2, end: 3, text: huge },
    { start: 4, end: 5, text: 'last' },
  ];
  const chunks = notes.buildNotesChunks(segments);
  assert.deepEqual(chunks.flatMap((c) => c.segments.map((s) => s.text)), ['first', huge, 'last']);
});

test('the next chunk carries the last two cues of the previous chunk as context', () => {
  const chunks = notes.buildNotesChunks(perMinute(60));
  assert.equal(chunks[0].context.length, 0);
  for (let i = 1; i < chunks.length; i++) {
    const previous = chunks[i - 1].segments;
    assert.deepEqual(chunks[i].context, previous.slice(-2));
    // the context cues are carried, not processed twice
    assert.equal(chunks[i].segments.some((s) => chunks[i].context.includes(s)), false);
  }
});

test('an empty transcript produces no chunks', () => {
  assert.deepEqual(notes.buildNotesChunks([]), []);
  assert.deepEqual(notes.buildNotesChunks(null), []);
});

/* ------------------------------------------------------------------ */
/* normalization                                                       */
/* ------------------------------------------------------------------ */

test('normalize sorts and clamps chapters', () => {
  const result = notes.normalizeNotes({ chapters: [
    { start: 900, title: 'late', summary: 'x' }, { start: -3, title: 'early', summary: 'y' },
  ] }, 1000);
  assert.deepEqual(result.chapters.map(c => c.start), [0, 900]);
});

test('a chapter beyond the duration is dropped, not clamped to it', () => {
  const result = notes.normalizeNotes({
    chapters: [
      { start: 900, title: 'late', summary: 'x' }, { start: 50, title: 'ok', summary: 'y' },
    ],
  }, 100);
  assert.deepEqual(result.chapters.map(c => c.start), [50]);
});

test('a timestamp beyond the last cue is rejected when the duration is unknown', () => {
  const result = notes.normalizeNotes({
    chapters: [
      { start: 5000, title: 'invented', summary: 'x' }, { start: 100, title: 'ok', summary: 'y' },
    ],
  }, 0, { maxStart: 300 });
  assert.deepEqual(result.chapters.map(c => c.start), [100]);
});

test('normalize coerces a broken start to a finite number', () => {
  const result = notes.normalizeNotes({
    chapters: [
      { start: 'abc', title: 'broken', summary: 'a' },
      { start: null, title: 'null start', summary: 'b' },
      { start: Number.POSITIVE_INFINITY, title: 'infinite', summary: 'c' },
    ],
  }, 100);
  assert.deepEqual(result.chapters.map((c) => c.start), [0, 0, 0]);
  assert.deepEqual(result.chapters.map((c) => c.title), ['broken', 'null start', 'infinite']);
});

test('normalize drops a duplicated start/title pair but keeps different titles', () => {
  const result = notes.normalizeNotes({
    chapters: [
      { start: 10, title: 'same', summary: 'first' },
      { start: 10, title: 'same', summary: 'second' },
      { start: 10, title: 'other', summary: 'third' },
    ],
  }, 100);
  assert.equal(result.chapters.length, 2);
  assert.equal(result.chapters[0].summary, 'first');
  assert.deepEqual(result.chapters.map((c) => c.title), ['same', 'other']);
});

test('normalize keeps the note shape the renderer expects', () => {
  const result = notes.normalizeNotes({
    title: 'T', overview: 'O',
    keyPoints: ['a', 'a', 'b'], glossary: [{ term: 'x', explanation: 'y' }], tags: ['t'],
  }, 100);
  assert.equal(result.title, 'T');
  assert.equal(result.overview, 'O');
  assert.deepEqual(result.keyPoints, ['a', 'b']);
  assert.deepEqual(result.glossary, [{ term: 'x', explanation: 'y' }]);
  assert.deepEqual(result.tags, ['t']);
});

/* ------------------------------------------------------------------ */
/* the pipeline                                                        */
/* ------------------------------------------------------------------ */

test('resume skips completed chunk checkpoints', async () => {
  const calls = [];
  const chunks = [{ segments: [{ start: 0, end: 1, text: 'end' }], start: 0, end: 1 }];
  const result = await notes.generateCompleteNotes({
    segments: chunks[0].segments, duration: 1,
    requestChunk: async (chunk) => { calls.push(chunk); return { chapters: [], keyPoints: ['end'], glossary: [] }; },
    requestMerge: async (parts) => ({ chapters: [], keyPoints: parts.flatMap(p => p.keyPoints), glossary: [] }),
    onCheckpoint: async () => {}, maxSeconds: 1200, maxChars: 24000,
  });
  assert.equal(calls.length, 1);
  assert.ok(result.keyPoints.includes('end'));
});

test('a checkpointed chunk is not requested again', async () => {
  const segments = [
    { start: 0, end: 60, text: 'first part' },
    { start: 1200, end: 1260, text: 'second part' },
  ];
  const calls = [];
  const checkpoints = [{
    index: 0, total: 2, start: 0, end: 60,
    notes: { chapters: [{ start: 0, title: 'first', summary: 's' }], keyPoints: ['first'], glossary: [] },
  }];
  const result = await notes.generateCompleteNotes({
    segments, duration: 1260, checkpoints,
    requestChunk: async (chunk) => {
      calls.push(chunk.index);
      return { chapters: [{ start: chunk.start, title: `part ${chunk.index}`, summary: 's' }], keyPoints: ['second'], glossary: [] };
    },
    requestMerge: async (parts) => ({ chapters: [], keyPoints: parts.flatMap((p) => p.keyPoints), glossary: [] }),
    onCheckpoint: async () => {},
  });
  assert.deepEqual(calls, [1], 'only the missing chunk is requested');
  assert.ok(result.keyPoints.includes('first'), 'the checkpointed part survives');
  assert.ok(result.keyPoints.includes('second'));
});

test('a checkpoint of another partition is not reused', async () => {
  const segments = [
    { start: 0, end: 60, text: 'first part' },
    { start: 1200, end: 1260, text: 'second part' },
  ];
  const calls = [];
  const checkpoints = [{
    // a checkpoint of a run that split the transcript differently
    index: 0, total: 5, start: 0, end: 60,
    notes: { chapters: [], keyPoints: ['stale'], glossary: [] },
  }];
  await notes.generateCompleteNotes({
    segments, duration: 1260, checkpoints,
    requestChunk: async (chunk) => {
      calls.push(chunk.index);
      return { chapters: [], keyPoints: [], glossary: [] };
    },
    requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
    onCheckpoint: async () => {},
  });
  assert.deepEqual(calls, [0, 1], 'a foreign checkpoint is redone');
});

test('a checkpoint is written after every chunk', async () => {
  const segments = perMinute(60);
  const checkpoints = [];
  await notes.generateCompleteNotes({
    segments, duration: 3600,
    requestChunk: async (chunk) => ({ chapters: [], keyPoints: [], glossary: [] }),
    requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
    onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
  });
  assert.equal(checkpoints.length, notes.buildNotesChunks(segments).length);
  assert.deepEqual(checkpoints.map((c) => c.index), checkpoints.map((_, i) => i));
  assert.equal(checkpoints.at(-1).index, checkpoints.length - 1);
});

test('a multi-hour transcript keeps the final cue in a chunk and in the final checkpoints', async () => {
  const minutes = 180;                       // three hours, one cue per minute
  const segments = perMinute(minutes, 'cue');
  const duration = minutes * 60;
  const chunks = notes.buildNotesChunks(segments);
  assert.equal(chunks.at(-1).segments.at(-1).text, `cue ${minutes - 1}`);

  const checkpoints = [];
  const result = await notes.generateCompleteNotes({
    segments, duration,
    requestChunk: async (chunk) => ({
      chapters: [{ start: chunk.start, title: `part ${chunk.index}`, summary: `covers ${chunk.segments.length} cues` }],
      keyPoints: [chunk.segments.at(-1).text],
      glossary: [],
    }),
    // a merge that keeps nothing: the pipeline must not lose the ending
    requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
    onCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); },
  });

  assert.equal(checkpoints.length, chunks.length);
  const last = checkpoints.at(-1);
  assert.equal(last.index, chunks.length - 1);
  assert.ok(last.notes.keyPoints.includes(`cue ${minutes - 1}`),
    'the final cue must be in the last checkpoint');
  assert.ok(result.keyPoints.includes(`cue ${minutes - 1}`),
    'the final note must cover the end of the video');
  // the tail has a chapter with its own (real) video time
  assert.ok(result.chapters.some((c) => c.start >= chunks.at(-1).start));
});

test('the merge cannot invent a chapter timestamp', async () => {
  const segments = [
    { start: 0, end: 60, text: 'first' },
    { start: 1200, end: 1260, text: 'second' },
  ];
  const result = await notes.generateCompleteNotes({
    segments, duration: 1260,
    requestChunk: async (chunk) => ({
      chapters: [{ start: chunk.start, title: `part ${chunk.index}`, summary: 's' }],
      keyPoints: [], glossary: [],
    }),
    requestMerge: async () => ({
      chapters: [
        { start: 0, title: 'merged', summary: 'ok' },
        { start: 999, title: 'invented', summary: 'no' },
      ],
      keyPoints: [], glossary: [],
    }),
    onCheckpoint: async () => {},
  });
  assert.deepEqual(result.chapters.map((c) => c.start), [0, 1200]);
  assert.equal(result.chapters.some((c) => c.title === 'invented'), false);
});

test('the chapters of every part survive the merge', async () => {
  const segments = perMinute(60);
  const result = await notes.generateCompleteNotes({
    segments, duration: 3600,
    requestChunk: async (chunk) => ({
      chapters: [{ start: chunk.start, title: `part ${chunk.index}`, summary: 's' }],
      keyPoints: [], glossary: [],
    }),
    requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
    onCheckpoint: async () => {},
  });
  const chunkStarts = notes.buildNotesChunks(segments).map((c) => c.start);
  assert.deepEqual(result.chapters.map((c) => c.start), chunkStarts);
});

test('two merged chapters cannot survive at the same timestamp', () => {
  const timeline = notes.mergeChapterTimeline(
    [{ start: 0, title: 'a', summary: 's' }, { start: 0, title: 'b', summary: 's' }],
    [{ start: 0, title: 'part', summary: 's' }]
  );
  assert.equal(timeline.length, 1, 'the second chapter of the same moment is dropped');
  assert.equal(timeline[0].start, 0);
});

test('a reused checkpoint is not written again', async () => {
  const segments = [
    { start: 0, end: 60, text: 'first part' },
    { start: 1200, end: 1260, text: 'second part' },
  ];
  const written = [];
  await notes.generateCompleteNotes({
    segments, duration: 1260,
    checkpoints: [{
      index: 0, total: 2, start: 0, end: 60,
      notes: { chapters: [], keyPoints: ['first'], glossary: [] },
    }],
    requestChunk: async (chunk) => ({
      chapters: [], keyPoints: [`part ${chunk.index}`], glossary: [],
    }),
    requestMerge: async (parts) => ({ chapters: [], keyPoints: parts.flatMap((p) => p.keyPoints), glossary: [] }),
    onCheckpoint: async (checkpoint) => { written.push(checkpoint.index); },
  });
  assert.deepEqual(written, [1], 'only the part that was really requested is checkpointed');
});

test('a one-part video needs no merge at all', async () => {
  const segments = perMinute(5, 'cue');
  let merges = 0;
  const result = await notes.generateCompleteNotes({
    segments, duration: 300,
    requestChunk: async () => ({
      title: '只有一段', overview: '整段视频的概述', chapters: [{ start: 0, title: 'c', summary: 's' }],
      keyPoints: ['k'], glossary: [], tags: ['tag'],
    }),
    requestMerge: async () => { merges++; return {}; },
    onCheckpoint: async () => {},
  });
  assert.equal(merges, 0, 'a short video must not pay for a merge');
  assert.equal(result.title, '只有一段');
  assert.equal(result.overview, '整段视频的概述');
  assert.deepEqual(result.tags, ['tag']);
});

test('a paraphrasing merge does not leave a wall of near-duplicates', async () => {
  const segments = perMinute(60);
  const result = await notes.generateCompleteNotes({
    segments, duration: 3600,
    requestChunk: async (chunk) => ({
      chapters: [{ start: chunk.start, title: 'part', summary: 's' }],
      keyPoints: ['The workflow of the video editing pipeline covers importing the footage'],
      glossary: [{ term: 'FFmpeg', explanation: 'the tool that does the work' }],
    }),
    requestMerge: async () => ({
      chapters: [],
      keyPoints: ['The editing pipeline covers importing the footage'],
      glossary: [{ term: 'ffmpeg', explanation: 'the tool that does the work' }],
    }),
    onCheckpoint: async () => {},
  });
  assert.equal(result.keyPoints.length, 1, 'the paraphrased part point is dropped');
  assert.equal(result.glossary.length, 1, 'the same term is not listed twice');
});

test('the key point union stays bounded', async () => {
  const segments = perMinute(20 * 60, 'cue');       // 20 hours, 60 parts
  const result = await notes.generateCompleteNotes({
    segments, duration: 20 * 3600,
    requestChunk: async (chunk) => ({
      chapters: [{ start: chunk.start, title: 'part', summary: 's' }],
      keyPoints: [
        `takeaway ${chunk.index} alpha`, `takeaway ${chunk.index} beta`, `takeaway ${chunk.index} gamma`,
      ],
      glossary: [],
    }),
    requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
    onCheckpoint: async () => {},
  });
  assert.ok(result.keyPoints.length <= notes.MAX_KEY_POINTS,
    `the key points stay bounded (got ${result.keyPoints.length})`);
});

test('a 20 hour video is merged in groups and every chapter time still comes from a part', async () => {
  const minutes = 20 * 60;                            // 20 hours, one cue per minute
  const segments = perMinute(minutes, 'cue');
  const partTimes = [];
  const sizes = [];
  const result = await notes.generateCompleteNotes({
    segments, duration: minutes * 60,
    requestChunk: async (chunk) => {
      const chapters = chunk.segments
        .filter((_, i) => i % 20 === 0)
        .map((s) => ({ start: s.start, title: `c ${s.start}`, summary: 'a detailed summary '.repeat(20) }));
      partTimes.push(...chapters.map((c) => c.start));
      return {
        title: 'part', overview: 'overview '.repeat(40),
        chapters,
        keyPoints: [`takeaway ${chunk.index} `.repeat(20), `another ${chunk.index} `.repeat(20)],
        glossary: [{ term: `term ${chunk.index}`, explanation: 'explanation '.repeat(20) }],
      };
    },
    requestMerge: async (parts) => {
      sizes.push(JSON.stringify(parts).length);
      return {
        title: 'merged', overview: 'merged overview',
        chapters: [
          { start: 0, title: 'merged zero', summary: 's' },
          { start: 999999, title: 'invented', summary: 's' },
        ],
        keyPoints: ['merged point'], glossary: [], tags: ['t'],
      };
    },
    onCheckpoint: async () => {},
  });
  assert.ok(sizes.length > 1, 'a 20 hour video is merged in groups');
  for (const size of sizes) {
    assert.ok(size <= notes.MERGE_BUDGET_CHARS, `a merge request of ${size} exceeds the budget`);
  }
  assert.ok(result.chapters.length > 0);
  for (const chapter of result.chapters) {
    assert.ok(partTimes.includes(chapter.start),
      `the chapter time ${chapter.start} does not come from a part`);
  }
  assert.equal(result.chapters.some((c) => c.title === 'invented'), false);
});

test('an oversized merge is refused with an actionable error instead of a raw provider error', async () => {
  const segments = perMinute(60);
  await assert.rejects(
    () => notes.generateCompleteNotes({
      segments, duration: 3600,
      mergeBudget: 100, mergeGroupSize: 1,
      requestChunk: async (chunk) => ({ chapters: [], keyPoints: [], glossary: [] }),
      requestMerge: async () => ({ chapters: [], keyPoints: [], glossary: [] }),
      onCheckpoint: async () => {},
    }),
    /NOTES_MERGE_TOO_LARGE/,
  );
});

/* ------------------------------------------------------------------ */
/* the service worker routes                                           */
/* ------------------------------------------------------------------ */

const SW_SOURCE = readFileSync(
  new URL('../DeepTubeAssistant/sw.js', import.meta.url),
  'utf8'
);

/** The real service worker with a fake chat endpoint. No key, no network. */
function createServiceWorker(reply) {
  const requests = [];
  const sandbox = {
    console, URL,
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true, status: 200, statusText: 'OK',
        text: async () => '',
        json: async () => ({ choices: [{ message: { content: reply } }], usage: {} }),
      };
    },
    chrome: {
      storage: {
        local: {
          get: async () => ({
            cfg: {
              apiKey: 'test-key-placeholder', apiBase: 'https://example.invalid', model: 'test-model',
            },
          }),
        },
      },
      runtime: { onMessage: { addListener(fn) { sandbox.__listener = fn; } } },
    },
  };
  sandbox.self = sandbox;
  sandbox.addEventListener = () => {}; // the SW upgrade hooks
  sandbox.skipWaiting = async () => {};
  sandbox.clients = { claim: async () => {} };
  // A classic service worker has importScripts; the worker pulls its retry
  // library in that way. The sandbox loads the real file next to the worker.
  sandbox.importScripts = (...files) => {
    for (const file of files) {
      const path = new URL(`../DeepTubeAssistant/${file}`, import.meta.url);
      vm.runInContext(readFileSync(path, 'utf8'), sandbox, { filename: file });
    }
  };
  sandbox.setTimeout = (fn) => { fn(); return 0; };
  sandbox.clearTimeout = () => {};
  vm.createContext(sandbox);
  vm.runInContext(SW_SOURCE, sandbox, { filename: 'sw.js' });
  return {
    requests,
    send: (message) => new Promise((resolve) => { sandbox.__listener(message, {}, resolve); }),
  };
}

test('NOTES_CHUNK asks for 16000 tokens and carries the part transcript', async () => {
  const sw = createServiceWorker('{"chapters":[],"keyPoints":[],"glossary":[]}');
  const reply = await sw.send({
    type: 'NOTES_CHUNK',
    payload: {
      videoTitle: 'Video', author: 'Channel', duration: 3600, targetLang: '简体中文',
      chunkIndex: 1, chunkTotal: 3, chunkStart: 1200, chunkEnd: 2400,
      transcript: '[20:00] original line', previousContext: '[19:58] context line',
    },
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(sw.requests.length, 1);
  const body = sw.requests[0].body;
  assert.equal(body.max_tokens, 16000);
  const prompt = body.messages.map((m) => m.content).join('\n');
  assert.ok(prompt.includes('[20:00] original line'), 'the part transcript must be in the prompt');
  assert.ok(prompt.includes('[19:58] context line'), 'the context cues must be in the prompt');
  assert.equal(prompt.includes('Transcript (timestamped)'), false);
});

test('NOTES_MERGE asks for 16000 tokens and carries the part results, not a transcript', async () => {
  const sw = createServiceWorker('{"title":"t","overview":"o","chapters":[],"keyPoints":[],"glossary":[],"tags":[]}');
  const reply = await sw.send({
    type: 'NOTES_MERGE',
    payload: {
      videoTitle: 'Video', author: 'Channel', duration: 3600, targetLang: '简体中文',
      parts: [{
        index: 0, start: 0, end: 1200,
        chapters: [{ start: 0, title: 'opening', summary: 'the part summary' }],
        keyPoints: ['a takeaway of the first part'], glossary: [],
      }],
    },
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  const body = sw.requests[0].body;
  assert.equal(body.max_tokens, 16000);
  const prompt = body.messages.map((m) => m.content).join('\n');
  assert.ok(prompt.includes('a takeaway of the first part'), 'the part results must be in the prompt');
  assert.ok(prompt.includes('opening'), 'the part chapters must be in the prompt');
  assert.equal(prompt.includes('Transcript (timestamped)'), false);
  assert.equal(/\[\d+:\d\d\]/.test(prompt), false, 'no timestamped transcript lines');
});
