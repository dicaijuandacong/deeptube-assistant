"""Queued jobs download their audio while the GPU transcribes another job.

The single GPU worker stays serial — two concurrent CUDA transcriptions
hard-crashed on this 6 GB laptop GPU before — but the yt-dlp download of the
NEXT queued job is pure network and safely overlaps the running one. These
tests pin that contract without any network or GPU.
"""
import queue
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from DeepTubeAssistant import asr_worker
from DeepTubeAssistant.asr_jobs import JobStore

WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


class PrefetchTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(str(Path(self._tmp.name) / "jobs"))
        self.media_root = str(Path(self._tmp.name) / "media")
        patches = (
            mock.patch.object(asr_worker, "_STORE", self.store),
            mock.patch.object(asr_worker, "MEDIA_ROOT", self.media_root),
            mock.patch.dict(asr_worker.JOBS, {}, clear=True),
            mock.patch.object(asr_worker, "JOB_QUEUE", queue.Queue()),
            mock.patch.object(asr_worker, "_WORKING", __import__("threading").Event()),
        )
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def _submit(self, url=WATCH):
        job_id = self.store.create(url, "", "")["id"]
        asr_worker.JOBS[job_id] = asr_worker._job_payload(job_id, url, "", "", "")
        return job_id

    def test_a_queued_job_downloads_while_the_gpu_is_busy(self):
        job_id = self._submit()
        downloaded = []

        def fake_download(url, target_dir):
            downloaded.append((url, target_dir))
            return (str(Path(target_dir) / "audio.webm"), "Title", 61)

        with mock.patch.object(asr_worker, "download_audio", fake_download):
            asr_worker._prefetch_download(job_id)

        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["_prefetch"], "done")
        self.assertEqual(job["_prefetch_data"][1:], ("Title", 61))
        self.assertIn("_prefetch", str(downloaded[0][1]),
                      "the prefetch must use its own staging directory")
        self.assertEqual(job["message"], "排队中…（音轨已提前下载，等 GPU 空闲）")
        self.assertEqual(job["status"], "queued")  # it did NOT start the GPU work

    def test_prefetch_does_not_run_twice_for_the_same_job(self):
        job_id = self._submit()
        calls = []

        def fake_download(url, target_dir):
            calls.append(1)
            return (str(Path(target_dir) / "audio.webm"), "T", 1)

        with mock.patch.object(asr_worker, "download_audio", fake_download):
            asr_worker._prefetch_download(job_id)
            asr_worker._prefetch_download(job_id)

        self.assertEqual(len(calls), 1)

    def test_a_cancelled_job_is_not_prefetched(self):
        job_id = self._submit()
        self.store.cancel(job_id)
        with mock.patch.object(asr_worker, "download_audio",
                               side_effect=AssertionError("must not download")):
            asr_worker._prefetch_download(job_id)
        self.assertNotIn("_prefetch", asr_worker.JOBS[job_id])

    def test_process_job_reuses_the_prefetched_audio(self):
        job_id = self._submit()
        staged = str(Path(self.media_root, job_id + "_prefetch", "audio.webm"))
        asr_worker.JOBS[job_id]["_prefetch"] = "done"
        asr_worker.JOBS[job_id]["_prefetch_data"] = (staged, "Title", 61)
        used = {}

        def fake_transcribe(path, duration, job, store=None, job_id=None):
            used["audio"] = path
            job.update(status="done", progress=100, message="done",
                       segments=[{"start": 0, "end": 1, "text": "hi"}], words=[])

        with mock.patch.object(asr_worker, "download_audio",
                               side_effect=AssertionError("must not download again")), \
                mock.patch.object(asr_worker, "transcribe", fake_transcribe):
            asr_worker.process_job(job_id)

        self.assertEqual(used["audio"], staged)
        self.assertEqual(self.store.get(job_id)["status"], "done")

    def test_a_failed_prefetch_falls_back_to_the_workers_own_download(self):
        job_id = self._submit()
        with mock.patch.object(asr_worker, "download_audio",
                               side_effect=RuntimeError("network down")):
            asr_worker._prefetch_download(job_id)
        self.assertEqual(asr_worker.JOBS[job_id]["_prefetch"], "failed")

        def fake_transcribe(path, duration, job, store=None, job_id=None):
            job.update(status="done", progress=100, message="done",
                       segments=[{"start": 0, "end": 1, "text": "hi"}], words=[])

        with mock.patch.object(asr_worker, "download_audio",
                               return_value=(str(Path(self.media_root) / "a.webm"),
                                             "T", 5)), \
                mock.patch.object(asr_worker, "transcribe", fake_transcribe):
            asr_worker.process_job(job_id)
        self.assertEqual(self.store.get(job_id)["status"], "done")

    def test_kick_starts_prefetches_only_while_the_gpu_is_busy(self):
        first = self._submit()
        second = self._submit("https://youtu.be/other")
        third = self._submit("https://youtu.be/third")
        with mock.patch.object(asr_worker, "_prefetch_download") as prefetch:
            asr_worker._kick_queued_prefetches()
            self.assertEqual(prefetch.call_count, 0)  # GPU idle: the worker
            # takes a queued job immediately; no prefetch is needed.
            asr_worker._WORKING.set()
            asr_worker._kick_queued_prefetches()
            self.assertEqual(
                sorted(call.args[0] for call in prefetch.call_args_list),
                sorted([first, second, third]))


