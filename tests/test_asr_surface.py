"""Final fix wave — the loopback HTTP surface, the engine on the wire and
the cloud 401/403 that must not burn the local GPU.

Three findings of the final review live here:

* **I7** — the HTTP surface was fully unauthenticated: any web page could
  make the machine run yt-dlp against ANY http(s) URL. The service now
  refuses an `Origin` that is not a `chrome-extension://` origin (no Origin
  at all stays allowed: the local tools send none), validates the `Host`
  header (DNS rebinding) and restricts the submitted URL to YouTube watch
  URLs.
* **I4** — the engine was not on the wire, so a cloud transcription was
  displayed and cached as a local GPU one. The status route now reports
  the job's `provider` and `mode`.
* **I3** — a cloud 401/403 silently fell back to a full local GPU run. A
  non-retryable client error now fails the job with an actionable message.

No network, no GPU and no real API key are needed: the routes are driven
through a real loopback ``ThreadingHTTPServer`` and the cloud upload is a
stand-in.

Run from the workspace root:
    python -B -m unittest tests.test_asr_surface -v
"""
import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from DeepTubeAssistant import asr_cloud, asr_http, asr_worker
from DeepTubeAssistant.asr_jobs import JobStore

WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
SHORT = "https://youtu.be/dQw4w9WgXcQ"


class _Surface:
    """A real loopback server with the production handler."""

    def __init__(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), asr_http.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, path, *, method="GET", body=None, headers=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        head = {"Content-Type": "application/json", **(headers or {})}
        request = urllib.request.Request(self.base + path, data=data, headers=head, method=method)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8") or "null")
        except urllib.error.HTTPError as error:
            try:
                raw = error.read().decode("utf-8")
            finally:
                error.close()
            try:
                return error.code, json.loads(raw or "null")
            except ValueError:
                return error.code, raw


