"""Job registry, worker thread and the transcription pipeline.

Everything that *runs* an ASR job lives here: the in-memory job registry,
the durable job store, the worker thread, the cloud upload and the local GPU
fallback. The HTTP layer (`asr_http.py`) only reads this state, and
`asr_service.py` wires both together.

The job internals are **defined here**, so anything that changes their
behaviour (e.g. a test that patches `_post_transcription`) must patch this
module — `asr_service` only re-exports the names for convenience.

Standalone smoke check: ``python asr_worker.py`` prints the configuration
without touching the network.
"""
from __future__ import annotations

import ctypes
import glob
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

import requests

# Task 2: deterministic ffmpeg chunking for cloud ASR uploads.
# Task 3: bounded cloud retry, durable job checkpoints, cancellation.
if __package__:  # imported as a package (tests) — relative import is available
    from .asr_audio import merge_chunk_segments, merge_chunk_words, prepare_audio_chunks
    from .asr_cloud import CLOUD_ASR, parse_segments, parse_words, status_of, transcribe_chunk
    from .asr_jobs import JobCancelled, JobStore, redact
else:  # `python asr_service.py`: script dir is on sys.path; __package__ is ''
    from asr_audio import merge_chunk_segments, merge_chunk_words, prepare_audio_chunks
    from asr_cloud import CLOUD_ASR, parse_segments, parse_words, status_of, transcribe_chunk
    from asr_jobs import JobCancelled, JobStore, redact

MODEL_NAME = os.environ.get("DTA_ASR_MODEL", "turbo")
PROXY = os.environ.get("DTA_ASR_PROXY", "http://127.0.0.1:10809")
WORKDIR = os.path.join(tempfile.gettempdir(), "dt_asr")

#: Optional YouTube cookies for yt-dlp. YouTube walls anonymous datacenter
#: traffic ("Sign in to confirm you're not a bot"): with a logged-in cookie
#: jar the download passes. The jar is NEVER committed — runtime/ is
#: gitignored — and is read from disk per download, so a re-export is picked
#: up without a service restart.
COOKIES_FILE = os.environ.get("DTA_ASR_COOKIES") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "runtime", "youtube-cookies.txt")
if not os.path.isfile(COOKIES_FILE):
    COOKIES_FILE = None

# Cloud uploads are preprocessed/chunked by asr_audio: at most 15 minutes
# and 20 MB per chunk (24 kbps mono keeps a full 15-minute chunk ~2.7 MB).
CLOUD_MAX_SECONDS = 900
CLOUD_MAX_BYTES = 20_000_000

# Durable job checkpoints live OUTSIDE the extension directory: one
# <jobId>/job.json per job, below the service's temp work dir.
JOBS_ROOT = os.environ.get("DTA_ASR_JOBS_DIR", os.path.join(WORKDIR, "jobs"))
#: The downloaded media lives in its own sub directory, so the checkpoint
#: directory and the media directory can never overlap (a job's media is
#: deleted when it finishes).
MEDIA_ROOT = os.path.join(WORKDIR, "media")
_STORE = None

#: Finished jobs are dropped from the in-memory map after this long (their
#: durable checkpoint stays on disk — the store is the source of truth).
JOB_RETENTION_SECONDS = 6 * 3600

#: The in-memory job registry and the work queue.
JOBS = {}
JOB_QUEUE = queue.Queue()
#: Jobs that run OUTSIDE the GPU: cloud transcriptions are network-bound and
#: get their own lane, so they never queue behind a local GPU transcription.
CLOUD_QUEUE = queue.Queue()
#: How many cloud jobs may upload/wait on their provider at the same time.
CLOUD_WORKERS = 2
#: Guards the registry: a job must not be queued twice.
_JOB_LOCK = threading.RLock()
#: True while the GPU lane is inside process_job — the signal that queued
#: local jobs should download their audio in the background.
_WORKING = threading.Event()
_PREFETCH_LOCK = threading.Lock()
#: At most two yt-dlp downloads run ahead of the busy GPU (network only).
_PREFETCH_SEMAPHORE = threading.Semaphore(2)
#: How many cloud chunks upload at the same time per job.
UPLOAD_WORKERS = 3


def get_store():
    """Return the durable job store (created on first use)."""
    global _STORE
    if _STORE is None:
        _STORE = JobStore(JOBS_ROOT)
    return _STORE


def check_store_layout():
    """Fail fast when the checkpoint dir would live inside the media dir.

    The media of a finished job is deleted; a checkpoint stored below the
    media dir would be deleted with it.
    """
    media = os.path.abspath(MEDIA_ROOT)
    jobs = os.path.abspath(JOBS_ROOT)
    if jobs == media or jobs.startswith(media + os.sep):
        raise RuntimeError(
            f"DTA_ASR_JOBS_DIR ({jobs}) must not be inside the media dir ({media})"
        )
    return True


# ---------------------------------------------------------------------------
# CUDA DLL preload — REQUIRED before importing faster_whisper on Windows
# (CTranslate2 loads DLLs by name and ignores add_dll_directory alone).
# ---------------------------------------------------------------------------
def _preload_cuda_dlls():
    import site

    extra = []
    for sp in site.getsitepackages():
        for bin_dir in glob.glob(os.path.join(sp, "nvidia", "*", "bin")):
            os.add_dll_directory(bin_dir)
            extra.append(bin_dir)
    for bin_dir in extra:
        for dll in glob.glob(os.path.join(bin_dir, "*.dll")):
            try:
                ctypes.CDLL(dll)
            except OSError:
                pass
    return extra


_preload_cuda_dlls()

_MODEL = None
_MODEL_LOCK = threading.Lock()
_DEVICE = "cpu"
#: GPU protection: when no local job has touched the model for this long it
#: is unloaded and the (small) card's memory is given back to the system.
_MODEL_IDLE_SECONDS = 10 * 60
_LAST_LOCAL_ACTIVE = time.time()


