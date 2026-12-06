"""Cloud chunk uploads run in parallel.

Each chunk is an independent HTTP round-trip. Sequential upload wastes the
whole round-trip latency per chunk; 3 concurrent uploads cut a long video's
cloud time to roughly one third, while cancellation and checkpoints stay
exactly as strict as before.
"""
import queue
import threading
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from DeepTubeAssistant import asr_worker
from DeepTubeAssistant.asr_jobs import JobCancelled, JobStore

WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


class ParallelUploadTests(unittest.TestCase):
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
            mock.patch.object(asr_worker, "CLOUD_QUEUE", queue.Queue()),
            mock.patch.object(asr_worker, "CLOUD_MAX_SECONDS", 900),
            mock.patch.object(asr_worker, "CLOUD_MAX_BYTES", 20_000_000),
        )
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def _chunks(self, count, length=60.0):
        from DeepTubeAssistant.asr_audio import AudioChunk
        return [AudioChunk(str(Path(self.media_root, f"c{i}.mp3")),
                           i * length, (i + 1) * length, i)
                for i in range(count)]

    def test_chunks_upload_in_parallel_and_merge_in_order(self):
        asr_worker.CLOUD_MAX_SECONDS = 10
        in_flight, max_parallel, started, lock = 0, 0, [], threading.Lock()

        def fake_post(path, provider, api_key, model, duration):
            nonlocal in_flight, max_parallel
            with lock:
                in_flight += 1
                max_parallel = max(max_parallel, in_flight)
                started.append(Path(path).name)
            time.sleep(0.05)
            with lock:
                in_flight -= 1
            return [{"start": 0, "end": 1, "text": Path(path).stem}]

        job = {"message": "", "progress": 0}
        with mock.patch.object(asr_worker, "prepare_audio_chunks",
                               return_value=self._chunks(4)), \
                mock.patch.object(asr_worker, "_post_transcription", fake_post):
            merged = asr_worker.transcribe_cloud(
                str(Path(self.media_root, "a.mp3")), "groq", "key", "", 240.0, job)

        self.assertGreaterEqual(max_parallel, 2,
                                "uploads must overlap, got serial execution")
        # completion order varies; the merged transcript stays time-ordered.
        self.assertEqual([item["text"] for item in merged],
                         ["c0", "c1", "c2", "c3"])

    def test_cancel_during_parallel_upload_stops_the_later_chunks(self):
        asr_worker.CLOUD_MAX_SECONDS = 10
        record = self.store.create(WATCH, "groq", "model")
        job_id = record["id"]
        uploaded = []
        uploaded_lock = threading.Lock()

        def fake_post(path, provider, api_key, model, duration):
            with uploaded_lock:
                uploaded.append(Path(path).name)
                if len(uploaded) == 1:
                    self.store.cancel(job_id)
            time.sleep(0.05)
            return [{"start": 0, "end": 1, "text": "x"}]

        job = {"message": "", "progress": 0}
        with mock.patch.object(asr_worker, "prepare_audio_chunks",
                               return_value=self._chunks(5)), \
                mock.patch.object(asr_worker, "_post_transcription", fake_post):
            with self.assertRaises(JobCancelled):
                asr_worker.transcribe_cloud(
                    "a.mp3", "groq", "key", "", 300.0, job,
                    store=self.store, job_id=job_id)

        # The first chunk finished; the cancelled job must not schedule the rest.
        self.assertLessEqual(len(uploaded), asr_worker.UPLOAD_WORKERS + 1)

    def test_a_failed_chunk_propagates_for_the_engine_chain(self):
        asr_worker.CLOUD_MAX_SECONDS = 10
        from DeepTubeAssistant.asr_cloud import CloudError

        def fake_post(path, provider, api_key, model, duration):
            if Path(path).name == "c2.mp3":
                raise CloudError("groq HTTP 500: boom", status_code=500)
            return [{"start": 0, "end": 1, "text": "x"}]

        job = {"message": "", "progress": 0}
        with mock.patch.object(asr_worker, "prepare_audio_chunks",
                               return_value=self._chunks(4)), \
                mock.patch.object(asr_worker, "_post_transcription", fake_post):
            with self.assertRaises(CloudError):
                asr_worker.transcribe_cloud("a.mp3", "groq", "key", "", 240.0, job)

    def test_cached_chunks_are_not_uploaded_even_in_parallel(self):
        asr_worker.CLOUD_MAX_SECONDS = 10
        record = self.store.create(WATCH, "groq", "model")
        job_id = record["id"]
        self.store.record_chunk(job_id, 0, 0.0, 60.0,
                                [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 0, "end": 1, "text": "fresh"}]

        job = {"message": "", "progress": 0}
        with mock.patch.object(asr_worker, "prepare_audio_chunks",
                               return_value=self._chunks(3)), \
                mock.patch.object(asr_worker, "_post_transcription", fake_post):
            merged = asr_worker.transcribe_cloud(
                "a.mp3", "groq", "key", "", 180.0, job,
                store=self.store, job_id=job_id)

        self.assertEqual(sorted(posted), ["c1.mp3", "c2.mp3"])
        self.assertEqual(merged[0]["text"], "cached")
        self.assertEqual(self.store.get(job_id)["next_chunk"], 3)


if __name__ == "__main__":
    unittest.main()
