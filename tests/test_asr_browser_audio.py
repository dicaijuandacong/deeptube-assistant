"""The browser lane: audio fetched from a deciphered googlevideo URL.

YouTube walls anonymous page traffic ("confirm you're not a bot"); a cookie
jar goes stale within hours. The durable fix is the URL the user's own
browser is streaming: the service downloads it straight from the CDN —
no youtube.com page hit, so the wall never applies.
"""
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "DeepTubeAssistant"))
import asr_worker  # noqa: E402


class FakeResponse:
    def __init__(self, chunks, ctype="audio/webm"):
        self.chunks = list(chunks)
        self.headers = {"Content-Type": ctype}
        self.status_code = 200

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def raise_for_status(self):
        pass

    def iter_content(self, chunk_size):
        while self.chunks:
            yield self.chunks.pop(0)


class DownloadDirectTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_refuses_anything_but_googlevideo(self):
        for url in ("https://evil.example.com/videoplayback?x=1",
                    "https://googlevideo.com.evil.example.com/a",
                    "https://evil.example.com/googlevideo.com/x",
                    "https://evil.example.com/?u=https://googlevideo.com/y"):
            with self.assertRaises(ValueError):
                asr_worker.download_audio_direct(url, self.tmp)

    def test_accepts_real_googlevideo_hosts(self):
        ok = "https://rr4---sn-abc.googlevideo.com/videoplayback?itag=250"
        with mock.patch.object(asr_worker.requests, "get",
                               return_value=FakeResponse([b"x" * 8192])):
            path, title, duration = asr_worker.download_audio_direct(ok, self.tmp)
        self.assertTrue(path.endswith(".webm"))
        self.assertEqual((title, duration), ("", 0.0))

    def test_content_type_decides_the_extension(self):
        url = "https://x.googlevideo.com/videoplayback?itag=140"
        with mock.patch.object(asr_worker.requests, "get",
                               return_value=FakeResponse([b"x" * 8192], "audio/mp4")):
            path, _t, _d = asr_worker.download_audio_direct(url, self.tmp)
        self.assertTrue(path.endswith(".m4a"))

    def test_an_error_page_is_not_audio(self):
        url = "https://x.googlevideo.com/videoplayback?itag=250"
        with mock.patch.object(asr_worker.requests, "get",
                               return_value=FakeResponse([b"denied"])):
            with self.assertRaises(RuntimeError):
                asr_worker.download_audio_direct(url, self.tmp)
        self.assertEqual(os.listdir(self.tmp), [], "the stub file was removed")

    def test_the_request_goes_through_the_proxy(self):
        url = "https://x.googlevideo.com/videoplayback?itag=250"
        with mock.patch.object(asr_worker.requests, "get",
                               return_value=FakeResponse([b"x" * 8192])) as get:
            asr_worker.download_audio_direct(url, self.tmp)
        proxies = get.call_args.kwargs["proxies"]
        self.assertEqual(proxies, {"http": asr_worker.PROXY, "https": asr_worker.PROXY})


class JobAudioFieldsTests(unittest.TestCase):
    def setUp(self):
        # The registry is module-global: without this, a job from an
        # earlier test makes the dedupe adopt it instead of creating a new
        # one (the "without fields" test would then never see its job).
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()

    def tearDown(self):
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()

    def test_new_job_keeps_the_browser_lane_fields(self):
        with mock.patch.object(asr_worker, "get_store") as gs:
            gs.return_value = mock.MagicMock()
            gs.return_value.get.return_value = None
            gs.return_value.create.return_value = {"id": "aaaaaaaaaaaa"}
            gs.return_value.update.return_value = {}
            job_id = asr_worker.new_job(
                "https://www.youtube.com/watch?v=abcDEFG1234",
                provider="groq", api_key="k", engines={"groq": "k"},
                audio_url="https://x.googlevideo.com/videoplayback?itag=250",
                audio_duration=1518.0, audio_itag=250, title="T")
        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["audio_url"], "https://x.googlevideo.com/videoplayback?itag=250")
        self.assertEqual(job["audio_duration"], 1518.0)
        self.assertEqual(job["audio_itag"], 250)
        self.assertEqual(job["title"], "T")

    def test_new_job_without_audio_fields_has_none(self):
        with mock.patch.object(asr_worker, "get_store") as gs:
            gs.return_value = mock.MagicMock()
            gs.return_value.get.return_value = None
            gs.return_value.create.return_value = {"id": "bbbbbbbbbbbb"}
            gs.return_value.update.return_value = {}
            job_id = asr_worker.new_job(
                "https://www.youtube.com/watch?v=abcDEFG1234",
                provider="groq", api_key="k", engines={"groq": "k"})
        self.assertNotIn("audio_url", asr_worker.JOBS[job_id])


