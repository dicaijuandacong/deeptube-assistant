"""The localhost HTTP API of the ASR service.

Routes (127.0.0.1 only):
    GET  /health             -> {ok, model, device, busy}
    POST /asr  {"url":..}    -> {jobId}
    GET  /asr/<jobId>        -> {status: queued|downloading|transcribing|done|
                                  error|cancelled, progress, title, duration,
                                  segments?, error?, provider?, mode?}
    POST /asr/<jobId>/cancel -> {ok, jobId, status: cancelled}
                                 (a job that already succeeded is NOT
                                  cancellable: the status stays "done")

The handler only reads and writes the job state that `asr_worker` owns; the
job internals (the queue, the worker, the transcription) live there.

Who may talk to the service (final review, I7): the extension (its service
worker) and the local tools. A request that carries an `Origin` that is not
a `chrome-extension://` origin is refused — a hostile web page must not be
able to make this machine run yt-dlp against an arbitrary URL. A request
that carries no `Origin` at all is served: the Python client and the
extension's own fetch send none. The `Host` header is validated as well
(DNS rebinding), and the only URL the service downloads from is a YouTube
watch URL.
"""
import json
import re
import urllib.parse
from http.server import BaseHTTPRequestHandler

if __package__:  # imported as a package (tests)
    from . import asr_worker
    from .asr_audio import merge_chunk_segments
else:  # `python asr_service.py`: the script dir is on sys.path
    import asr_worker
    from asr_audio import merge_chunk_segments


def _partial_segments(record, status):
    """Merged transcript of the chunks finished so far, or None.

    While a chunked cloud job runs, its checkpoints already hold complete
    segments for the finished ranges; merging them lets the client show
    provisional subtitles seconds into a long transcription instead of only
    at the end. A finished job has full ``segments`` and needs no partial.
    """
    if status == "done" or not record:
        return None
    chunks = record.get("chunks")
    if not chunks:
        return None
    merged = merge_chunk_segments(chunks)
    return merged or None

#: The fields a client may read from a job. `provider` and `mode` say which
#: engine REALLY produced the transcript: the extension labels the result
#: and the cache with them, so a cloud transcription is never shown (or
#: stored) as a local GPU one.
JOB_FIELDS = ("status", "progress", "message", "title", "duration", "segments",
              "error", "provider", "mode", "words")

#: The origin of the extension. A web page sends its own origin instead.
EXTENSION_ORIGIN_PREFIX = "chrome-extension://"

#: The hosts a request to this service may carry. The service listens on
#: 127.0.0.1 only; a foreign Host name means the request was rebinding.
ALLOWED_HOSTS = ("127.0.0.1", "localhost")

#: The video hosts whose watch URLs the service downloads from.
YOUTUBE_HOSTS = ("youtube.com", "www.youtube.com", "m.youtube.com",
                 "youtu.be", "www.youtu.be")


def origin_allowed(origin) -> bool:
    """True for the extension's origin and for no origin at all.

    The Python client and the extension's own fetch send no ``Origin``; a
    web page always sends one. Anything that is not a ``chrome-extension://``
    origin is refused.
    """
    if origin is None or origin == "":
        return True
    return str(origin).startswith(EXTENSION_ORIGIN_PREFIX)


def host_allowed(host) -> bool:
    """True for the loopback host this service is bound to."""
    name, _, port = str(host or "").strip().lower().partition(":")
    if name not in ALLOWED_HOSTS:
        return False
    if port:
        try:
            return 0 < int(port) < 65536
        except ValueError:
            return False
    return True


