"""The "smart" engine: cheapest-first chain with automatic failover.

Free quality engine first (SiliconFlow SenseVoice), then the fastest
(Groq), then the credited OpenAI account, and the local GPU only as the
always-available last resort. Keys live in memory only.
"""
import json
import queue
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from DeepTubeAssistant import asr_worker
from DeepTubeAssistant.asr_jobs import JobStore

WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


class SmartEngineTests(unittest.TestCase):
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
            mock.patch.object(asr_worker, "_WORKING", __import__("threading").Event()),
        )
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def _audio(self):
        source = Path(self.media_root)
        source.mkdir(parents=True, exist_ok=True)
        audio = source / "a.mp3"
        audio.write_bytes(b"x")
        return str(audio)

    def test_smart_without_any_key_stays_local(self):
        job_id = asr_worker.new_job(WATCH, "smart", "", "", engines={})
        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["mode"], "local")
        self.assertEqual(asr_worker.JOB_QUEUE.qsize(), 1)

    def test_smart_picks_the_free_engine_before_the_fast_one(self):
        job_id = asr_worker.new_job(WATCH, "smart", "", "", engines={
            "groq": "gsk-G", "openai": "sk-O", "siliconflow": "sk-S",
        })
        job = asr_worker.JOBS[job_id]
        self.assertEqual(job["provider"], "siliconflow")
        self.assertEqual(job["mode"], "cloud")
        self.assertEqual(asr_worker.CLOUD_QUEUE.qsize(), 1)
        self.assertEqual([p for p, _ in job["engine_chain"]], ["groq", "openai"])

    def test_a_failing_engine_switches_to_the_next_one(self):
        job_id = asr_worker.new_job(WATCH, "smart", "", "", engines={
            "siliconflow": "sk-S", "groq": "gsk-G",
        })
        switches = []

        def fake_cloud(path, provider, api_key, model, duration, job,
                       store=None, job_id=None):
            switches.append(provider)
            if provider == "siliconflow":
                from DeepTubeAssistant.asr_cloud import CloudError
                raise CloudError("siliconflow HTTP 401: bad key", status_code=401,
                                 retryable=False)
            job.update(words=[])
            return [{"start": 0, "end": 1, "text": "好"}] * 3

        with mock.patch.object(asr_worker, "download_audio",
                               return_value=(self._audio(), "T", 5)), \
                mock.patch.object(asr_worker, "transcribe_cloud", fake_cloud), \
                mock.patch.object(asr_worker, "transcribe",
                                  side_effect=AssertionError("local must not run")):
            asr_worker.process_job(job_id)

        self.assertEqual(switches, ["siliconflow", "groq"])
        record = self.store.get(job_id)
        self.assertEqual(record["provider"], "groq")
        self.assertEqual(record["status"], "done")
        self.assertIn("改用 groq", record["message"])

    def test_client_error_on_the_last_engine_fails_without_local(self):
        job_id = asr_worker.new_job(WATCH, "smart", "", "", engines={
            "siliconflow": "sk-S",
        })

        def fake_cloud(*args, **kwargs):
            from DeepTubeAssistant.asr_cloud import CloudError
            raise CloudError("siliconflow HTTP 401: bad key", status_code=401,
                             retryable=False)

        with mock.patch.object(asr_worker, "download_audio",
                               return_value=(self._audio(), "T", 5)), \
                mock.patch.object(asr_worker, "transcribe_cloud", fake_cloud), \
                mock.patch.object(asr_worker, "transcribe",
                                  side_effect=AssertionError("local must not run")):
            asr_worker.process_job(job_id)

        self.assertEqual(self.store.get(job_id)["status"], "error")
        self.assertIn("API Key", self.store.get(job_id)["error"])

    def test_the_engine_chain_with_keys_never_reaches_the_disk(self):
        job_id = asr_worker.new_job(WATCH, "smart", "", "", engines={
            "siliconflow": "sk-SECRET-A", "groq": "gsk-SECRET-B",
        })
        def fake_cloud(path, provider, api_key, model, duration, job,
                       store=None, job_id=None):
            job.update(words=[])
            return [{"start": 0, "end": 1, "text": "好"}]

        with mock.patch.object(asr_worker, "download_audio",
                               return_value=(self._audio(), "T", 5)), \
                mock.patch.object(asr_worker, "transcribe_cloud", fake_cloud):
            asr_worker.process_job(job_id)

        raw = Path(self.store.path(job_id)).read_text(encoding="utf-8")
        self.assertNotIn("SECRET-A", raw)
        self.assertNotIn("SECRET-B", raw)
        self.assertNotIn("engine_chain", raw)
        self.assertEqual(json.loads(raw)["provider"], "siliconflow")


if __name__ == "__main__":
    unittest.main()