def _note_local_activity():
    """A local job is using (or about to use) the GPU right now."""
    global _LAST_LOCAL_ACTIVE
    _LAST_LOCAL_ACTIVE = time.time()


def maybe_unload_model():
    """Free the GPU when the whisper model has been idle for a while.

    The card is small (6 GB) and shared with everything else the user runs;
    an unused model must not squat its memory. A running job blocks the
    unload, and the next local job simply loads the model again.
    """
    global _MODEL, _DEVICE
    with _MODEL_LOCK:
        if _MODEL is None or _WORKING.is_set():
            return False
        if time.time() - _LAST_LOCAL_ACTIVE < _MODEL_IDLE_SECONDS:
            return False
        _MODEL = None
        _DEVICE = "cpu"
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:  # noqa: BLE001 — releasing memory is best effort
            pass
        print("[asr] idle: whisper model unloaded, GPU memory released")
        return True


def get_model():
    global _MODEL, _DEVICE
    with _MODEL_LOCK:
        if _MODEL is not None:
            return _MODEL
        from faster_whisper import WhisperModel

        for device, ctype in (("cuda", "float16"), ("cpu", "int8")):
            try:
                _MODEL = WhisperModel(MODEL_NAME, device=device, compute_type=ctype)
                _DEVICE = device
                print(f"[asr] model {MODEL_NAME} on {device}/{ctype}")
                return _MODEL
            except Exception as e:  # noqa: BLE001
                print(f"[asr] {device} load failed: {e}")
        raise RuntimeError("no whisper backend available")


def health():
    """The payload of GET /health.

    Besides the model state it says WHERE this service runs from, so a smoke
    check or a test can prove that the process answering is the one it
    started: ``python`` is the interpreter (the standalone runtime, not a
    system Python), ``sourceDir`` the folder of the service modules (the
    extension under test) and ``noBytecode`` whether ``-B`` is in effect.

    ``device`` is only the default ("cpu") until a model is loaded;
    ``modelLoaded`` says whether a model really sits on it.
    """
    busy = any(job["status"] in ("queued", "downloading", "transcribing")
               for job in JOBS.values())
    return {
        "ok": True, "model": MODEL_NAME, "device": _DEVICE, "busy": busy,
        "modelLoaded": _MODEL is not None,
        "python": sys.executable,
        "sourceDir": os.path.dirname(os.path.abspath(__file__)),
        "noBytecode": bool(sys.dont_write_bytecode),
    }


# ---------------------------------------------------------------------------
# job machinery
# ---------------------------------------------------------------------------
def _job_mode(provider, api_key):
    """The job mode ("cloud" or "local") — persisted so a restart knows it."""
    return "cloud" if (provider in CLOUD_ASR and api_key) else "local"


def _resolve_auto(provider, api_key):
    """Make the "auto" engine concrete at submission time.

    "auto" means: the local GPU while it is free (or about to be), Groq the
    moment a local job is already running or queued — exactly when a second
    concurrent video would otherwise have to wait in line. Without a key it
    always stays local, so "auto" degrades to today's behaviour.
    """
    if provider != "auto":
        return provider, api_key
    gpu_busy = _WORKING.is_set() or any(
        entry.get("mode") == "local" and entry.get("status") in
        ("queued", "downloading", "transcribing")
        for entry in JOBS.values()
    )
    if api_key and gpu_busy:
        return "groq", api_key
    return "", ""


#: The "smart" chain: the fastest first (the user asked for speed), then the
#: free quality engine, then the credited account. The local GPU is not in
#: the list — it is the always-available fallback that needs no key at all.
SMART_ORDER = ("groq", "siliconflow", "openai")


def _smart_chain(engines):
    """The configured cloud engines, cheapest-first, as (provider, key) pairs."""
    chain = [(str(p), k) for p, k in (engines or {}).items()
             if p in CLOUD_ASR and isinstance(k, str) and k]
    order = {name: index for index, name in enumerate(SMART_ORDER)}
    return sorted(chain, key=lambda pair: order.get(pair[0], len(order)))


def _resolve_smart(provider, api_key, engines):
    """Make the "smart" engine concrete: the first configured cloud engine
    wins, the rest stay on the job as an in-memory failover chain (their keys
    never reach the disk). Without any cloud key the job stays local."""
    if provider != "smart":
        return provider, api_key, []
    chain = _smart_chain(engines)
    if not chain:
        return "", "", []
    first, *rest = chain
    return first[0], first[1], rest


def _enqueue(job_id, mode):
    """Send a job to its lane: the GPU queue or the parallel cloud lane."""
    if mode == "cloud":
        CLOUD_QUEUE.put(job_id)
        return
    JOB_QUEUE.put(job_id)
    _kick_queued_prefetches()


