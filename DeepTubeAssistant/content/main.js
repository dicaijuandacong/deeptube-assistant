/**
 * DeepTube Assistant — orchestrator: wires panel actions to caption fetching,
 * AI calls (via service worker), caching, exports and the subtitle overlay.
 */
"use strict";
window.DTA = window.DTA || {};
(() => {
  const BATCH = 18;        // subtitle lines per AI request
  const CONCURRENCY = 4;   // parallel AI requests
  const state = {
    videoId: null, info: null, segs: [], trans: null,
    transMissing: 0, notes: null,
    trackName: "", trackLang: "", busy: {}, cacheRecord: null, sourceReady: false,
    initialized: false,
  };
  const CACHE_LIMIT = 50;
  // How many records survive a quota cleanup: the newest ones plus every
  // record that still owns an active job plus the CURRENT video. The floor
  // is 10, not 5: a cleanup must not throw away half of the user's cache
  // to save a single write.
  const QUOTA_KEEP_LIMIT = 10;
  // The notes pipeline writes a different note format than the old single
  // request did — the version keeps the old notes from being restored.
  const NOTES_PROMPT_VERSION = "notes-v3";
  const STALE_OPERATION = "STALE_OPERATION";
  let navGeneration = 0;
  let operationSeq = 0;
  // The partly-translated notice is toasted once per video visit: the cache
  // read may restore the same video twice, and the user must not be told twice.
  let missingNoticeShown = false;
  const INSTANCE_ID = globalThis.crypto?.randomUUID?.() ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const LANG_PREFIX = { "简体中文": "zh", "繁體中文": "zh", English: "en", 日本語: "ja", 한국어: "ko" };
  const cjkRatio = (s) =>
    ((s || "").match(/[一-鿿]/g) || []).length / Math.max(1, (s || "").length);

  /** Foreign-language video -> auto-translate; already-target-language -> skip. */
  function needsAutoTranslate() {
    const target = LANG_PREFIX[cfg.targetLang] || "zh";
    const src = (state.trackLang || "").split("-")[0];
    if (src) return src !== target;
    const sample = state.segs.slice(0, 8).map((s) => s.text).join("");
    if (target === "zh" && cjkRatio(sample) > 0.25) return false;
    return true;
  }
  let cfg = { targetLang: "简体中文" };
  let videoEl = null;
  let active = true;
  const onlyNoCaptions = () => cfg.onlyNoCaptions === true;
  const hasCaptionTracks = () => Boolean(state.info?.captionTracks?.length);
  const cacheKey = () => `dta:${state.videoId}`;
  const currentModel = () => cfg.model || "deepseek-flash";
  const collectCacheRecords = (all) => Object.fromEntries(
    Object.entries(all || {}).filter(([key, value]) =>
      key.startsWith("dta:") && value && typeof value === "object" && !Array.isArray(value))
  );
  const activeCacheIds = (records) => {
    const ids = new Set(Object.entries(records)
      .filter(([, record]) => record.activeJob)
      .map(([key]) => key));
    if (state.busy.asr && state.videoId) ids.add(cacheKey());
    return ids;
  };
  const isVideoCurrent = (generation, videoId) => active &&
    generation === navGeneration && state.videoId === videoId && DTA.getVideoId() === videoId;

  /** Capture every input whose later mutation could falsify a cache fingerprint. */
  function makeContext() {
    const segments = state.segs;
    return Object.freeze({
      id: `${INSTANCE_ID}:${++operationSeq}`, generation: navGeneration,
      videoId: state.videoId, key: cacheKey(), segments,
      sourceHash: DTA.cache.makeSourceHash(segments),
      sourceStatus: state.sourceReady ? "done" : "missing",
      targetLang: cfg.targetLang, model: currentModel(), asrModel: cfg.asrModel || "",
      // The engine that produced the source ("" when the source is not a
      // transcription). It is part of the source fingerprint: a cloud
      // transcription must never be stored as a local one.
      asrProvider: "",
      trackName: state.trackName, trackLang: state.trackLang,
      title: state.info?.title || "", author: state.info?.author || "",
      duration: state.info?.duration || 0, trans: state.trans,
    });
  }
  /**
   * Is the operation still allowed to write?
   *
   * The video and its source must not have changed. The AI operations
   * additionally compare the language and the model they were started
   * with: a change of either means the result belongs to a DIFFERENT
   * fingerprint. Every OTHER setting (the master switch, "only no
   * captions", the poll interval, ...) must NOT abort a paid operation —
   * it does not change what is being translated.
   */
  function contextCurrent(ctx, aiContext = false) {
    if (!isVideoCurrent(ctx.generation, ctx.videoId)) return false;
    if (state.segs !== ctx.segments ||
        DTA.cache.makeSourceHash(state.segs) !== ctx.sourceHash) return false;
    if (aiContext && (cfg.targetLang !== ctx.targetLang || currentModel() !== ctx.model)) return false;
    return true;
  }
  const withCacheLock = (work) => navigator.locks?.request
    ? navigator.locks.request("dta-cache-repository-v2", { mode: "exclusive" }, work)
    : work();
  /**
   * The source of the cache record.
   *
   * `asrProvider` says which engine really produced the transcript ("" when
   * the source is not a transcription). The engine is part of the record: a
   * cloud transcription stored as a local one would show the user the wrong
   * engine and the wrong price.
   */
  function sourceFromContext(ctx) {
    const isAsr = Boolean(ctx.asrProvider);
    return {
      kind: isAsr ? "asr" : "youtube", trackLang: ctx.trackLang, trackName: ctx.trackName,
      provider: isAsr ? ctx.asrProvider : "youtube", model: isAsr ? ctx.asrModel : "",
      segments: ctx.segments, sourceHash: ctx.sourceHash, status: ctx.sourceStatus,
    };
  }
  function baseCacheRecord(ctx) {
    const record = DTA.cache.migrateLegacy(ctx.videoId, {});
    record.title = ctx.title;
    record.source = sourceFromContext(ctx);
    return record;
  }
  /**
   * Does the writer own the stored job?
   *
   * Two proofs are accepted, and either one is enough:
   *   - the OWNER id matches: the same operation (its id is unique per
   *     operation), e.g. the marker write that replaces the client generated
   *     job id with the one the service answered with;
   *   - the JOB id matches: the same job, possibly in another page load
   *     (a reload resumes the job under a new operation id).
   * A writer that proves neither owns nothing and may not touch the marker.
   */
  function jobMatches(job, owner) {
    if (!job || !owner) return false;
    if (job.jobId && owner.jobId && job.jobId === owner.jobId) return true;
    return Boolean(job.ownerId && owner.id && job.ownerId === owner.id);
  }
  const sameRecordVersion = (a, b) => a && b &&
    a.updatedAt === b.updatedAt && a.lastAccessedAt === b.lastAccessedAt;

  /**
   * Patch the latest stored record inside a cross-tab lock. Patches without an
   * activeJob field never clear a job; clears must prove job ownership. Before
   * removal, storage is read again and changed/newly-active records are kept.
   */
  async function writeCacheRecord(ctx, patch = null, options = {}) {
    const { jobOwner = null, aiContext = false, pruneOnly = false, migration = false, dropKey = false } = options;
    if (!contextCurrent(ctx, aiContext)) return { written: false, stale: true };
    return withCacheLock(async () => {
      if (!contextCurrent(ctx, aiContext)) return { written: false, stale: true };
      const records = collectCacheRecords(await DTA.store.get(null));
      if (!contextCurrent(ctx, aiContext)) return { written: false, stale: true };
      let merged = null;
      const latest = records[ctx.key]?.schemaVersion === DTA.cache.SCHEMA_VERSION
        ? records[ctx.key] : null;
      const migrationSkipped = migration && Boolean(latest);
      if (dropKey) {
        // Forced removal of a defective record (quality gate): the entry is
        // not merely over the limit, it must never be served again. Removal
        // happens inside the same lock as every other write.
        if (!contextCurrent(ctx, aiContext)) return { written: false, stale: true };
        await chrome.storage.local.remove([ctx.key]);
        delete records[ctx.key];
        return { written: false, acquired: true, dropped: true };
      }
      if (!pruneOnly) {
        // If another writer already converted this key to schema 2, its
        // newer source/derivatives win; apply the migration only to a legacy
        // record that is still present at lock time.
        const changes = migrationSkipped ? {} : (patch || {});
        merged = latest || baseCacheRecord(ctx);
        const hasActivePatch = Object.prototype.hasOwnProperty.call(changes, "activeJob");
        if (hasActivePatch && latest?.activeJob && !jobMatches(latest.activeJob, jobOwner)) {
          // A stale writer can update its exact source/derivative, but cannot
          // acquire or clear another tab's job.
          if (changes.activeJob !== null) {
            return { written: false, acquired: false, record: latest };
          }
          const hasOtherChanges = Object.keys(changes).some((key) => key !== "activeJob");
          if (!hasOtherChanges) return { written: false, acquired: false, record: latest };
        }
        // A note entry with the value null is a deletion (an old prompt
        // version is dropped); every other entry is merged.
        const notes = { ...merged.notes };
        for (const [key, value] of Object.entries(changes.notes || {})) {
          if (value === null) delete notes[key];
          else notes[key] = value;
        }
        merged = {
          ...merged,
          ...changes,
          translations: { ...merged.translations, ...changes.translations },
          notes,
        };
        if (hasActivePatch && latest?.activeJob && !jobMatches(latest.activeJob, jobOwner)) {
          merged.activeJob = latest.activeJob;
        }
        merged.updatedAt = Date.now();
        merged.lastAccessedAt = Date.now();
        records[ctx.key] = merged;
      }
      const pruned = DTA.cache.prune(records, activeCacheIds(records), CACHE_LIMIT);
      if (!contextCurrent(ctx, aiContext)) return { written: false, stale: true };
      let written = false;
      if (merged && pruned[ctx.key]) {
        await DTA.store.set({ [ctx.key]: pruned[ctx.key] });
        written = true;
      }
      if (!contextCurrent(ctx, aiContext)) return { written, stale: true, acquired: true };
      const candidates = Object.keys(records).filter((key) => !pruned[key]);
      if (candidates.length) {
        const latestRecords = collectCacheRecords(await DTA.store.get(null));
        if (!contextCurrent(ctx, aiContext)) return { written, stale: true, acquired: true };
        const latestActive = activeCacheIds(latestRecords);
        const removable = candidates.filter((key) =>
          latestRecords[key] && !latestActive.has(key) &&
          sameRecordVersion(latestRecords[key], records[key]));
        if (removable.length) {
          if (!contextCurrent(ctx, aiContext)) return { written, stale: true, acquired: true };
          await chrome.storage.local.remove(removable);
        }
      }
      if (contextCurrent(ctx, aiContext) && merged && written) state.cacheRecord = merged;
      return { written, acquired: true, record: merged, migrationSkipped };
    });
  }

  /** Restore source immediately; derivatives must match the active fingerprints. */
  function restoreCacheRecord(record) {
    const source = record?.source;
    const validEmpty = source?.status === "done" && source?.segments?.length === 0;
    if (!Array.isArray(source?.segments) || (!source.segments.length && !validEmpty)) return false;
    const sourceHash = DTA.cache.makeSourceHash(source.segments);
    state.segs = source.segments;
    state.sourceReady = true;
    state.trackName = source.trackName || "";
    state.trackLang = source.trackLang || "";
    const translated = record.translations?.[
      DTA.cache.translationKey(cfg.targetLang, currentModel(), sourceHash)
    ];
    state.trans = translated?.complete === true && Array.isArray(translated?.segments) &&
      translated.segments.length === state.segs.length ? translated.segments : null;
    // A partly translated result is restored as a full cache hit — the user
    // is not re-billed for the lines that WERE translated — but the number
    // of lines that are still in the original language is surfaced, so the
    // fact is not lost on the next visit.
    state.transMissing = state.trans !== null
      ? Math.max(0, Number(translated?.missingCount || 0)) : 0;
    const noted = record.notes?.[DTA.cache.noteKey(
      cfg.targetLang, currentModel(), sourceHash, NOTES_PROMPT_VERSION
    )];
    state.notes = noted?.data || null;
    DTA.panel.setVideoMeta(state.info?.title || record.title || "", `${state.trackName} · 缓存`);
    DTA.panel.setSegments(state.segs, state.trans);
    if (state.notes) DTA.panel.renderNotes(state.notes);
    const restored = `已恢复缓存：${state.segs.length} 条字幕` +
      (state.transMissing ? `（其中 ${state.transMissing} 条未翻译）` : "");
    DTA.panel.setStatus("subs", restored);
    // The status line shows one thing at a time and is reused by the next
    // step, so a partly translated cache is toasted as well — otherwise
    // the count disappears before the user reads it. Once per video visit:
    // the cache read may restore the same video twice (before and after a
    // concurrent write), and the user must not be told twice.
    if (state.transMissing && !missingNoticeShown) {
      DTA.toast(restored);
      missingNoticeShown = true;
    }
    DTA.subs.attach(DTA.findVideoEl(), state.segs, state.trans);
    return true;
  }

  /** This read (including migration) must finish before any videoInfo RPC. */
  async function readCache(videoId, generation) {
    const key = `dta:${videoId}`;
    const records = collectCacheRecords(await DTA.store.get(null));
    if (!isVideoCurrent(generation, videoId)) return null;
    let record = records[key];
    let migrated = false;
    if (record && (!record.schemaVersion || record.schemaVersion < DTA.cache.SCHEMA_VERSION)) {
      record = DTA.cache.migrateLegacy(videoId, record);
      migrated = true;
    }
    if (record?.schemaVersion !== DTA.cache.SCHEMA_VERSION) {
      state.cacheRecord = null;
      await writeCacheRecord(makeContext(), null, { pruneOnly: true });
      return isVideoCurrent(generation, videoId) ? null : null;
    }
    // Quality gate: transcripts cached by old pipeline versions (giant
    // unpunctuated blocks from the pre-word-timestamp era) are dropped so the
    // chain re-fetches the video with the current pipeline instead of
    // re-serving a broken experience forever.
    if (DTA.cacheQuality?.check(record?.source)) {
      state.cacheRecord = null;
      await writeCacheRecord(makeContext(), null, { dropKey: true });
      return null;
    }
    record.lastAccessedAt = Date.now();
    state.cacheRecord = record;
    restoreCacheRecord(record);
    const patch = migrated ? {
      title: record.title,
      source: record.source,
      translations: record.translations,
      notes: record.notes,
    } : {};
    const result = await writeCacheRecord(makeContext(), patch, { migration: migrated });
    if (!isVideoCurrent(generation, videoId)) return null;
    const latest = result.record || record;
    if (result.migrationSkipped ||
        (Array.isArray(latest.source?.segments) &&
          DTA.cache.makeSourceHash(latest.source.segments) !== DTA.cache.makeSourceHash(state.segs))) {
      state.cacheRecord = latest;
      restoreCacheRecord(latest);
    }
    return latest;
  }
  /**
   * The storage BYTE quota — the only failure that deserves a cleanup.
   *
   * Chrome reports it as "QUOTA_BYTES quota exceeded" or
   * "QUOTA_BYTES_PER_ITEM quota exceeded": the cache does not fit any
   * more, so records have to go. Some builds also carry a machine-readable
   * code on the error; when one is present it is checked first.
   *
   * Chrome's write-RATE limits — "MAX_WRITE_OPERATIONS_PER_MINUTE quota
   * exceeded" and the like — are NOT the byte quota: the cache fits, the
   * extension is simply writing too fast. They still say "quota", so a
   * loose match would run the cleanup on them, and the cleanup destroys
   * every record beyond QUOTA_KEEP_LIMIT — all but 10 of a full cache of
   * 50, sources, translations and notes alike. A throttle is therefore a
   * plain write failure: reported, never pruned. No immediate retry is
   * attempted either (the throttle outlives it); the next write tries again.
   *
   * LIMITATION: this is still a text match. Chrome documents no error
   * CODE for either case, so a different failure that happens to mention
   * QUOTA_BYTES would be mistaken for the byte quota.
   */
  const BYTE_QUOTA = /QUOTA_BYTES/;
  const isByteQuotaError = (e) => {
    if (!e) return false;
    const code = String((e.code ?? e.errorCode ?? e.reason) || "");
    if (BYTE_QUOTA.test(code)) return true;
    return BYTE_QUOTA.test(String(e.message || ""));
  };

  /**
   * A cache failure the user can see. A cache that quietly disappears is
   * worse than a visible error.
   */
  function reportCacheError(message, error) {
    const text = message + (error && error.message ? "：" + error.message : "");
    DTA.panel.setStatus("subs", text, true);
    DTA.toast(text);
  }

  /**
   * Drop the inactive old records and return how many were dropped.
   *
   * Every record that still owns an active job is kept — and so is the
   * CURRENT video: its record still owns its notes and its other
   * translations, and the retry after a quota failure writes into that
   * record. Pruning it would replace it with a fresh one and lose them.
   *
   * The cleanup runs INSIDE the cache lock and re-reads the storage
   * before it removes anything: a record that another tab has just written
   * (or that has just become active) must never be deleted. A translation
   * carries no activeJob marker, so an in-flight translation in another tab
   * is only protected by this re-read.
   */
  async function pruneInactiveRecords() {
    return withCacheLock(async () => {
      const records = collectCacheRecords(await DTA.store.get(null));
      const keepIds = activeCacheIds(records);
      const current = state.videoId ? cacheKey() : null;
      if (current && records[current]) keepIds.add(current);
      const keep = DTA.cache.prune(records, keepIds, QUOTA_KEEP_LIMIT);
      const candidates = Object.keys(records).filter((key) => !keep[key]);
      if (!candidates.length) return 0;
      // Re-read: a record that changed (or became active) since the first
      // read belongs to another writer and must survive.
      const latest = collectCacheRecords(await DTA.store.get(null));
      const latestActive = activeCacheIds(latest);
      const removable = candidates.filter((key) =>
        latest[key] && !latestActive.has(key) &&
        sameRecordVersion(latest[key], records[key]));
      if (removable.length) await chrome.storage.local.remove(removable);
      return removable.length;
    });
  }

  /**
   * A cache write that never fails silently.
   *
   * A byte-quota failure is not a lost cache: the inactive old records are
   * dropped and the write is tried exactly once more. If that fails too,
   * the user is told. Any other failure — a write-rate throttle included —
   * is reported and the write is not retried: there is nothing to clean up
   * and an immediate retry would hit the same wall.
   *
   * The result always carries:
   *   - `failed` — true when the write did NOT go through. The caller has
   *     to re-assert it AFTER its own success message: the status line
   *     shows one thing at a time, and a success message written after an
   *     error message used to erase it.
   *   - `pruned` — how many records the cleanup dropped, so the user can
   *     be told what was thrown away.
   */
  async function safeCacheWrite(write) {
    try {
      const result = await write();
      return { ...(result || {}), failed: false, pruned: 0 };
    } catch (e) {
      if (!isByteQuotaError(e)) {
        console.warn("[DTA] cache write failed", e);
        reportCacheError("缓存写入失败", e);
        return { written: false, failed: true, error: e, pruned: 0 };
      }
      console.warn("[DTA] cache write hit the storage quota, pruning", e);
      let pruned = 0;
      try {
        pruned = await pruneInactiveRecords();
      } catch (pruneError) {
        console.warn("[DTA] cache prune failed", pruneError);
      }
      try {
        const result = await write();
        const text = pruned
          ? `存储空间不足：已清理 ${pruned} 条旧缓存后重试成功`
          : "存储空间不足：重试成功（没有可清理的旧缓存）";
        DTA.panel.setStatus("subs", text);
        DTA.toast(text);
        return { ...(result || {}), failed: false, pruned };
      } catch (e2) {
        console.warn("[DTA] cache write failed after the quota prune", e2);
        reportCacheError("存储空间不足：缓存未能保存", e2);
        return { written: false, failed: true, error: e2, pruned };
      }
    }
  }
  /**
   * The storage caveats of a finished operation, for its FINAL status.
   *
   * The status line shows one thing at a time, so the error a failed save
   * sets is erased by the success message that follows it. Every path that
   * saves (translate, transcribe, notes) therefore appends its caveats to
   * its own success message — and carries the error class when the save
   * failed, so the failure is the last thing the user reads.
   */
  const cacheCaveats = (saved) => {
    const parts = [];
    if (saved && saved.pruned) parts.push(`已清理 ${saved.pruned} 条旧缓存`);
    if (saved && saved.failed) parts.push("缓存未保存");
    return {
      text: parts.length ? `（${parts.join("，")}）` : "",
      isError: Boolean(saved && saved.failed),
    };
  };
  const saveSource = (ctx, clearJobOwner = null) => safeCacheWrite(() => writeCacheRecord(
    ctx,
    { title: ctx.title, source: sourceFromContext(ctx),
      ...(clearJobOwner ? { activeJob: null } : {}) },
    { jobOwner: clearJobOwner }
  ));
  const translationPatchKey = (ctx) =>
    DTA.cache.translationKey(ctx.targetLang, ctx.model, ctx.sourceHash);
  /**
   * Store a translation. `missingCount` says how many lines are still in
   * the original language; it is kept next to the segments so the fact
   * survives the next visit (the record stays `complete`, so the user is
   * not re-billed for the lines that WERE translated).
   *
   * `aiContext: false` stores the result under the fingerprint of the
   * operation even when the language or the model changed meanwhile: the
   * paid batches are kept under the OLD fingerprint instead of being
   * thrown away.
   */
  const saveTranslation = (ctx, segments, complete, missingCount = 0, options = {}) =>
    safeCacheWrite(() => writeCacheRecord(ctx, {
      translations: {
        [translationPatchKey(ctx)]: { segments, complete, missingCount, updatedAt: Date.now() },
      },
    }, { aiContext: options.aiContext !== false }));
  const noteFingerprint = (ctx) =>
    DTA.cache.noteKey(ctx.targetLang, ctx.model, ctx.sourceHash, NOTES_PROMPT_VERSION);
  /**
   * Store the note and its part checkpoints under the note fingerprint.
   * `data` stays the last finished note until the merge delivers a new one,
   * so an interrupted run never throws a good note away. The notes of an
   * older prompt version (the same language, model and source) are dropped
   * on the way — they are not the current format any more.
   */
  const saveNoteState = (ctx, data, checkpoints) => {
    const key = noteFingerprint(ctx);
    const notes = {
      [key]: {
        data: data || null,
        checkpoints: checkpoints || [],
        updatedAt: Date.now(),
      },
    };
    const prefix = `${ctx.targetLang}|${ctx.model}|${ctx.sourceHash}|`;
    for (const stored of Object.keys(state.cacheRecord?.notes || {})) {
      if (stored !== key && stored.startsWith(prefix)) notes[stored] = null;  // null deletes
    }
    return safeCacheWrite(() => writeCacheRecord(ctx, { notes }, { aiContext: true }));
  };
  /** Replace the checkpoint of one part, keep the order by part index. */
  const upsertCheckpoint = (checkpoints, checkpoint) => {
    const next = checkpoints.filter((cp) => cp && cp.index !== checkpoint.index);
    next.push({
      index: checkpoint.index,
      total: checkpoint.total,
      start: checkpoint.start,
      end: checkpoint.end,
      notes: checkpoint.notes,
    });
    return next.sort((a, b) => a.index - b.index);
  };
  const setActiveJob = (ctx, activeJob, owner) => safeCacheWrite(() => writeCacheRecord(
    ctx,
    { activeJob: activeJob ? { ...activeJob, ownerId: owner.id } : null },
    { jobOwner: owner }
  ));

  /**
   * After navigation, a started ASR job still needs reconciliation on its OLD
   * key: a returned jobId becomes resumable; a not-yet-submitted pending marker
   * is cleared. This path only patches that owned job and never touches the
   * newly active video or any source/derivative.
   */
  async function reconcileAbortedJob(ctx, owner, clearJob = false) {
    try {
      return await withCacheLock(async () => {
        const records = collectCacheRecords(await DTA.store.get(null));
        const latest = records[ctx.key]?.schemaVersion === DTA.cache.SCHEMA_VERSION
          ? records[ctx.key] : null;
        if (!latest || !jobMatches(latest.activeJob, owner)) return false;
        const activeJob = !clearJob && owner.jobId ? {
          ...latest.activeJob, kind: "asr", jobId: owner.jobId,
          ownerId: latest.activeJob.ownerId || owner.id,
        } : null;
        await DTA.store.set({ [ctx.key]: { ...latest, activeJob, updatedAt: Date.now() } });
        return true;
      });
    } catch (e) {
      console.warn("[DTA] aborted ASR job reconciliation failed", e);
      return false;
    }
  }

  /* ---------------- ASR controller (the remote half of an ASR job) ----- */

  /** The interval between two job polls (ms). */
  const pollIntervalMs = () => (Number(cfg.asrPollMs) > 0 ? Number(cfg.asrPollMs) : 2500);

  /**
   * The engine that REALLY produced a transcript.
   *
   * The service reports the job's `provider` and `mode`: a cloud job names
   * its provider ("groq", "siliconflow", "openai") and its mode is "cloud",
   * a local GPU job has no provider and its mode is "local". The UI and the
   * cache must show the engine that was used — a cloud transcription that
   * is labelled "本地转写" misinforms the user about what ran and what it
   * cost.
   */
  const asrEngine = (poll) => {
    const provider = String((poll && poll.provider) || "").trim();
    const mode = String((poll && poll.mode) || "").trim();
    // A configured cloud provider without a key still runs on the local GPU:
    // the service echoes that provider with mode "local". `mode` is the engine
    // that REALLY ran and wins; only a poll without a mode (an older service)
    // falls back to reading the provider name.
    const namedCloud = Boolean(provider) && provider !== "local" && provider !== "faster-whisper";
    const cloud = mode ? mode === "cloud" : namedCloud;
    if (!cloud) {
      return {
        cloud: false, provider: "faster-whisper",
        label: "本地转写", name: "本地转写 (faster-whisper GPU)",
        failureLabel: "本地转写",
        // The cloud engine the user selected that did NOT run (no key).
        skippedCloud: mode && namedCloud ? provider : "",
      };
    }
    return {
      cloud: true, provider: provider || "cloud",
      label: `云端转写 (${provider || "cloud"})`, name: `云端转写 (${provider || "cloud"})`,
      failureLabel: "云端转写",
    };
  };
  /** The engine of the job that is running (for the failure message). */
  let lastAsrEngine = null;
  let partialShownCount = 0;

  DTA.asr.configure({
    bg: (message) => DTA.bg(message),
    pollIntervalMs: () => pollIntervalMs(),
    isLive: () => active,
    onProgress: (poll) => {
      const engine = asrEngine(poll);
      lastAsrEngine = engine;
      DTA.panel.setStatus(
        "subs",
        `${engine.label} ${poll.status === "downloading" ? "· 下载音轨" : ""}` +
        `${poll.status === "transcribing" ? (engine.cloud ? "· 云端转写" : "· GPU 转写") : ""} ` +
        `${poll.progress || 0}% — ${poll.message || ""}`
      );
      // Provisional subtitles: finished chunks are shown while the rest is
      // still transcribing — a long video starts reading in seconds. The
      // final pass replaces these with the re-segmented lines.
      const partial = poll?.partialSegments;
      if (!state.sourceReady && Array.isArray(partial) &&
          partial.length > partialShownCount) {
        partialShownCount = partial.length;
        DTA.panel.setSegments(partial, null);
        DTA.subs.attach(DTA.findVideoEl(), partial, null);
      }
    },
    onMissing: () => {
      // The service does not know the persisted job any more: offer a fresh
      // submission instead of polling a job that can never finish.
      DTA.panel.setStatus(
        "subs",
        "⚠ 转写任务已失效（服务已无此任务）→ 点「③ 无字幕？本地 GPU 转写」重新提交",
        true
      );
      DTA.toast("转写任务已失效：点「③ 无字幕？本地 GPU 转写」重新提交");
    },
  });

  /**
   * The cache side of one ASR operation. The context belongs to the
   * operation — a late write of a stale operation can therefore never land
   * in the cache record of another video.
   */
  function asrPersist(ctx) {
    return {
      save: (job, owner) => setActiveJob(ctx, job, owner),
      clear: async (job, owner) => {
        const result = await setActiveJob(ctx, null, owner);
        // The page moved on: the marker still has to go — on its own key.
        if (result && result.stale) await reconcileAbortedJob(ctx, owner, true);
        return result;
      },
    };
  }

  /* ---------------- init / navigation ---------------- */
  const init = async () => {
    const requestedVideoId = DTA.getVideoId();
    if (requestedVideoId && requestedVideoId === state.videoId && state.initialized) return;
    const generation = ++navGeneration;
    const nextCfg = { targetLang: "简体中文", ...(await DTA.store.get("cfg")).cfg };
    if (generation !== navGeneration || DTA.getVideoId() !== requestedVideoId) return;
    cfg = nextCfg;
    if (cfg.onlyNoCaptions === true && cfg.autoModeV3 !== 1) {
      cfg.onlyNoCaptions = false;
      cfg.autoModeV3 = 1;
      DTA.store.set({ cfg: { ...cfg } });
    }
    if (cfg.enabled === false) {
      active = false;
      state.initialized = false;
      DTA.panel.destroy();
      DTA.subs.setEnabled(false);
      return;
    }
    active = true;
    DTA.panel.mount();
    DTA.panel.onAction(onAction);
    DTA.panel.onSeek(seekTo);
    const vid = requestedVideoId;
    if (!vid || (vid === state.videoId && state.initialized)) return;
    // Master switch controls visibility: enabled always opens the right panel.
    // onlyNoCaptions controls automatic work, not whether the UI may appear.
    DTA.panel.open();
    Object.assign(state, {
      videoId: vid, info: null, segs: [], trans: null,
      transMissing: 0, notes: null,
      trackName: "", trackLang: "", cacheRecord: null, sourceReady: false, initialized: false,
      busy: {},
    });
    DTA.panel.setSegments([]);
    DTA.subs.attach(DTA.findVideoEl(), [], null);
    DTA.panel.setStatus("subs", "已切换视频，正在识别字幕…");
    if (typeof DTA.panel.dock === "function") DTA.panel.dock();
    missingNoticeShown = false;
    videoEl = DTA.findVideoEl();
    if (videoEl) videoEl.addEventListener("timeupdate", syncHighlight);
    // Cache-first is deliberate: videoInfo may lead to automatic ASR on a
    // no-caption video, so restore/migrate before making that RPC.
    let cached = null;
    try {
      cached = await readCache(vid, generation);
    } catch (e) {
      if (isVideoCurrent(generation, vid)) console.warn("[DTA] cache read failed", e);
    }
    if (!isVideoCurrent(generation, vid)) return;
    if (!state.sourceReady) DTA.panel.setVideoMeta("读取视频信息…", "");
    // A pending marker whose submission never happened (the page died in
    // that window) would block the video forever: a marker without a job id,
    // or one whose ASR_START never completed (`submitted: false`), that is
    // older than one poll interval is dead and gets dropped.
    const markerAge = Date.now() -
      (cached?.activeJob?.updatedAt || cached?.activeJob?.startedAt || 0);
    const deadMarker = cached?.activeJob?.kind === "asr" &&
      (!cached.activeJob.jobId || cached.activeJob.submitted === false) &&
      markerAge > pollIntervalMs();
    if (deadMarker && isVideoCurrent(generation, vid)) {
      const marker = cached.activeJob;
      await setActiveJob(makeContext(), null, { id: marker.ownerId, jobId: null });
      if (isVideoCurrent(generation, vid)) {
        cached = { ...cached, activeJob: null };
        DTA.panel.setStatus("subs", "已清理上一次未完成的任务标记 → 重新提交本地转写");
      }
    }
    try {
      const info = await DTA.rpc("videoInfo", {}, 6000);
      if (!isVideoCurrent(generation, vid)) return;
      state.info = info;
      DTA.panel.setVideoMeta(
        info.title || cached?.title || "",
        state.sourceReady ? `${state.trackName} · 缓存` : ""
      );
      if (info.captionTracks && info.captionTracks.length) {
        const defTrack = DTA.pickTrack(info.captionTracks, null, info.defaultTrackIndex);
        const defIdx = info.captionTracks.indexOf(defTrack);
        DTA.panel.setLanguages(info.captionTracks, null, defIdx);
      }
      // A pending job is resumed WHATEVER the video's caption tracks are: a job
      // the user started with the button on a captioned video has to survive
      // a refresh exactly like the automatic one does.
      const resumableJob = cached?.activeJob?.kind === "asr" && cached.activeJob.jobId;
      if (resumableJob && cfg.autoAsr !== false) {
        DTA.panel.open();
        DTA.panel.setStatus("subs", "恢复未完成的本地转写任务…");
        localAsr({
          silent: true, jobId: cached.activeJob.jobId,
          ownerId: cached.activeJob.ownerId,
        });
      } else if (info.captionTracks && info.captionTracks.length) {
        // A restored cache already shows the subtitles; "not auto-processing"
        // would describe a video whose list is on screen as not processed.
        if (onlyNoCaptions() && !state.sourceReady) {
          DTA.panel.setStatus("subs", "检测到有字幕轨：当前模式不自动处理；需要时可手动操作");
        }
      } else {
        DTA.panel.open();
        if (!state.sourceReady && cfg.autoLoad !== false && cfg.autoAsr !== false) {
          DTA.panel.setStatus("subs", "此视频无字幕轨 → 自动开始原声转写…");
          localAsr({ silent: true });
        } else if (!state.sourceReady) {
          DTA.panel.setStatus("subs", "此视频无字幕轨；自动处理已关闭");
        }
      }
    } catch (e) {
      if (!isVideoCurrent(generation, vid)) return;
      if (!state.sourceReady) {
        DTA.panel.setVideoMeta("（非播放页或播放器未就绪，刷新页面试试）", "");
      }
    }
    if (!isVideoCurrent(generation, vid)) return;
    // A cached source may have no derivative for the current target/model.
    if (state.segs.length && cfg.autoTranslate !== false && cfg.apiKey && !state.trans &&
        needsAutoTranslate() && !hasCaptionTracks()) {
      translateAll({ silent: true });
    }
    if (!state.sourceReady && cfg.autoLoad !== false &&
        (!onlyNoCaptions() || !hasCaptionTracks())) {
      loadCaptions({ silent: true }).then(() => {
        if (isVideoCurrent(generation, vid) &&
            cfg.autoTranslate !== false && cfg.apiKey &&
            state.segs.length && needsAutoTranslate() && !hasCaptionTracks()) {
          translateAll({ silent: true });
        }
      });
    }
    if (isVideoCurrent(generation, vid)) state.initialized = true;
  };

  /* ---------------- helpers ---------------- */
  const seekTo = (sec) => {
    const v = DTA.findVideoEl();
    if (!v) return;
    v.currentTime = Math.max(0, sec);
  };
  const syncHighlight = () => {
    if (!state.segs.length || !videoEl) return;
    const t = videoEl.currentTime;
    let ans = -1;
    for (let i = 0; i < state.segs.length; i++) {
      if (state.segs[i].start <= t) ans = i;
      else break;
    }
    DTA.panel.highlight(ans);
  };
  const busy = (name, on, token = null) => {
    state.busy[name] = on ? (token || true) : false;
    DTA.panel.setBusy(name, on);
  };
  const clearBusy = (name, token) => {
    if (state.busy[name] === token) busy(name, false);
  };

  /* ---------------- actions ---------------- */
  async function loadCaptions(opts = {}) {
    if (!active || state.busy.load) return;
    const silent = !!opts.silent;
    const ctx = makeContext();
    busy("load", true, ctx);
    DTA.panel.setStatus("subs", "正在获取字幕…");
    try {
      let info = state.info;
      if (!info) {
        info = await DTA.rpc("videoInfo", {}, 6000);
        if (!contextCurrent(ctx)) return;
        state.info = info;
      }
      if (!info?.captionTracks?.length) {
        if (cfg.autoAsr !== false && active) {
          DTA.panel.setStatus("subs", "未检测到字幕轨 → 直接开始原声转写…");
          return localAsr({ silent: true });
        }
        throw new Error("此视频没有字幕轨");
      }
      const pref = DTA.panel.getSelectedLanguage();
      const { segments, track } = await DTA.fetchSegments(info, pref);
      if (!contextCurrent(ctx)) return;
      // Garbage-track detection: YouTube sometimes auto-generates a caption
      // track in the WRONG language (e.g. Chinese audio -> "English (auto)"
      // captions that are gibberish). When the ONLY usable track is
      // auto-generated and its language obviously mismatches the video's
      // own title language, transcribe the audio instead of showing junk.
      const sample = segments.slice(0, 8).map((x) => x.text).join("");
      const titleText = info.title || ctx.title || "";
      const wrongLang = track.kind === "asr" && cjkRatio(titleText) > 0.2 && cjkRatio(sample) < 0.05;
      if (wrongLang && cfg.autoAsr !== false && active) {
        DTA.panel.setStatus("subs", "检测到字幕轨语言与原声不符（机翻坏轨）→ 自动转写原声…");
        return localAsr({ silent: true });
      }
      const grouped = DTA.groupSegments(segments);
      const resultCtx = Object.freeze({
        ...ctx, segments: grouped, sourceHash: DTA.cache.makeSourceHash(grouped),
        sourceStatus: "done", trackName: track.name, trackLang: track.lang || "",
        title: info.title || ctx.title,
      });
      state.segs = grouped;
      state.sourceReady = true;
      state.trans = null;
      state.transMissing = 0;
      state.notes = null;
      state.trackName = resultCtx.trackName;
      state.trackLang = resultCtx.trackLang;
      DTA.panel.setSegments(state.segs);
      DTA.panel.setVideoMeta(resultCtx.title, `${track.name}${track.kind === "asr" ? " (自动)" : ""}`);
      DTA.panel.setStatus("subs", `✓ ${state.segs.length} 条字幕已就绪，可翻译或生成笔记`);
      DTA.subs.attach(DTA.findVideoEl(), state.segs, null);
      await saveSource(resultCtx);
    } catch (e) {
      if (!isVideoCurrent(ctx.generation, ctx.videoId) || state.busy.load !== ctx) return;
      const noCaptions = e.message === "captions_unavailable" || e.message.includes("没有字幕轨");
      if (cfg.autoAsr !== false && noCaptions) {
        DTA.panel.setStatus("subs", "字幕拿不到 → 直接开始原声转写…");
        return localAsr({ silent: true });
      }
      DTA.panel.setStatus("subs", `获取失败：${e.message}`, true);
      if (!silent) DTA.toast(`字幕获取失败：${e.message}`);
    } finally {
      clearBusy("load", ctx);
    }
  }
  async function translateAll(opts = {}) {
    if (!active || state.busy.translate) return;
    const silent = !!opts.silent;
    if (!state.segs.length) {
      DTA.toast("请先获取字幕");
      return;
    }
    const ctx = makeContext();
    busy("translate", true, ctx);
    const total = ctx.segments.length;
    const batches = [];
    for (let i = 0; i < total; i += BATCH) {
      batches.push(ctx.segments.slice(i, i + BATCH).map((s, j) => ({ i: i + j, text: s.text })));
    }
    const trans = new Array(total).fill(null);
    let done = 0;
    let stopped = false;
    let missingCount = 0;
    let tokens = { in: 0, out: 0 };
    DTA.panel.setStatus("subs", `翻译中 0/${total}`);
    /**
     * The lines the model really answered. The service worker keeps the
     * original text of a skipped line in `data`, so the skipped indices
     * arrive in `missing` and the two are put back together here.
     */
    const producedItems = (r) => {
      const skipped = new Set(Array.isArray(r.missing) ? r.missing : []);
      return (r.data || []).filter((it) => !skipped.has(it.i));
    };
    /** Ask for the skipped lines — ONE request, nothing else in it. */
    const repairBatch = async (items) => {
      const r = await DTA.bg({
        type: "TRANSLATE",
        payload: { items, targetLang: ctx.targetLang, videoTitle: ctx.title },
      });
      if (!r.ok) return [];
      if (r.usage) {
        tokens.in += r.usage.prompt_tokens || 0;
        tokens.out += r.usage.completion_tokens || 0;
      }
      return producedItems(r);
    };
    const runBatch = async (batch) => {
      const r = await DTA.bg({
        type: "TRANSLATE",
        payload: { items: batch, targetLang: ctx.targetLang, videoTitle: ctx.title },
      });
      // The video (or its source) changed while the request was in flight:
      // the answer belongs to another operation and is dropped.
      if (!contextCurrent(ctx)) throw new Error(STALE_OPERATION);
      if (!r.ok) {
        // The SERVICE WORKER owns the retry policy: at most four attempts,
        // and a 400/401/403 is never asked again. A second retry here would
        // double every request — a 401 would cost two requests and a 429
        // eight — which is exactly the "re-bombing" the policy forbids.
        throw new Error(`批次失败：${r.error}`);
      }
      const produced = producedItems(r);
      // Merge by index. A line the model did not answer keeps its original
      // text — a blank answer is as good as no answer, and it must never
      // land in the subtitle as an empty line.
      const merged = DTA.translation.mergeByIndex(batch, produced);
      for (const it of merged.items) trans[it.i] = it.t;
      if (r.usage) {
        tokens.in += r.usage.prompt_tokens || 0;
        tokens.out += r.usage.completion_tokens || 0;
      }
      // The model skipped some lines: ask once more for exactly those.
      const skipped = merged.missing;
      if (skipped.length) {
        const repaired = await repairBatch(skipped.map((x) => ({ i: x.i, text: x.text })));
        if (!contextCurrent(ctx)) throw new Error(STALE_OPERATION);
        const repairedMerge = DTA.translation.mergeByIndex(skipped, repaired);
        for (const it of repairedMerge.items) trans[it.i] = it.t;
        // A line that is still missing keeps its original text.
        missingCount += repairedMerge.missing.length;
      }
      done += batch.length;
      // Another batch failed: the work of THIS batch is kept (it was paid
      // for), the operation stops here.
      if (stopped) return;
      // The language or the model changed while this batch was running: the
      // paid batches are kept (they are stored under the fingerprint of the
      // operation) and the operation stops here.
      if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
      DTA.panel.setStatus("subs", `翻译中 ${done}/${total}`);
    };
    /**
     * The lines that are still in the original language: the ones the model
     * skipped (and the repair did not answer) plus the ones whose batch
     * never ran.
     */
    const untranslatedCount = () => {
      const never = trans.reduce((count, t) => count + (t === null ? 1 : 0), 0);
      return missingCount + never;
    };
    /**
     * Store the PAID batches under the fingerprint of the operation (the
     * language and the model it was started with). Used when the
     * configuration changed while the operation was running: the work is not
     * thrown away, it is stored under the old fingerprint — the new
     * language/model gets its own translation, and only that one is redone.
     */
    const savePaidBatches = () => saveTranslation(
      ctx,
      trans.map((t, i) => t ?? ctx.segments[i].text),
      true,
      untranslatedCount(),
      { aiContext: false }
    );
    try {
      let cursor = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, batches.length) }, async () => {
        while (!stopped && contextCurrent(ctx, true) && cursor < batches.length) {
          const b = batches[cursor++];
          await runBatch(b);
        }
      });
      await Promise.all(workers);
      if (!contextCurrent(ctx)) return;
      if (!contextCurrent(ctx, true)) {
        // The language or the model changed while the batches were running:
        // the paid work is kept under the fingerprint of the operation.
        await savePaidBatches();
        return;
      }
      const translated = trans.map((t, i) => t ?? ctx.segments[i].text);
      const saved = await saveTranslation(ctx, translated, true, untranslatedCount());
      if (!contextCurrent(ctx, true)) return;
      state.trans = translated;
      state.transMissing = untranslatedCount();
      DTA.panel.setTranslations(state.trans);
      DTA.subs.setTranslations(state.trans);
      // The storage failure (if any) is re-asserted AFTER the success
      // message: the status line shows one thing at a time, and a success
      // message written after an error message used to erase it — the user
      // was told the translation succeeded while the cache was not saved.
      const caveats = cacheCaveats(saved);
      DTA.panel.setStatus(
        "subs",
        `✓ 翻译完成${state.transMissing ? `（${state.transMissing} 条未翻译，已保留原文）` : ""}` +
        `（tokens: in ${tokens.in} / out ${tokens.out}）` + caveats.text,
        caveats.isError
      );
    } catch (e) {
      stopped = true;
      if (e.message === STALE_OPERATION) {
        // The video (or its source) changed: nothing may be written.
        if (!contextCurrent(ctx)) return;
        // The language or the model changed: the paid batches are kept
        // under the fingerprint of the operation (the old language/model).
        await savePaidBatches();
        return;
      }
      if (!contextCurrent(ctx, true)) return;
      const missing = untranslatedCount();
      DTA.panel.setStatus(
        "subs",
        `${e.message}（已完成 ${done}/${total}，${missing} 条未翻译，已保留）`,
        true
      );
      if (!silent && done === 0) DTA.toast(`翻译失败：${e.message}`);
      if (done > 0 && done < total) {
        const partial = trans.map((t, i) => t ?? ctx.segments[i].text);
        // The partial translation is stored as a COMPLETE cache entry with
        // the number of lines that are still untranslated: the next visit
        // restores it and does not pay again for the lines that WERE
        // translated — the same policy the repair path uses.
        await saveTranslation(ctx, partial, true, missing);
        if (!contextCurrent(ctx, true)) return;
        state.trans = partial;
        state.transMissing = missing;
        DTA.panel.setTranslations(state.trans);
        DTA.subs.setTranslations(state.trans);
      }
    } finally {
      stopped = true;
      clearBusy("translate", ctx);
    }
  }

  /**
   * The canonical watch URL of the video.
   *
   * It is stable across reloads (unlike `location.href`, which carries the
   * playback position and whatever the page added). The service compares
   * the URL of a resumed job with the one of its checkpoint: a changing URL
   * would make the service start a NEW job and upload the already paid
   * chunks a second time.
   */
  const watchUrl = (videoId) => `https://www.youtube.com/watch?v=${videoId || ""}`;

  /** The service's message when a cloud job was interrupted by a restart. */
  const SERVICE_RESTART_MARK = "服务重启";

  /** No-caption videos: local yt-dlp + faster-whisper GPU pipeline. */
  async function localAsr(opts = {}) {
    if (!active || state.busy.asr) return;
    const silent = !!opts.silent;
    const ctx = makeContext();
    const persist = asrPersist(ctx);
    let resultCtx = ctx;
    let jobSettled = false;
    let jobFailed = false;
    // The job to continue after a service restart (the same job id).
    let restart = null;
    // A resume the service no longer knows: re-submit as a fresh job
    // instead of leaving the page stuck on the "starting" message forever.
    let restartFresh = false;
    // A resume that landed on an ERRORED job: drop the marker and submit
    // fresh once in the same visit (old failures must not haunt a video).
    let retryErrored = false;
    busy("asr", true, ctx);
    partialShownCount = 0; // a fresh operation shows every partial from now on
    DTA.panel.setStatus("subs", opts.jobId ? "恢复本地转写任务…" : "提交本地转写任务…");
    try {
      // Browser lane: ask the page world for a deciphered googlevideo audio
      // URL. The service then downloads from the CDN directly — the bot
      // wall never applies and no cookie jar can go stale. Best effort: a
      // missing capture simply falls back to the yt-dlp lane.
      let stream = null;
      let streamLane = "page";
      if (!opts.jobId) {
        // Retry once: the video may just be starting when the auto flow
        // fires — the player needs a moment before its first audio segment
        // request lands in the page-world capture.
        for (let attempt = 0; attempt < 2 && !stream?.ok; attempt += 1) {
          try {
            stream = await DTA.rpc("audioStream", {}, 4000);
          } catch (e) { break; /* no page world answer in time */ }
          if (!stream?.ok && attempt === 0) await new Promise((r) => setTimeout(r, 1500));
        }
        // Fallback lane: YouTube's media engine fetches segments inside a
        // WORKER (invisible to the page), but chrome.webRequest sees it —
        // the service worker holds every googlevideo URL of this tab. The
        // page world already told us WHICH itags are audio today.
        if (!stream?.ok) {
          try {
            const swAnswer = await DTA.bg({
              type: "GET_AUDIO_STREAM",
              payload: { audioItags: stream?.audioCandidates || stream?.audioItags || [] },
            });
            if (swAnswer?.ok) {
              stream = { ok: true, url: swAnswer.url, itag: swAnswer.itag, durationSec: 0 };
              streamLane = "sw";
            } else {
              // The SW lane also missed: fold its diagnosis into the panel
              // line and the service log, so the failure is never silent.
              if (!stream) stream = {};
              stream.seenItags = stream.seenItags || swAnswer?.seenItags || [];
              stream.reason = swAnswer?.reason || stream.reason || "";
            }
          } catch (e) { /* SW unreachable: stay on the yt-dlp lane */ }
        }
        // Lane transparency: the sub line says which download lane this
        // job takes — it doubles as the field diagnosis when the capture
        // has nothing (seenItags shows what the page actually streamed).
        DTA.panel.setVideoMeta(
          state.info?.title || "",
          stream?.ok
            ? `已捕获音频流（itag=${stream.itag}）→ CDN 直下`
            : `未捕获音频流${stream?.seenItags ? `（页面 itag: ${stream.seenItags.join(",") || "无"}）` : ""} → yt-dlp 通道`);
      }
      // Lane telemetry: when the capture failed, the page world tells us
      // WHY (which itags the page actually streamed vs which are audio) —
      // the service logs it, so a dead lane never fails silently again.
      const debugCapture = !opts.jobId && !(stream && stream.ok)
        ? (stream
          ? `${stream.reason || ""}|seen:${(stream.seenItags || []).join(",")}` +
            `|audio:${(stream.audioItags || []).join(",")}`
          : "rpc-timeout")
        : "";
      // The controller owns the remote job; the cache marker is written
      // through the per-operation adapter, so the Task 1 rules still apply.
      // A restart re-SUBMITS the same job id (the service adopts it and
      // resumes from its chunk checkpoints); everything else polls the job.
      const outcome = opts.restart
        ? await DTA.asr.start({
          url: watchUrl(ctx.videoId),
          videoId: ctx.videoId,
          ownerId: ctx.id,
          jobId: opts.jobId,
          title: ctx.title || state.info?.title || "",
          guard: () => contextCurrent(ctx),
          persist,
        })
        : opts.jobId
          ? await DTA.asr.resume(
            { jobId: opts.jobId, ownerId: opts.ownerId },
            { guard: () => contextCurrent(ctx), persist })
          : await DTA.asr.start({
            url: watchUrl(ctx.videoId),
            videoId: ctx.videoId,
            ownerId: ctx.id,
            title: ctx.title || state.info?.title || "",
            guard: () => contextCurrent(ctx),
            persist,
            debugCapture,
            ...(stream && stream.ok ? {
              audioUrl: stream.url,
              audioDuration: stream.durationSec || 0,
              audioItag: stream.itag || 0,
            } : {}),
          });
      if (outcome.outcome === "done") {
        const poll = outcome.poll;
        const grouped = DTA.groupSegments(poll.segments || []);
        const engine = asrEngine(poll);
        resultCtx = Object.freeze({
          ...ctx, segments: grouped, sourceHash: DTA.cache.makeSourceHash(grouped),
          sourceStatus: "done", trackName: engine.name, trackLang: "",
          asrProvider: engine.provider,
          title: poll.title || ctx.title, duration: poll.duration || ctx.duration,
        });
        if (!state.info) {
          state.info = {
            videoId: ctx.videoId, title: resultCtx.title, author: "",
            duration: resultCtx.duration, captionTracks: [],
          };
        } else if (!state.info.title && resultCtx.title) {
          state.info.title = resultCtx.title;
        }
        state.segs = grouped;
        state.sourceReady = true;
        state.trans = null;
        state.transMissing = 0;
        state.notes = null;
        state.trackName = resultCtx.trackName;
        state.trackLang = "";
        // Source completion and this owner's job clear are one storage patch,
        // including the valid empty-transcript case.
        const saved = await saveSource(resultCtx, outcome.owner);
        jobSettled = saved.written;
        if (!contextCurrent(resultCtx)) return;
        // Same rule as the translation path: a failed save is re-asserted
        // in the FINAL status, with the error class.
        const caveats = cacheCaveats(saved);
        // Say it out loud when the selected cloud engine did not run.
        const whyLocal = engine.skippedCloud
          ? `（未配置 ${engine.skippedCloud} 的 Key，实际使用本地 GPU）` : "";
        DTA.panel.setSegments(state.segs);
        DTA.panel.setVideoMeta(resultCtx.title, state.trackName);
        DTA.panel.setStatus(
          "subs",
          `✓ ${engine.label}完成${whyLocal}：${state.segs.length} 条（可翻译/生成笔记）` + caveats.text,
          caveats.isError
        );
        DTA.subs.attach(DTA.findVideoEl(), state.segs, null);
        if (state.segs.length && cfg.autoTranslate !== false && cfg.apiKey && needsAutoTranslate()) {
          translateAll({ silent: true });
        }
      } else if (outcome.outcome === "missing") {
        // The stale marker is already dropped by the controller. A resume
        // must not settle on the "starting" message forever: the service
        // forgot this job, so re-submit a FRESH one (new id) instead.
        jobSettled = true;
        restartFresh = Boolean(opts.jobId);
      } else if (outcome.outcome === "cancelled") {
        // The service cancelled the job (another tab, another client).
        jobSettled = true;
        DTA.panel.setStatus("subs", "本地转写已取消（任务在别处被取消）", true);
      } else if (outcome.outcome === "blocked") {
        // Another operation owns the marker: say it instead of waiting
        // silently for a job that will never start here.
        DTA.panel.setStatus(
          "subs",
          "本地转写任务已在别处启动（或上一次任务未完成）→ 稍后重试或刷新页面",
          true
        );
      } else if (outcome.outcome === "unmarked") {
        // The job runs, but its marker could not be written: a reload would
        // not be able to resume it.
        DTA.panel.setStatus(
          "subs",
          "本地转写任务已提交，但任务标记写入失败（刷新后无法恢复）",
          true
        );
      }
    } catch (e) {
      // A dead job (the service refused it or reported an error) must not be
      // resumed; a transient failure keeps the job alive.
      jobFailed = Boolean(e && e.asrJobFailed);
      const owner = DTA.asr.owner();
      // The service restarted in the middle of a cloud job: it lost the API
      // key of the job, but its chunk checkpoints are on disk. Re-submitting
      // the SAME job id resumes it and uploads only the chunks that are
      // still missing — a new job id would pay for every chunk again.
      const serviceRestart = jobFailed && !opts.restart &&
        String(e.message || "").includes(SERVICE_RESTART_MARK) &&
        Boolean(owner && owner.jobId);
      if (!contextCurrent(resultCtx) || state.busy.asr !== ctx) return;
      if (serviceRestart) {
        restart = { jobId: owner.jobId, ownerId: owner.id };
        DTA.panel.setStatus("subs", "转写服务已重启 → 用同一任务 id 续传（不会重复计费）");
      } else {
        const msg = String(e.message).includes("SERVICE_DOWN")
          ? "本地转写服务未运行（计划任务 DeepTubeASR / start_asr.bat）"
          : e.message;
        // The failure names the engine that really ran: a cloud failure is
        // not a "本地转写" failure.
        const engine = lastAsrEngine || { failureLabel: "本地转写" };
        DTA.panel.setStatus("subs", `${engine.failureLabel}失败：${msg}`, true);
        if (!silent) DTA.toast(`${engine.failureLabel}失败：${msg}`);
        // A RESUMED job that turned out to be errored is yesterday's news:
        // the marker is dropped below and ONE fresh submission is made in
        // this same visit. The retry itself carries no jobId, so it can
        // never loop — its own failure is merely displayed. Without this,
        // every video that errored during an outage stays broken forever:
        // each reopen resumes the old marker, shows the old error, and
        // today's working pipeline is never entered.
        retryErrored = Boolean(opts.jobId) && jobFailed && !restart;
      }
    } finally {
      try {
        const owner = DTA.asr.owner();
        if (!jobSettled && owner) {
          if (owner.jobId && (!jobFailed || restart)) {
            // Preserve a real remote job whenever its result was not settled,
            // even if the in-page context went stale or a marker write failed.
            // A job that waits for its restart keeps its marker too.
            await reconcileAbortedJob(ctx, owner);
          } else if (contextCurrent(resultCtx)) {
            await setActiveJob(resultCtx, null, owner);
          } else {
            await reconcileAbortedJob(ctx, owner, true);
          }
        }
      } finally {
        clearBusy("asr", ctx);
      }
    }
    if (restart) {
      // The marker survived: the SAME job continues at the service.
      await localAsr({ silent: true, restart: true, jobId: restart.jobId, ownerId: restart.ownerId });
    } else if (restartFresh) {
      // The service forgot the resumed job — start over with a new id.
      DTA.panel.setStatus("subs", "转写任务已丢失 → 重新提交…");
      await localAsr({ silent: true });
    } else if (retryErrored) {
      // The resumed job had FAILED (an outage-era marker): run today's
      // pipeline on it instead of re-showing the old error forever.
      DTA.panel.setStatus("subs", "上次转写失败 → 自动重新提交…");
      await localAsr({ silent: true });
    }
  }
  /**
   * One part of the transcript: the model only ever sees the ORIGINAL
   * language of this part (the translation is not doubled in) and the two
   * closing cues of the previous part as context.
   */
  async function requestNotesChunk(ctx, chunk) {
    if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
    DTA.panel.setStatus(
      "notes",
      `正在生成笔记（第 ${chunk.index + 1}/${chunk.total} 段）…`
    );
    const r = await DTA.bg({
      type: "NOTES_CHUNK",
      payload: {
        videoTitle: ctx.title,
        author: ctx.author,
        duration: ctx.duration,
        targetLang: ctx.targetLang,
        chunkIndex: chunk.index,
        chunkTotal: chunk.total,
        chunkStart: chunk.start,
        chunkEnd: chunk.end,
        transcript: DTA.fmt.transcriptText(chunk.segments),
        previousContext: DTA.fmt.transcriptText(chunk.context),
      },
    });
    if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  }

  /** The merge only sees the structured part results — never the transcript. */
  async function requestNotesMerge(ctx, parts) {
    if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
    DTA.panel.setStatus("notes", "正在汇总笔记…");
    const r = await DTA.bg({
      type: "NOTES_MERGE",
      payload: {
        videoTitle: ctx.title,
        author: ctx.author,
        duration: ctx.duration,
        targetLang: ctx.targetLang,
        parts: parts.map((part) => ({
          index: part.index,
          total: part.total,
          start: part.start,
          end: part.end,
          chapters: part.chapters || [],
          keyPoints: part.keyPoints || [],
          glossary: part.glossary || [],
        })),
      },
    });
    if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
    if (!r.ok) throw new Error(r.error);
    return r.data;
  }

  async function makeNotes() {
    if (!active || state.busy.notes) return;
    if (!state.segs.length) {
      DTA.toast("请先获取字幕");
      return;
    }
    const ctx = makeContext();
    busy("notes", true, ctx);
    // An interrupted run left its finished parts behind: they are reused
    // instead of being paid for twice.
    const stored = state.cacheRecord?.notes?.[noteFingerprint(ctx)] || null;
    // The note that belongs to THIS fingerprint — it stays in the cache
    // until the merge delivers a new one. (The note on screen may belong to
    // another model and must not be written under this fingerprint.)
    const previousNote = stored?.data || null;
    let checkpoints = (Array.isArray(stored?.checkpoints) ? stored.checkpoints : [])
      .filter((cp) => cp && Number.isInteger(cp.index) && cp.notes);
    // The resume starts at the first part that is still missing.
    const parts = DTA.notesPipeline.buildNotesChunks(ctx.segments);
    const doneParts = new Set(checkpoints.map((cp) => cp.index));
    const firstMissing = parts.findIndex((part) => !doneParts.has(part.index));
    const resumeAt = firstMissing === -1 ? parts.length : firstMissing + 1;
    DTA.panel.setStatus(
      "notes",
      checkpoints.length
        ? `正在生成笔记（从第 ${resumeAt} 段继续）…`
        : "正在生成笔记（分段处理中，长视频需要几分钟）…"
    );
    try {
      const notes = await DTA.notesPipeline.generateCompleteNotes({
        segments: ctx.segments,
        duration: ctx.duration,
        checkpoints,
        requestChunk: (chunk) => requestNotesChunk(ctx, chunk),
        requestMerge: (parts) => requestNotesMerge(ctx, parts),
        onCheckpoint: async (checkpoint) => {
          if (!contextCurrent(ctx, true)) throw new Error(STALE_OPERATION);
          checkpoints = upsertCheckpoint(checkpoints, checkpoint);
          await saveNoteState(ctx, previousNote, checkpoints);
        },
      });
      if (!contextCurrent(ctx, true)) return;
      const saved = await saveNoteState(ctx, notes, checkpoints);
      if (!contextCurrent(ctx, true)) return;
      state.notes = notes;
      DTA.panel.renderNotes(state.notes);
      // Same rule as the translation path. The failure is reported on the
      // subs tab by the save itself; the notes tab — where the user is
      // looking — has to carry it too, or the note reads as cached.
      const caveats = cacheCaveats(saved);
      DTA.panel.setStatus("notes", "✓ 笔记已生成（覆盖全片，含结尾）" + caveats.text, caveats.isError);
    } catch (e) {
      if (!contextCurrent(ctx, true)) return;
      DTA.panel.setStatus("notes", `生成失败：${e.message}`, true);
      DTA.toast(`笔记生成失败：${e.message}`);
    } finally {
      clearBusy("notes", ctx);
    }
  }

  /* ---------------- exports ---------------- */
  const base = () => DTA.sanitizeName(state.info?.title || state.videoId || "youtube");
  function onAction(action) {
    if (!active && action !== "close") return;
    if (["load", "asr", "translate", "notes", "immersive"].includes(action)) DTA.panel.open();
    switch (action) {
      case "close": return DTA.panel.close();
      case "toggle-panel": return DTA.panel.toggle();
      case "disable":
        return DTA.store.set({ cfg: { ...cfg, enabled: false } });
      case "load": return loadCaptions();
      case "asr": return localAsr();
      case "immersive":
        DTA.immersive.toggle().then((on) =>
          DTA.toast(on ? "页面双语翻译已开启（标题/简介/评论）" : "页面双语翻译已关闭"));
        return;
      case "translate": return translateAll();
      case "notes": return makeNotes();
      case "copyMd":
        if (!state.notes) return DTA.toast("请先生成笔记");
        navigator.clipboard
          .writeText(DTA.fmt.notesToMarkdown(state.notes, state.info))
          .then(() => DTA.toast("Markdown 已复制到剪贴板"));
        return;
      case "exp-md":
        if (!state.notes) return DTA.toast("请先生成笔记");
        return DTA.download(`${base()}.笔记.md`, DTA.fmt.notesToMarkdown(state.notes, state.info), "text/markdown");
      case "exp-srt":
        if (!state.segs.length) return DTA.toast("请先获取字幕");
        return DTA.download(`${base()}.srt`, DTA.fmt.toSrt(state.segs), "text/plain");
      case "exp-srt-bi":
        if (!state.trans) return DTA.toast("请先完成翻译");
        return DTA.download(`${base()}.双语.srt`, DTA.fmt.toSrt(state.segs, state.trans), "text/plain");
      case "exp-txt":
        if (!state.segs.length) return DTA.toast("请先获取字幕");
        return DTA.download(`${base()}.txt`, DTA.fmt.toTxt(state.segs, state.trans), "text/plain");
      case "open-opts":
        return window.open(chrome.runtime.getURL("options/options.html"));
      case "subs":
        DTA.subs.setEnabled(!DTA.subs.enabled);
        return DTA.toast(DTA.subs.enabled ? "视频浮层字幕已开启" : "视频浮层字幕已关闭");
      default:
        return DTA.toast(`未知操作：${action}`);
    }
  }

  /* ---------------- toolbar actions + global enable switch ---------------- */

  /**
   * The extension was switched off: the running ASR job is cancelled at the
   * service, the polling stops, the UI goes away and no new work is started.
   * The UI is torn down first, the cancel request goes out right after (it
   * must reach the service before the marker is dropped).
   */
  async function handleGlobalDisable() {
    const job = DTA.asr.currentJob();
    DTA.asr.stop();                       // no further poll may be scheduled
    active = false;                       // no new work from this point on
    navGeneration++;
    Object.assign(state, {
      videoId: null, initialized: false, sourceReady: false, busy: {}, cacheRecord: null,
    });
    DTA.panel.destroy();
    DTA.subs.setEnabled(false);
    if (DTA.immersive.enabled) DTA.immersive.toggle();
    if (job && job.jobId) {
      await Promise.race([
        DTA.asr.cancel(job.jobId).catch((e) => ({ ok: false, error: String(e.message) })),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "DTA_ACTION") {
      onAction(msg.action);
      sendResponse({ ok: true });
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.cfg) return;
    const wasActive = active;
    // A configuration change does NOT abort a running AI operation: only a
    // change of the language or of the model does (and even then the paid
    // batches are kept under the old fingerprint). A change of the master
    // switch, of "only no captions" or of the poll interval must not throw
    // away a translation that is already paid for.
    cfg = { targetLang: "简体中文", ...(changes.cfg.newValue || {}) };
    if (cfg.enabled === false) {
      handleGlobalDisable().catch((e) => console.warn("[DTA] disable failed", e));
      return;
    }
    if (!wasActive) {
      state.videoId = null;
      state.initialized = false;
      init();
    }
  });

  /* ---------------- boot (kept last: init references the consts above) --- */
  let navTimer = null;
  document.addEventListener("yt-navigate-finish", () => {
    clearTimeout(navTimer);
    navTimer = setTimeout(init, 800);
  });
  if (document.readyState !== "loading") init();
  else document.addEventListener("DOMContentLoaded", init);
})();