class LaneSelectionTests(unittest.TestCase):
    """process_job prefers the browser lane and falls back to yt-dlp."""

    def setUp(self):
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()
        self.tmp = tempfile.mkdtemp()
        self.job_id = "cccccccccccc"
        self.job = {
            "id": self.job_id,
            "url": "https://www.youtube.com/watch?v=abcDEFG1234",
            "status": "queued", "progress": 0, "message": "",
            "provider": "groq", "api_key": "k", "model": "",
            "engine_chain": [],
            "mode": "cloud",
            "audio_url": "https://x.googlevideo.com/videoplayback?itag=250",
            "audio_duration": 60.0, "audio_itag": 250, "title": "T",
        }
        asr_worker.JOBS[self.job_id] = self.job

    def tearDown(self):
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()

    def _run(self, direct_result):
        store = mock.MagicMock()
        store.is_cancelled.return_value = False
        store.get.return_value = {"chunks": []}

        class Denied(RuntimeError):
            status_code = 401  # terminal: never falls back to the local GPU

        def gpu_canary(*_a, **_k):
            raise AssertionError("a unit test must never touch the local GPU")

        with mock.patch.object(asr_worker, "get_store", return_value=store), \
                mock.patch.object(asr_worker, "download_audio_direct", direct_result), \
                mock.patch.object(
                    asr_worker, "download_audio",
                    mock.MagicMock(return_value=(os.path.join(self.tmp, "y.webm"),
                                                 "T2", 62.0))) as dl, \
                mock.patch.object(asr_worker, "transcribe", gpu_canary), \
                mock.patch.object(asr_worker, "transcribe_cloud",
                                  side_effect=Denied("key refused")):
            try:
                asr_worker.process_job(self.job_id)
            except RuntimeError:
                pass  # the 401 surfaces as a terminal "被拒绝" error
        return dl

    def test_browser_lane_wins_and_ytdlp_is_not_called(self):
        dl = self._run(mock.MagicMock(
            return_value=(os.path.join(self.tmp, "a.webm"), "", 0.0)))
        dl.assert_not_called()
        self.assertEqual(self.job["title"], "T")
        self.assertEqual(self.job["duration"], 60.0)

    def test_a_failed_lane_falls_back_to_ytdlp(self):
        dl = self._run(mock.MagicMock(side_effect=RuntimeError("url expired")))
        dl.assert_called_once()

    def test_no_lane_fields_means_plain_ytdlp(self):
        self.job.pop("audio_url")
        dl = self._run(mock.MagicMock())
        dl.assert_called_once()


class PrefetchLaneTests(unittest.TestCase):
    """A QUEUED local job's audio prefetch also prefers the browser lane:
    without it, no-caption videos without a cloud key still hit the wall
    while they wait for the GPU."""

    def setUp(self):
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()
        self.tmp = tempfile.mkdtemp()
        self.job_id = "dddddddddddd"
        self.job = {
            "id": self.job_id,
            "url": "https://www.youtube.com/watch?v=abcDEFG1234",
            "status": "queued", "progress": 0, "message": "",
            "provider": "", "api_key": "", "model": "",
            "mode": "local", "title": "T",
            "audio_url": "https://x.googlevideo.com/videoplayback?itag=250",
            "audio_duration": 60.0, "audio_itag": 250,
        }
        asr_worker.JOBS[self.job_id] = self.job

    def tearDown(self):
        asr_worker.JOBS.clear()
        asr_worker.JOB_QUEUE.queue.clear()
        asr_worker.CLOUD_QUEUE.queue.clear()

    def _prefetch(self):
        store = mock.MagicMock()
        store.is_cancelled.return_value = False
        with mock.patch.object(asr_worker, "get_store", return_value=store), \
                mock.patch.object(asr_worker, "_PREFETCH_SEMAPHORE"):
            asr_worker._prefetch_download(self.job_id)

    def test_prefetch_uses_the_browser_lane(self):
        direct = mock.MagicMock(
            return_value=(os.path.join(self.tmp, "p.webm"), "", 0.0))
        with mock.patch.object(asr_worker, "download_audio_direct", direct), \
                mock.patch.object(asr_worker, "download_audio") as dl:
            self._prefetch()
        direct.assert_called_once()
        dl.assert_not_called()
        self.assertEqual(self.job["_prefetch"], "done")
        self.assertEqual(self.job["title"], "T")

    def test_prefetch_falls_back_to_ytdlp_when_the_lane_fails(self):
        direct = mock.MagicMock(side_effect=RuntimeError("expired"))
        with mock.patch.object(asr_worker, "download_audio_direct", direct), \
                mock.patch.object(
                    asr_worker, "download_audio",
                    mock.MagicMock(return_value=(os.path.join(self.tmp, "y.webm"),
                                                 "T2", 62.0))):
            self._prefetch()
        self.assertEqual(self.job["_prefetch"], "done",
                         "the prefetch survives a dead lane via yt-dlp")

    def test_prefetch_without_lane_fields_is_plain_ytdlp(self):
        self.job.pop("audio_url")
        with mock.patch.object(asr_worker, "download_audio") as dl:
            self._prefetch()
        dl.assert_called_once()


if __name__ == "__main__":
    unittest.main()