def _prefetch_download(job_id):
    """Download a QUEUED local job's audio while the GPU transcribes another.

    Two concurrent CUDA transcriptions hard-crashed on this 6 GB laptop GPU
    before, so the transcription itself stays serial — but the download of
    the NEXT job is pure network and safely overlaps the running one. The
    GPU lane then starts instantly on audio that is already on disk instead
    of waiting for yt-dlp first.
    """
    with _PREFETCH_LOCK:
        job = JOBS.get(job_id)
        if not job or job.get("status") != "queued" or \
                job.get("mode") != "local" or \
                job.get("_prefetch") not in (None, "failed"):
            return
        if get_store().is_cancelled(job_id):
            return
        job["_prefetch"] = "running"
    with _PREFETCH_SEMAPHORE:
        job = JOBS.get(job_id)
        if not job or job.get("status") != "queued" or job.get("mode") != "local":
            return  # the GPU lane took it over or it was cancelled meanwhile
        staging = os.path.join(MEDIA_ROOT, job_id + "_prefetch")
        try:
            os.makedirs(staging, exist_ok=True)
            # Browser lane first (the extension captured a deciphered
            # googlevideo URL): no page hit, no bot wall, no cookie jar.
            # yt-dlp stays the fallback so a prefetch never hard-fails.
            try:
                if job.get("audio_url"):
                    audio, _t, _d = download_audio_direct(job["audio_url"], staging)
                    title = job.get("title") or ""
                    duration = float(job.get("audio_duration") or 0)
                    print(f"[asr] prefetch {job_id}: audio via browser lane "
                          f"(itag={job.get('audio_itag')})")
                else:
                    audio, title, duration = download_audio(job["url"], staging)
            except Exception:  # noqa: BLE001 — a failed prefetch is only a hint
                if not job.get("audio_url"):
                    job["_prefetch"] = "failed"
                    return
                audio, title, duration = download_audio(job["url"], staging)
        except Exception:  # noqa: BLE001 — a failed prefetch is only a hint
            job["_prefetch"] = "failed"
            return
        if job.get("_prefetch") != "running":
            return  # the worker took the job while the download finished
        job["_prefetch_data"] = (audio, title, duration)
        job["_prefetch"] = "done"
        job["message"] = "排队中…（音轨已提前下载，等 GPU 空闲）"
        print(f"[asr] prefetch {job_id}: audio ready while the GPU is busy")


def _kick_queued_prefetches():
    """Start background downloads for queued local jobs while the GPU is busy."""
    if not _WORKING.is_set():
        return
    for job_id, job in list(JOBS.items()):
        if job.get("status") == "queued" and job.get("mode") == "local" and \
                job.get("_prefetch") in (None, "failed"):
            threading.Thread(target=_prefetch_download, args=(job_id,),
                             daemon=True).start()


def _same_active_work(record, url, provider, mode):
    """Whether a registry entry is the same actual running transcription.

    Local jobs compare only the URL: a cloud provider without a key still
    falls back to the same faster-whisper worker. Cloud jobs must also match
    their provider so Groq and OpenAI are never merged by accident.
    """
    if record.get("url") != url or record.get("status") not in (
        "queued", "downloading", "transcribing"
    ):
        return False
    record_mode = record.get("mode") or (
        "cloud" if record.get("provider") in CLOUD_ASR else "local"
    )
    if record_mode != mode:
        return False
    return mode == "local" or record.get("provider") == provider


def _active_duplicate(url, provider, mode, exclude_id=None):
    """The active registry entry doing the same work, if one already exists."""
    return next(
        (job_id for job_id, record in JOBS.items()
         if job_id != exclude_id and _same_active_work(record, url, provider, mode)),
        None,
    )


def _job_payload(job_id, url, provider, api_key, model, record=None):
    """Build the in-memory job payload.

    This is the ONLY place the API key lives: it is never written to the
    checkpoint, the logs or an error message.
    """
    record = record or {}
    return {
        "id": job_id,
        "status": "queued",
        "progress": 0,
        "message": "排队中…",
        "url": url,
        "provider": provider,
        "api_key": api_key,  # in-memory only — never written to disk
        "model": model,
        # The engine that really runs this job — reported by the status
        # route, so the extension labels the result with the engine used.
        "mode": _job_mode(provider, api_key),
        "title": record.get("title", ""),
        "duration": record.get("duration", 0),
        "segments": None,
        "error": None,
        "created": record.get("created", time.time()),
    }


def _sweep_jobs():
    """Forget finished jobs nobody polls any more (and their API keys)."""
    now = time.time()
    for job_id, job in list(JOBS.items()):
        if job.get("status") in ("done", "error", "cancelled") and \
                now - job.get("created", now) > JOB_RETENTION_SECONDS:
            JOBS.pop(job_id, None)
            get_store().forget(job_id)  # release the remembered key