class OriginHostAndUrlGuardTests(unittest.TestCase):
    """I7 — who may talk to the service and what it may be asked to fetch."""

    def setUp(self):
        self.surface = _Surface()
        self.addCleanup(self.surface.close)
        patcher = mock.patch.object(asr_worker, "new_job", return_value="abcdef123456")
        self.new_job = patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_request_without_an_origin_is_served(self):
        # The Python client and the extension's own fetch send no Origin.
        status, payload = self.surface.request("/asr", method="POST", body={"url": WATCH})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])
        self.assertEqual(self.new_job.call_count, 1)

    def test_a_chrome_extension_origin_is_served(self):
        status, payload = self.surface.request(
            "/asr", method="POST", body={"url": WATCH},
            headers={"Origin": "chrome-extension://gpphanhmbbodoofnndiekdkcggahklhh"})
        self.assertEqual(status, 200)
        self.assertTrue(payload["ok"])

    def test_a_web_page_origin_is_rejected(self):
        # A hostile page must not be able to make the machine run yt-dlp.
        status, payload = self.surface.request(
            "/asr", method="POST", body={"url": WATCH},
            headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        self.assertFalse(payload.get("ok"))
        self.assertEqual(self.new_job.call_count, 0, "no job was created")

    def test_the_host_header_is_validated(self):
        # DNS rebinding: a foreign Host name must not reach the service.
        status, payload = self.surface.request(
            "/asr", method="POST", body={"url": WATCH},
            headers={"Host": "attacker.example"})
        self.assertEqual(status, 403)
        self.assertEqual(self.new_job.call_count, 0)

    def test_localhost_as_host_is_served(self):
        status, _payload = self.surface.request(
            "/health", headers={"Host": f"localhost:{self.surface.port}"})
        self.assertEqual(status, 200)

    def test_the_submitted_url_must_be_a_youtube_watch_url(self):
        for url in ("http://127.0.0.1:8080/admin", "https://example.com/video.mp4",
                    "file:///etc/passwd", "https://www.youtube.com/", "ftp://x/y"):
            with self.subTest(url=url):
                status, payload = self.surface.request("/asr", method="POST", body={"url": url})
                self.assertEqual(status, 400, f"{url} must be refused")
                self.assertEqual(payload.get("error"), "bad_url")
        self.assertEqual(self.new_job.call_count, 0)

    def test_youtube_watch_urls_are_accepted(self):
        for url in (WATCH, SHORT, "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
                    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"):
            with self.subTest(url=url):
                status, payload = self.surface.request("/asr", method="POST", body={"url": url})
                self.assertEqual(status, 200)
                self.assertTrue(payload["ok"])

    def test_the_guard_covers_the_status_and_cancel_routes_too(self):
        status, _payload = self.surface.request(
            "/asr/abcdef123456", headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)
        status, _payload = self.surface.request(
            "/asr/abcdef123456/cancel", method="POST", body={},
            headers={"Origin": "https://evil.example"})
        self.assertEqual(status, 403)


class EngineOnTheWireTests(unittest.TestCase):
    """I4 — the status route reports the engine that really ran the job."""

    def setUp(self):
        self.service = asr_worker
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(str(Path(self._tmp.name) / "jobs"))
        patcher = mock.patch.object(asr_worker, "_STORE", self.store)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.surface = _Surface()
        self.addCleanup(self.surface.close)

    def test_a_cloud_job_reports_its_provider_and_mode(self):
        job_id = self.service.new_job(WATCH, "groq", "sk-SECRET", "whisper-large-v3-turbo")
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        _status, payload = self.surface.request(f"/asr/{job_id}")
        self.assertEqual(payload.get("provider"), "groq")
        self.assertEqual(payload.get("mode"), "cloud")

    def test_a_local_job_reports_the_local_mode(self):
        job_id = self.service.new_job(WATCH, "", "", "")
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        _status, payload = self.surface.request(f"/asr/{job_id}")
        self.assertEqual(payload.get("mode"), "local")
        self.assertEqual(payload.get("provider"), "")

    def test_the_engine_survives_a_service_restart(self):
        # unknown in memory, known on disk: the durable record must carry
        # the engine too, or the extension cannot label the result.
        job_id = self.service.new_job(WATCH, "siliconflow", "sk-SECRET", "SenseVoice")
        self.service.JOBS.pop(job_id, None)
        _status, payload = self.surface.request(f"/asr/{job_id}")
        self.assertEqual(payload.get("provider"), "siliconflow")
        self.assertEqual(payload.get("mode"), "cloud")


class CloudAuthFailureTests(unittest.TestCase):
    """I3 — a cloud 401/403 must not silently burn a full local GPU run."""

    def setUp(self):
        self.service = asr_worker
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(str(Path(self._tmp.name) / "jobs"))
        patcher = mock.patch.object(asr_worker, "_STORE", self.store)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _run(self, error):
        job_id = self.service.new_job(WATCH, "groq", "sk-SECRET", "whisper-large-v3-turbo")
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        source = Path(self._tmp.name) / "audio.mp3"
        source.write_bytes(b"0" * 64)

        def local_gpu(path, duration, job, store=None, job_id=None):
            """What the real local transcription leaves behind."""
            job["segments"] = [{"start": 0, "end": 1, "text": "local"}]
            job["progress"] = 100
            job["status"] = "done"
            job["message"] = "完成：1 段"

        with mock.patch.object(self.service, "download_audio",
                               return_value=(str(source), "Title", 5.0)), \
             mock.patch.object(self.service, "_post_transcription", side_effect=error), \
             mock.patch.object(self.service, "transcribe", side_effect=local_gpu) as local:
            self.service.process_job(job_id)
        return job_id, local

    def test_a_401_fails_the_job_and_never_runs_the_local_gpu(self):
        job_id, local_gpu = self._run(
            asr_cloud.CloudError("groq HTTP 401: invalid api key", status_code=401,
                                 retryable=False, text="invalid api key"))
        self.assertEqual(local_gpu.call_count, 0,
                         "a wrong key must not be paid for with a local GPU run")
        record = self.store.get(job_id)
        self.assertEqual(record["status"], "error")
        self.assertIn("401", record["error"])
        self.assertNotIn("sk-SECRET", record["error"], "the key is redacted from the message")
        self.assertIn("API Key", record["error"], "the message tells the user what to fix")

    def test_a_403_fails_the_job_and_never_runs_the_local_gpu(self):
        job_id, local_gpu = self._run(
            asr_cloud.CloudError("groq HTTP 403: forbidden", status_code=403,
                                 retryable=False, text="forbidden"))
        self.assertEqual(local_gpu.call_count, 0)
        self.assertEqual(self.store.get(job_id)["status"], "error")

    def test_a_transient_cloud_failure_still_falls_back(self):
        # The README's promise: only network errors, 429 and 5xx fall back.
        job_id, local_gpu = self._run(
            asr_cloud.CloudError("groq HTTP 503: busy", status_code=503, retryable=True))
        self.assertEqual(local_gpu.call_count, 1, "a transient failure falls back to the GPU")
        self.assertEqual(self.store.get(job_id)["status"], "done")


if __name__ == "__main__":
    unittest.main()