def is_youtube_watch_url(url) -> bool:
    """True for a YouTube watch URL — the only thing the service downloads."""
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    if host not in YOUTUBE_HOSTS:
        return False
    if host in ("youtu.be", "www.youtu.be"):
        video_id = parsed.path.strip("/")
        return bool(video_id) and "/" not in video_id
    if parsed.path.rstrip("/") != "/watch":
        return False
    query = urllib.parse.parse_qs(parsed.query)
    return bool((query.get("v") or [""])[0])


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002 — stdlib signature
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _drain(self):
        """Read (and discard) the request body, if the client sent one."""
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            return
        if length > 0:
            self.rfile.read(length)

    def _guard(self) -> bool:
        """Refuse a request that is not the extension's (or a local tool's),
        or that reached this service under a foreign Host name."""
        if not origin_allowed(self.headers.get("Origin")):
            self._drain()
            self._json({"ok": False, "error": "forbidden_origin"}, 403)
            return False
        if not host_allowed(self.headers.get("Host")):
            self._drain()
            self._json({"ok": False, "error": "forbidden_host"}, 403)
            return False
        return True

    def do_GET(self):
        if not self._guard():
            return
        path = urllib.parse.urlsplit(self.path).path
        if path == "/health":
            return self._json(asr_worker.health())
        m = re.match(r"^/asr/([0-9a-f]+)$", path)
        if m:
            job_id = m.group(1)
            job = asr_worker.JOBS.get(job_id)
            record = asr_worker.get_store().get(job_id)
            if job is None and not record:
                return self._json({"ok": False, "error": "not_found"}, 404)
            if job is None:
                # unknown in memory but known on disk (service restarted)
                payload = {k: record.get(k) for k in JOB_FIELDS}
                partial = _partial_segments(record, payload.get("status"))
                if partial:
                    payload["partialSegments"] = partial
                return self._json(payload)
            payload = {k: job.get(k) for k in JOB_FIELDS}
            if record.get("status") == "cancelled":
                payload["status"] = "cancelled"  # the durable status wins
            partial = _partial_segments(record, payload.get("status"))
            if partial:
                payload["partialSegments"] = partial
            return self._json(payload)
        self._json({"ok": False, "error": "not_found"}, 404)

    def do_POST(self):
        if not self._guard():
            return
        path = urllib.parse.urlsplit(self.path).path
        m = re.match(r"^/asr/([0-9a-f]+)/cancel$", path)
        if m:
            job_id = m.group(1)
            self._drain()
            job = asr_worker.JOBS.get(job_id)
            store = asr_worker.get_store()
            record = store.get(job_id)
            if job is None and not record:
                return self._json({"ok": False, "error": "not_found"}, 404)
            # A job that already SUCCEEDED is not cancellable: its durable
            # record must stay "done" (a succeeded job is never flipped).
            if record.get("status") == "done" or (job or {}).get("status") == "done":
                return self._json({"ok": True, "jobId": job_id, "status": "done"})
            store.cancel(job_id)
            if job is not None:
                job["status"] = "cancelled"
                job["message"] = "已取消"
            return self._json({"ok": True, "jobId": job_id, "status": "cancelled"})
        if path != "/asr":
            return self._json({"ok": False, "error": "not_found"}, 404)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
            url = str(payload.get("url") or "")
        except Exception:  # noqa: BLE001
            return self._json({"ok": False, "error": "bad_json"}, 400)
        if not is_youtube_watch_url(url):
            # The service downloads with yt-dlp: only a YouTube watch URL is
            # ever fetched (anything else would be an SSRF primitive).
            return self._json({"ok": False, "error": "bad_url"}, 400)
        raw_engines = payload.get("engines")
        engines = {str(k): str(v) for k, v in raw_engines.items()
                   if isinstance(raw_engines, dict) and isinstance(v, str) and v} \
            if isinstance(raw_engines, dict) else {}
        try:
            audio_duration = float(payload.get("audioDuration") or 0)
            audio_itag = int(payload.get("audioItag") or 0)
        except (TypeError, ValueError):
            audio_duration, audio_itag = 0.0, 0
        job_id = asr_worker.new_job(
            url,
            provider=str(payload.get("provider") or ""),
            api_key=str(payload.get("apiKey") or ""),
            model=str(payload.get("asrModel") or ""),
            # an existing job id resumes that job: the chunks that were
            # already transcribed are not uploaded a second time
            job_id=str(payload.get("jobId") or "").strip() or None,
            engines=engines,
            # the browser lane: a deciphered googlevideo stream URL the
            # extension's page world captured (yt-dlp stays the fallback)
            audio_url=str(payload.get("audioUrl") or "").strip(),
            audio_duration=audio_duration,
            audio_itag=audio_itag,
            title=str(payload.get("title") or "").strip()[:300],
            # lane telemetry: why the capture failed (logged, never stored
            # to the user's record)
            debug_capture=str(payload.get("debugCapture") or "").strip()[:300],
        )
        self._json({"ok": True, "jobId": job_id})