def new_job(url, provider="", api_key="", model="", job_id=None, engines=None,
            audio_url="", audio_duration=0.0, audio_itag=0, title="",
            debug_capture=""):
    """Register a job and persist its checkpoint.

    The API key stays in the in-memory payload only — the durable
    ``job.json`` never receives it (the store strips it and redacts it).

    With ``job_id`` an unfinished job of the SAME source is resumed instead
    of a new one being created: the persisted chunk checkpoints are kept, so
    the chunks that were already transcribed are not uploaded a second time.
    A job id that belongs to a different URL or provider is never reused —
    its chunk cache belongs to another video.

    ``engines`` maps cloud providers to their keys for the "smart" chain;
    like the API key it lives in memory only and never reaches the disk.

    ``audio_url`` is the BROWSER LANE: a deciphered googlevideo stream URL
    captured by the extension's page world. When present the service
    downloads from the CDN directly (no youtube.com page hit, no bot wall,
    no cookie jar); yt-dlp stays the fallback.
    """
    provider, api_key = _resolve_auto(provider, api_key)
    provider, api_key, smart_chain = _resolve_smart(provider, api_key, engines)
    store = get_store()
    with _JOB_LOCK:
        if job_id:
            record = store.get(job_id)
            if record:
                same_source = (record.get("url") == url
                               and record.get("provider") == provider)
                if record.get("status") in ("cancelled", "done"):
                    if same_source:
                        # If the same video is still running under another
                        # client ID, join that work instead of starting a
                        # second download/transcription.
                        active = _active_duplicate(url, provider,
                                                   _job_mode(provider, api_key),
                                                   exclude_id=job_id)
                        if active:
                            return active
                        return job_id  # terminal — never resumed, never restarted
                    # A terminal job of ANOTHER source: its id is NOT reused.
                    # The caller would otherwise adopt the finished result of
                    # a different video.
                elif same_source:
                    if JOBS.get(job_id, {}).get("status") in ("queued", "downloading",
                                                                "transcribing"):
                        return job_id  # already running — do not queue it twice
                    active = _active_duplicate(url, provider,
                                               _job_mode(provider, api_key),
                                               exclude_id=job_id)
                    if active:
                        return active
                    store.update(job_id, status="queued", url=url, provider=provider,
                                 model=model, message="排队中…", error=None,
                                 mode=_job_mode(provider, api_key))
                    store.set_secret(job_id, api_key)
                    JOBS[job_id] = _job_payload(job_id, url, provider, api_key,
                                                model, record)
                    JOBS[job_id]["engine_chain"] = list(smart_chain)
                    if audio_url:
                        JOBS[job_id]["audio_url"] = audio_url
                        JOBS[job_id]["audio_duration"] = float(audio_duration or 0)
                        JOBS[job_id]["audio_itag"] = audio_itag
                    if title:
                        JOBS[job_id]["title"] = title
                    _enqueue(job_id, _job_mode(provider, api_key))
                    return job_id
                # a different source: the chunk cache belongs to another
                # video, so a fresh job is created instead of resuming this one
        # Different browser tabs (or an init/manual race) may generate
        # different client IDs for the same actual work. Reuse the active
        # registry entry instead of downloading and transcribing it twice.
        mode = _job_mode(provider, api_key)
        for existing_id, existing in JOBS.items():
            if _same_active_work(existing, url, provider, mode):
                return existing_id
        # A client-supplied job id that the store does not know yet is
        # adopted: the extension generated it, so a reload can resume the
        # very same job instead of starting a second one.
        record = store.create(url, provider, model, secret=api_key, job_id=job_id)
        job_id = record["id"]
        store.update(job_id, mode=_job_mode(provider, api_key))
        JOBS[job_id] = _job_payload(job_id, url, provider, api_key, model, record)
        JOBS[job_id]["engine_chain"] = list(smart_chain)
        if audio_url:
            JOBS[job_id]["audio_url"] = audio_url
            JOBS[job_id]["audio_duration"] = float(audio_duration or 0)
            JOBS[job_id]["audio_itag"] = audio_itag
        if title:
            JOBS[job_id]["title"] = title
        if debug_capture:
            JOBS[job_id]["debug_capture"] = debug_capture
            # Lane telemetry: why the browser lane had nothing for this job —
            # logged once at submit, never written into the user's record.
            print(f"[asr] {job_id}: browser lane unavailable: {debug_capture}")
        _enqueue(job_id, _job_mode(provider, api_key))
        _sweep_jobs()
        return job_id


def restore_jobs():
    """Re-queue the jobs that were still running when the service stopped.

    A cloud job cannot continue after a restart: its API key is never
    persisted. Such a job is marked as failed with an actionable message —
    its chunk checkpoints are kept, so re-submitting the same job id
    resumes it and only uploads the chunks that are still missing. Local
    (GPU) jobs are re-queued and start over.
    """
    store = get_store()
    for record in store.all():
        job_id = record.get("id")
        if not job_id or record.get("status") in ("done", "error", "cancelled"):
            continue
        # a checkpoint written by an older build has no "mode": fall back to
        # the provider, so a cloud job is never re-queued on the local GPU
        mode = record.get("mode") or (
            "cloud" if record.get("provider") in CLOUD_ASR else "local")
        if mode == "cloud":
            store.update(
                job_id, status="error",
                error="服务重启：云端任务的分块进度已保存，请用同一 jobId 重新提交以继续",
            )
            continue
        JOBS[job_id] = _job_payload(job_id, record.get("url", ""),
                                    record.get("provider", ""), "",
                                    record.get("model", ""), record)
        _enqueue(job_id, "local")


# ---------------------------------------------------------------------------
# cloud transcription
# ---------------------------------------------------------------------------
#: Cancellation predicate of the cloud upload that is currently in flight.
#: It is kept per thread so that `_post_transcription` can abort a retry
#: loop without changing its (stable) five-argument signature.
_LOCAL = threading.local()


def _abort_predicate():
    """The cancellation predicate of the upload running in this thread."""
    return getattr(_LOCAL, "abort", None)


def _post_transcription(path, provider, api_key, model, duration):
    """POST one audio file and return its segments and word timestamps.

    Transient failures (network errors, 429, 5xx) are retried with a bounded
    backoff inside `transcribe_chunk`; 400/401/403 fail immediately.
    """
    payload = transcribe_chunk(path, provider, api_key, model,
                               should_abort=_abort_predicate())
    segments = parse_segments(payload, duration)
    if not segments:
        raise RuntimeError(f"{provider} returned no text")
    return {"segments": segments, "words": parse_words(payload)}


def _transcript_parts(result):
    """Normalize new transcription results and legacy segment-only test doubles."""
    if isinstance(result, dict):
        return result.get("segments") or [], result.get("words") or []
    return result, []


#: How far a stored chunk may differ from the freshly planned one and still
#: be reused (the fresh plan is rounded to milliseconds by ffmpeg).
CHUNK_MATCH_TOLERANCE = 0.5


def _reusable_chunk(cached, fresh_start, fresh_end):
    """The stored chunk when it still matches the fresh plan, else ``None``.

    The stored start/end win: the cached segments were produced from that
    span, so they must be offset with it. A stored span that does not match
    the fresh plan belongs to another cut of the media and is not reused.
    """
    if not isinstance(cached, dict):
        return None
    try:
        stored_start = float(cached.get("start", 0.0))
        stored_end = float(cached.get("end", stored_start))
    except (TypeError, ValueError):
        return None
    if abs(stored_start - fresh_start) > CHUNK_MATCH_TOLERANCE:
        return None
    if abs(stored_end - fresh_end) > CHUNK_MATCH_TOLERANCE:
        return None
    segments = cached.get("segments")
    if not isinstance(segments, list):
        return None
    words = cached.get("words") or []
    if not isinstance(words, list):
        words = []
    return {"start": stored_start, "end": stored_end, "segments": segments,
            "words": words}