class EngineLaneTests(unittest.TestCase):
    """"auto" routing and the parallel cloud lane."""

    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(str(Path(self._tmp.name) / "jobs"))
        patches = (
            mock.patch.object(asr_worker, "_STORE", self.store),
            mock.patch.dict(asr_worker.JOBS, {}, clear=True),
            mock.patch.object(asr_worker, "JOB_QUEUE", queue.Queue()),
            mock.patch.object(asr_worker, "CLOUD_QUEUE", queue.Queue()),
            mock.patch.object(asr_worker, "_WORKING", __import__("threading").Event()),
        )
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_auto_with_a_key_goes_to_groq_while_the_gpu_is_busy(self):
        asr_worker.JOBS["running00001"] = {
            "url": "https://youtu.be/a", "status": "transcribing", "mode": "local",
        }
        job_id = asr_worker.new_job(WATCH, "auto", "sk-KEY", "")
        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["provider"], "groq")
        self.assertEqual(job["mode"], "cloud")
        self.assertEqual(self.store.get(job_id)["provider"], "groq")
        self.assertEqual(asr_worker.CLOUD_QUEUE.qsize(), 1)
        self.assertEqual(asr_worker.JOB_QUEUE.qsize(), 0)

    def test_auto_with_a_key_stays_local_while_the_gpu_is_idle(self):
        job_id = asr_worker.new_job(WATCH, "auto", "sk-KEY", "")
        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["mode"], "local")
        self.assertEqual(asr_worker.JOB_QUEUE.qsize(), 1)
        self.assertEqual(asr_worker.CLOUD_QUEUE.qsize(), 0)

    def test_auto_without_a_key_stays_local_even_when_the_gpu_is_busy(self):
        asr_worker.JOBS["running00001"] = {
            "url": "https://youtu.be/a", "status": "transcribing", "mode": "local",
        }
        job_id = asr_worker.new_job(WATCH, "auto", "", "")
        self.assertEqual(asr_worker.JOBS[job_id]["mode"], "local")
        self.assertEqual(asr_worker.JOB_QUEUE.qsize(), 1)

    def test_an_explicit_cloud_engine_goes_to_the_cloud_lane(self):
        job_id = asr_worker.new_job(WATCH, "groq", "sk-KEY", "")
        self.assertEqual(asr_worker.JOBS[job_id]["mode"], "cloud")
        self.assertEqual(asr_worker.CLOUD_QUEUE.qsize(), 1)


if __name__ == "__main__":
    unittest.main()
