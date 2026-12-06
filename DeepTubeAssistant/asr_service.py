"""
DeepTube Assistant — local ASR companion service.

The extension cannot run native code, so for videos with NO captions it asks
this little localhost service to:
    yt-dlp (audio only) -> faster-whisper (GPU) -> [{start,end,text}, ...]

Cloud mode preprocesses long audio with ffmpeg into <=15 min / <=20 MB
chunks whose segment timestamps are merged back with each chunk's offset
(DeepTubeAssistant/asr_audio.py).

This module is the **composition root** only:

    asr_worker.py  the job registry, the worker thread, the cloud upload and
                   the local GPU fallback (the job internals live there)
    asr_http.py    the localhost HTTP API
    asr_jobs.py    the durable, redacted job checkpoints
    asr_cloud.py   the bounded cloud retry
    asr_audio.py   the deterministic ffmpeg chunking

Endpoints (127.0.0.1:8767 only):
    GET  /health          -> {ok, model, device, busy, modelLoaded, python,
                              sourceDir, noBytecode}
    POST /asr  {"url":..} -> {jobId}
    GET  /asr/<jobId>     -> {status: queued|downloading|transcribing|done|error|
                              cancelled, progress: 0-100, title, duration,
                              segments?, error?}
    POST /asr/<jobId>/cancel -> {ok, jobId, status: cancelled}

Every job keeps a durable checkpoint (job.json) below the service's temp
work dir, outside the extension directory: the finished chunks are stored so
a resumed run never uploads them twice, and the cancelled status survives a
restart. API keys only ever live in the in-memory job payload — they are
stripped from the checkpoint, the logs and the error messages.

Start:  python asr_service.py     (or start_asr.bat — the standalone runtime)
Config via env: DTA_ASR_MODEL (default turbo), DTA_ASR_PROXY
                (default http://127.0.0.1:10809, empty string = direct),
                DTA_ASR_JOBS_DIR (default <temp>/dt_asr/jobs),
                DTA_ASR_PORT (default 8767 — tests only)

The names below are re-exported for convenience; their behaviour is defined
in `asr_worker` — patch them there, not here. `asr_worker` is the single
source of truth: the re-exported *values* (JOBS_ROOT, MEDIA_ROOT, …) are
snapshots taken at import time.
"""
import os
import sys
import threading
from http.server import ThreadingHTTPServer

if __package__:  # imported as a package (tests)
    from .asr_http import Handler
    from .asr_worker import (
        CLOUD_MAX_BYTES,
        CLOUD_MAX_SECONDS,
        CLOUD_WORKERS,
        JOB_QUEUE,
        JOB_RETENTION_SECONDS,
        JOBS,
        JOBS_ROOT,
        MEDIA_ROOT,
        MODEL_NAME,
        PROXY,
        WORKDIR,
        check_store_layout,
        cloud_worker,
        get_model,
        get_store,
        maybe_unload_model,
        new_job,
        process_job,
        restore_jobs,
        worker,
    )
else:  # `python asr_service.py`: script dir is on sys.path; __package__ is ''
    from asr_http import Handler
    from asr_worker import (
        CLOUD_MAX_BYTES,
        CLOUD_MAX_SECONDS,
        CLOUD_WORKERS,
        JOB_QUEUE,
        JOB_RETENTION_SECONDS,
        JOBS,
        JOBS_ROOT,
        MEDIA_ROOT,
        MODEL_NAME,
        PROXY,
        WORKDIR,
        check_store_layout,
        cloud_worker,
        get_model,
        get_store,
        maybe_unload_model,
        new_job,
        process_job,
        restore_jobs,
        worker,
    )

#: The port the extension talks to (`cfg.asrBase` defaults to it).
DEFAULT_PORT = 8767


def resolve_port():
    """The listening port: ``DTA_ASR_PORT`` overrides the default 8767.

    The launchers always start the service on the default port. The override
    exists for tests and smoke checks, which must be able to start the real
    service NEXT TO a running one instead of on its port. An empty or
    unusable value falls back to the default.
    """
    raw = (os.environ.get("DTA_ASR_PORT") or "").strip()
    try:
        port = int(raw) if raw else DEFAULT_PORT
    except ValueError:
        return DEFAULT_PORT
    return port if 0 < port < 65536 else DEFAULT_PORT


PORT = resolve_port()


def main():
    os.makedirs(WORKDIR, exist_ok=True)
    check_store_layout()  # the checkpoints must not live in the media dir
    get_store()  # create the durable job checkpoint root
    restore_jobs()  # pick up the jobs that were running when we stopped
    # Windowless auto-start must log even if its parent supplied a non-None
    # stdout handle (as Task Scheduler may do); pythonw itself has no console.
    if sys.stdout is None or os.path.basename(sys.executable).lower() == "pythonw.exe":
        log = open(os.path.join(WORKDIR, "service.log"), "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr = log
    threading.Thread(target=worker, daemon=True).start()
    # The cloud lane is network-bound: it runs NEXT to the GPU, never behind it.
    for _ in range(CLOUD_WORKERS):
        threading.Thread(target=cloud_worker, daemon=True).start()

    def _model_reaper():
        # GPU protection: the model loads lazily on the first LOCAL job and
        # is released again after ten idle minutes — the small card must not
        # be squatted by an unused whisper model.
        import time as _time
        while True:
            _time.sleep(60)
            try:
                maybe_unload_model()
            except Exception:  # noqa: BLE001 — the reaper must never die
                pass

    threading.Thread(target=_model_reaper, daemon=True).start()
    print(f"[asr] DeepTube ASR service on http://127.0.0.1:{PORT} "
          f"(model={MODEL_NAME} lazy, proxy={PROXY or 'direct'})")
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


if __name__ == "__main__":
    sys.stderr = sys.stdout  # bat window shows everything
    main()