def transcribe_cloud(path, provider, api_key, model, duration, job,
                     store=None, job_id=None):
    """POST the audio to a cloud ASR. Audio longer than 15 minutes or bigger
    than 20 MB is preprocessed into ffmpeg chunks whose per-chunk segments
    are merged back with each chunk's source offset, so timestamps of the
    merged transcript stay absolute even for multi-hour videos.

    When `store` and `job_id` are given the run is checkpointed: every
    finished chunk is persisted (so a resume skips it instead of uploading
    it again) and the job's cancelled status is checked before each chunk is
    scheduled — a cancelled job stops after the in-flight chunk.
    """
    checkpointed = store is not None and job_id is not None
    job["words"] = []
    if checkpointed and store.is_cancelled(job_id):
        raise JobCancelled(f"job {job_id} was cancelled")

    previous_abort = getattr(_LOCAL, "abort", None)
    _LOCAL.abort = (lambda: store.is_cancelled(job_id)) if checkpointed else None
    try:
        done = {}
        if checkpointed:
            for item in store.get(job_id).get("chunks") or []:
                if isinstance(item, dict) and isinstance(item.get("index"), int):
                    done[item["index"]] = item

        if duration and duration <= CLOUD_MAX_SECONDS and os.path.getsize(path) <= CLOUD_MAX_BYTES:
            # short audio: one chunk that covers the whole file. It is
            # checkpointed as chunk 0, so a resume does not upload it again.
            cached = _reusable_chunk(done.get(0), 0.0, float(duration or 0.0))
            if cached is not None:
                job["message"] = f"云端转写中（{provider}）…（使用已有进度）"
                job["progress"] = 99
                job["words"] = merge_chunk_words([cached])
                return merge_chunk_segments([cached])
            job["message"] = f"云端转写中（{provider}）…"
            result = _post_transcription(path, provider, api_key, model, duration)
            segments, words = _transcript_parts(result)
            job["words"] = words
            if checkpointed:
                store.record_chunk(job_id, 0, 0.0, float(duration or 0.0),
                                   segments, words=words)
                store.update(job_id, status="transcribing", progress=99)
            return segments

        job["message"] = "切分音轨（15 分钟/20 MB 分块）…"
        chunks = prepare_audio_chunks(
            path, os.path.dirname(path) or ".", duration,
            max_seconds=CLOUD_MAX_SECONDS, max_bytes=CLOUD_MAX_BYTES,
        )
        # Chunk uploads run in parallel: every chunk is an independent HTTP
        # round-trip, so 3 concurrent uploads cut a long video's cloud time
        # to roughly one third. Cancellation, checkpoints and the ordered
        # merge behave exactly as in the serial version.
        results: list = [None] * len(chunks)
        finished = 0

        def _chunk_work(index, chunk):
            nonlocal finished
            if checkpointed and store.is_cancelled(job_id):
                raise JobCancelled(f"job {job_id} was cancelled")
            cached = _reusable_chunk(done.get(chunk.index), chunk.start, chunk.end)
            if cached is not None:
                # already transcribed by an earlier run — reuse it, do not re-upload
                return index, cached
            result = _post_transcription(chunk.path, provider, api_key, model,
                                         chunk.end - chunk.start)
            segments, words = _transcript_parts(result)
            item = {"start": chunk.start, "end": chunk.end,
                    "segments": segments, "words": words}
            if checkpointed:
                store.record_chunk(job_id, chunk.index, chunk.start, chunk.end,
                                   segments, words=words)
            return index, item

        previous_abort_inner = getattr(_LOCAL, "abort", None)
        from concurrent.futures import ThreadPoolExecutor, as_completed
        with ThreadPoolExecutor(max_workers=UPLOAD_WORKERS) as pool:
            futures = [pool.submit(_chunk_work, i, chunk)
                       for i, chunk in enumerate(chunks)]
            try:
                for future in as_completed(futures):
                    index, item = future.result()
                    results[index] = item
                    finished += 1
                    job["progress"] = min(99, int(finished * 100 / len(chunks)))
                    job["message"] = (f"云端转写中（{provider}，"
                                      f"{finished}/{len(chunks)}）…")
            except BaseException:
                for future in futures:
                    future.cancel()
                raise
        _LOCAL.abort = previous_abort_inner
        job["words"] = merge_chunk_words([item for item in results if item])
        return merge_chunk_segments([item for item in results if item])
    finally:
        _LOCAL.abort = previous_abort


# ---------------------------------------------------------------------------
# download / local GPU transcription
# ---------------------------------------------------------------------------
def _run(cmd, timeout=1800):
    """Run a subprocess; returns (code, stdout, stderr) — kept SEPARATE so
    yt-dlp's JSON on stdout can't be polluted by warnings on stderr."""
    proc = subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout,
    )
    return proc.returncode, proc.stdout, proc.stderr


def download_audio_direct(url, job_dir):
    """Fetch a deciphered googlevideo stream URL (captured by the extension's
    page world) straight from the CDN. No youtube.com page hit, so the bot
    wall never applies: the URL is the one the user's browser is itself
    streaming. Returns (filepath, title, duration); the title/duration come
    from the job payload (the CDN does not serve metadata).
    """
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower()
    if host != "googlevideo.com" and not host.endswith(".googlevideo.com"):
        raise ValueError(f"non-googlevideo audio url refused: {host}")
    proxies = {"http": PROXY, "https": PROXY} if PROXY else None
    with requests.get(url, stream=True, timeout=(10, 180), proxies=proxies,
                      allow_redirects=True) as resp:
        resp.raise_for_status()
        ctype = (resp.headers.get("Content-Type") or "").lower()
        if "webm" in ctype:
            ext = ".webm"
        elif "mp4" in ctype or "aac" in ctype:
            ext = ".m4a"
        else:
            ext = ".bin"
        path = os.path.join(job_dir, "audio-direct" + ext)
        received = 0
        with open(path, "wb") as fh:
            for chunk in resp.iter_content(chunk_size=1 << 16):
                if chunk:
                    fh.write(chunk)
                    received += len(chunk)
    if received < 4096:  # an error page, not audio
        os.unlink(path)
        raise RuntimeError(f"browser lane returned {received} bytes")
    return path, "", 0.0


def download_audio(url, job_dir):
    """yt-dlp audio-only download. Returns (filepath, title, duration).

    One invocation does metadata + download: ``--print-json`` emits the full
    info JSON once the file lands, so no separate ``yt-dlp -j`` round-trip is
    needed. The smallest DIRECT-HTTPS audio stream is preferred — every
    consumer downstream resamples to 16 kHz mono ~24 kbps for ASR anyway, so
    a ~50 kbps source loses nothing and downloads several times faster than
    the 128 kbps "best" stream. Plain ``worstaudio`` is NOT used: it may pick
    an HLS audio format, which downloads fragment-by-fragment and is far
    slower than a slightly bigger direct file.
    """
    out_tpl = os.path.join(job_dir, "audio.%(ext)s")
    selector = ("ba[protocol^=https][abr<=64]/ba[protocol^=https][abr<=96]"
                "/ba[protocol^=https]/ba/best")
    err_tail = ""
    for attempt_proxy in ([PROXY] if PROXY else []) + [None]:
        cmd = ["yt-dlp", "--no-playlist", "-f", selector,
               "--print-json", "-o", out_tpl, "--no-part"]
        if attempt_proxy:
            cmd += ["--proxy", attempt_proxy]
        if COOKIES_FILE:
            cmd += ["--cookies", COOKIES_FILE]
        cmd.append(url)
        code, stdout, stderr = _run(cmd)
        if code == 0:
            files = [
                os.path.join(job_dir, f)
                for f in os.listdir(job_dir)
                if f.startswith("audio.")
            ]
            if files:
                title, duration = "", 0.0
                try:
                    info = json.loads(stdout.strip().splitlines()[-1])
                    if isinstance(info, dict):
                        title = info.get("title") or ""
                        duration = float(info.get("duration") or 0)
                except (ValueError, TypeError, IndexError):
                    # metadata is best-effort; the audio file is what matters
                    pass
                return files[0], title, duration
        err_tail = (stderr or stdout)[-300:]
    if "not a bot" in err_tail or "--cookies for the authentication" in err_tail:
        raise RuntimeError(
            "YouTube 拦截了本机下载（机器人墙）：需要登录 Cookie。"
            "把浏览器导出的 youtube cookies.txt 放到 runtime\\youtube-cookies.txt"
            "（或设 DTA_ASR_COOKIES 环境变量）。原始错误: " + err_tail)
    raise RuntimeError(f"yt-dlp download failed: {err_tail}")


def transcribe(path, duration, job, store=None, job_id=None):
    _note_local_activity()  # the GPU is about to be used — block the reaper
    model = get_model()
    total = duration or 0

    def run(vad):
        nonlocal total
        try:  # batched pipeline = big GPU speedup for long videos
            from faster_whisper import BatchedInferencePipeline

            segments, info = BatchedInferencePipeline(model=model).transcribe(
                path, vad_filter=vad, batch_size=8,
                condition_on_previous_text=False, word_timestamps=True,
                initial_prompt="以下是普通话的句子，带标点。",
            )
        except Exception as e:  # noqa: BLE001 — fall back to single-stream
            print(f"[asr] batched unavailable ({e}), single-stream")
            segments, info = model.transcribe(
                path, vad_filter=vad, beam_size=5,
                condition_on_previous_text=False, word_timestamps=True,
                initial_prompt="以下是普通话的句子，带标点。",
            )
        if not total:
            total = info.duration or 0
        out = []
        all_words = []
        for number, seg in enumerate(segments):
            out.append(
                {"start": round(seg.start, 2), "end": round(seg.end, 2), "text": seg.text.strip()}
            )
            for w in (seg.words or []):
                all_words.append({"w": w.word, "s": round(w.start, 2), "e": round(w.end, 2)})
            if total > 0:
                job["progress"] = min(99, int(seg.end / total * 100))
            job["message"] = f"转写中 {job['progress']}%"
            if store is not None and job_id is not None and number % 20 == 0:
                if store.is_cancelled(job_id):  # stop burning GPU on a cancelled job
                    raise JobCancelled(f"job {job_id} was cancelled")
        return out, all_words

    out, words = run(True)
    if not out:
        # VAD classifies sung vocals as non-speech and filters music videos
        # to zero — retry once with VAD off.
        job["message"] = "VAD 滤空（音乐/演唱类内容），关闭 VAD 重试…"
        out, words = run(False)
    job["segments"] = out
    job["words"] = words
    job["progress"] = 100
    job["status"] = "done"
    job["message"] = f"完成：{len(out)} 段"


# ---------------------------------------------------------------------------
# the worker
# ---------------------------------------------------------------------------
def _is_client_error(exc) -> bool:
    """A cloud failure a local GPU run cannot fix: a non-retryable 4xx.

    400/401/403 mean the request or the key is wrong. Asking the local GPU
    instead would silently burn a full transcription and hide the reason —
    the README promises that 401/403 do not fall back. 429 and 5xx are NOT
    client errors: they are the transient failures the fallback exists for.
    """
    status = status_of(exc)
    return status is not None and 400 <= status < 500 and status != 429


# ---------------------------------------------------------------------------
# subtitle-friendly re-segmentation (word timestamps → readable lines)
# ---------------------------------------------------------------------------
#: turbo often returns long unpunctuated Chinese runs. The word timings cut
#: them into subtitle lines at natural pauses, without trusting the model to
#: produce punctuation at all.
SUB_LINE_MAX_SECONDS = 6.0
SUB_LINE_MAX_CJK = 24
SUB_LINE_MAX_WORDS = 16
SUB_PAUSE = 0.45
SUB_BREAK = "。！？；，、：,.!?;:"


#: Sentence-ending marks for the no-words path (SenseVoice punctuates well
#: but returns whole chunks as one segment).
SUB_SENTENCE_END = "。！？；"


def _split_chunk_by_punctuation(text, start, end):
    """Split one long chunk into sentence lines, timing by character share.

    Used when a provider (SenseVoice) gives punctuated text without segment
    or word timing: punctuation decides where the lines break, and each line
    takes a proportional slice of the chunk's span.
    """
    sentences = []
    current = ""
    for char in text:
        current += char
        if char in SUB_SENTENCE_END and current.strip():
            sentences.append(current.strip())
            current = ""
    if current.strip():
        sentences.append(current.strip())
    if not sentences:
        sentences = [text.strip()]
    total = sum(len(sentence) for sentence in sentences) or 1
    span = max(0.0, float(end) - float(start))
    lines = []
    cursor = float(start)
    for sentence in sentences:
        line_end = min(float(end), cursor + span * len(sentence) / total)
        lines.append({"start": round(cursor, 2),
                      "end": round(line_end, 2), "text": sentence})
        cursor = line_end
    if lines:
        lines[-1]["end"] = float(end)
    return lines


def _subtitle_lines(segments, words):
    """Re-cut a transcript into short, readable subtitle lines.

    Lines end at a natural pause (a gap between two words), at a punctuation
    mark the model DID emit, or at a length/duration cap. Timestamps come
    from the words, so every line stays exactly on the audio. Without word
    data (SenseVoice), long punctuated chunks are split at sentence breaks
    with proportional timing instead.
    """
    if not words:
        out = []
        for segment in segments:
            text = str(segment.get("text", "")).strip()
            start = float(segment.get("start", 0) or 0)
            end = float(segment.get("end", 0) or 0)
            if (end - start) > SUB_LINE_MAX_SECONDS and \
                    any(char in SUB_SENTENCE_END for char in text):
                out.extend(_split_chunk_by_punctuation(text, start, end))
            else:
                out.append({"start": round(start, 2),
                            "end": round(end, 2), "text": text})
        return out or segments
    lines = []
    text_parts, start_at, end_at = [], None, None

    def flush():
        nonlocal text_parts, start_at, end_at
        text = "".join(text_parts).strip()
        if text and start_at is not None:
            lines.append({"start": round(start_at, 2),
                          "end": round(end_at, 2), "text": text})
        text_parts, start_at, end_at = [], None, None

    previous_end = None
    for word in words:
        start, end = float(word["s"]), float(word["e"])
        token = str(word["w"])
        if text_parts and previous_end is not None and start - previous_end >= SUB_PAUSE:
            flush()
        if start_at is None:
            start_at = start
        end_at = end
        text_parts.append(token)
        previous_end = end
        joined = "".join(text_parts)
        if token.rstrip()[-1:] in SUB_BREAK:
            flush()
        elif len(joined) >= SUB_LINE_MAX_CJK or len(text_parts) >= SUB_LINE_MAX_WORDS \
                or end_at - start_at >= SUB_LINE_MAX_SECONDS:
            flush()
    flush()
    return lines or segments


def _apply_subtitle_lines(job):
    """Re-cut a finished job's segments and keep the 段 count in its message."""
    if not job or job.get("status") != "done":
        return
    cut = _subtitle_lines(job.get("segments"), job.get("words") or [])
    if cut is not job.get("segments"):
        job["segments"] = cut
        head = job.get("message", "").rsplit("：", 1)[0] or "完成"
        job["message"] = f"{head}：{len(cut)} 段"


def process_job(job_id):
    """Run one job end to end: download -> transcribe -> persist.

    The durable checkpoint is updated at every step, so a cancelled job stops
    after the in-flight chunk and a restarted service can resume from the
    chunks that were already transcribed.
    """
    job = JOBS.get(job_id)
    if job is None:
        return
    store = get_store()
    job_dir = os.path.join(MEDIA_ROOT, job_id)
    api_key = job.get("api_key") or ""
    try:
        if store.is_cancelled(job_id):  # cancelled before it even started
            job["status"] = "cancelled"
            job["message"] = "已取消"
            job.pop("api_key", None)
            return
        os.makedirs(job_dir, exist_ok=True)
        job["status"] = "downloading"
        job["message"] = "下载音轨…（走代理）"
        store.update(job_id, status="downloading", message=job["message"])
        _kick_queued_prefetches()  # the GPU lane is busy with THIS job now
        prefetched = None
        with _PREFETCH_LOCK:
            if job.get("_prefetch") == "done":
                prefetched = job.pop("_prefetch_data", None)
            job["_prefetch"] = "taken"  # a racing prefetch must not win now
        if prefetched is not None:
            audio, title, duration = prefetched
            print(f"[asr] {job_id}: using the audio prefetched "
                  f"while the GPU was busy")
        elif job.get("audio_url"):
            # Browser lane: the extension captured a deciphered googlevideo
            # stream URL. No youtube.com page hit — the bot wall never
            # applies, and no cookie jar can go stale.
            try:
                audio, _t, _d = download_audio_direct(job["audio_url"], job_dir)
                title = job.get("title") or ""
                duration = float(job.get("audio_duration") or 0)
                print(f"[asr] {job_id}: audio via browser lane "
                      f"(itag={job.get('audio_itag')})")
            except Exception as lane_error:  # noqa: BLE001
                # The URL may have expired (they live ~6 h) — yt-dlp with
                # the cookie jar is the fallback, never a hard failure here.
                print(f"[asr] {job_id}: browser lane failed "
                      f"({lane_error}) -> yt-dlp")
                audio, title, duration = download_audio(job["url"], job_dir)
        else:
            audio, title, duration = download_audio(job["url"], job_dir)
        if store.is_cancelled(job_id):  # cancelled while the audio downloaded
            job["status"] = "cancelled"
            job["message"] = "已取消"
            job.pop("api_key", None)
            return
        job["title"] = title
        job["duration"] = duration
        job["status"] = "transcribing"
        job["message"] = "加载模型…"
        store.update(job_id, status="transcribing", title=title,
                     duration=duration, message=job["message"])
        engine_chain = job.pop("engine_chain", None)
        engine_chain = list(engine_chain) if engine_chain else []
        while True:
            if job.get("provider") in CLOUD_ASR and api_key:
                try:
                    job["segments"] = transcribe_cloud(
                        audio, job["provider"], api_key, job.get("model"), duration, job,
                        store=store, job_id=job_id,
                    )
                except JobCancelled:
                    job["status"] = "cancelled"
                    job["message"] = "已取消"
                    store.update(job_id, status="cancelled", message=job["message"])
                    job.pop("api_key", None)
                    print(f"[asr] cancelled {job_id}")
                    return
                except Exception as e:  # noqa: BLE001 — this engine failed
                    if engine_chain:
                        # The smart chain: the next configured cloud engine
                        # takes over (a wrong key for one provider must not
                        # kill the job when another one works).
                        next_provider, next_key = engine_chain.pop(0)
                        job["message"] = (
                            f"{job['provider']} 转写失败（{redact(str(e), api_key)}）"
                            f"→ 改用 {next_provider}…"
                        )
                        job["_switch_note"] = (job.get("_switch_note", "") +
                                               f"（{job['provider']} 失败，改用 {next_provider}）")
                        job["provider"] = next_provider
                        api_key = next_key
                        job["mode"] = "cloud"
                        store.update(job_id, provider=next_provider, mode="cloud",
                                     message=job["message"])
                        print(f"[asr] {job_id}: engine switch -> {next_provider}")
                        continue
                    if _is_client_error(e):
                        # A wrong key or a malformed request cannot be fixed by
                        # the local GPU. Fail with an actionable message instead
                        # of silently burning a full local transcription.
                        job["message"] = f"云端转写被拒绝（{redact(str(e), api_key)}）"
                        store.update(job_id, message=job["message"])
                        raise RuntimeError(
                            f"云端转写被拒绝（HTTP {status_of(e)}）：请检查转写引擎的 API Key"
                            f"（不会回退到本地 GPU）"
                        ) from e
                    job["message"] = f"云端失败（{redact(str(e), api_key)}），回退本地 GPU…"
                    # The mode records the engine that will really finish this job,
                    # so duplicate detection and the final label both stay honest.
                    job["mode"] = "local"
                    store.update(job_id, message=job["message"], mode="local")
                    transcribe(audio, duration, job, store=store, job_id=job_id)
                else:
                    job["progress"] = 100
                    job["status"] = "done"
                    job["message"] = (f"完成（{job['provider']} 云端"
                                      f"{job.get('_switch_note', '')}）："
                                      f"{len(job['segments'])} 段")
            else:
                transcribe(audio, duration, job, store=store, job_id=job_id)
            break
        if store.is_cancelled(job_id):  # a late cancel stays cancelled
            job["status"] = "cancelled"
            job["message"] = "已取消"
        _apply_subtitle_lines(job)
        store.update(job_id, status=job["status"], progress=job["progress"],
                     segments=job.get("segments"), words=job.get("words"),
                     message=job["message"], error=None)
        if job["status"] in ("done", "error", "cancelled"):
            job.pop("api_key", None)  # the key is not needed any more
        print(f"[asr] done {job_id}: {title} ({len(job.get('segments') or [])} segs)")
    except JobCancelled:
        job["status"] = "cancelled"
        job["message"] = "已取消"
        store.update(job_id, status="cancelled", message=job["message"])
        job.pop("api_key", None)
        print(f"[asr] cancelled {job_id}")
    except Exception as e:  # noqa: BLE001
        job["status"] = "error"
        job["error"] = redact(str(e)[:500], api_key)
        store.update(job_id, status="error", error=job["error"])
        job.pop("api_key", None)
        print(f"[asr] FAILED {job_id}: {redact(str(e), api_key)}")
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)
        shutil.rmtree(os.path.join(MEDIA_ROOT, job_id + "_prefetch"),
                      ignore_errors=True)


def worker():
    """The single GPU lane — two concurrent CUDA transcriptions hard-crashed
    this 6 GB GPU before, so local jobs stay strictly serial."""
    while True:
        job_id = JOB_QUEUE.get()
        _WORKING.set()
        try:
            process_job(job_id)
        except Exception as e:  # noqa: BLE001 — the queue must survive
            job = JOBS.get(job_id) or {}
            print(f"[asr] worker error {job_id}: "
                  f"{redact(str(e), job.get('api_key') or '')}")
        finally:
            _WORKING.clear()


def cloud_worker():
    """The parallel cloud lane — network-bound, never queues behind the GPU."""
    while True:
        job_id = CLOUD_QUEUE.get()
        try:
            process_job(job_id)
        except Exception as e:  # noqa: BLE001 — the lane must survive
            job = JOBS.get(job_id) or {}
            print(f"[asr] cloud worker error {job_id}: "
                  f"{redact(str(e), job.get('api_key') or '')}")


if __name__ == "__main__":
    print(f"[asr] worker module — model={MODEL_NAME}, proxy={PROXY or 'direct'}")
    print(f"[asr] work dir={WORKDIR}")
    print(f"[asr] checkpoints={JOBS_ROOT}")
    print(f"[asr] media={MEDIA_ROOT}")
