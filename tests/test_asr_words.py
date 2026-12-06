"""Word-level timestamp contracts for local ASR and durable job results.

These tests use stand-ins only for the GPU model and media download. The real
transcription orchestration and JobStore persistence stay under test.
"""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from DeepTubeAssistant import asr_cloud, asr_worker
from DeepTubeAssistant.asr_jobs import JobStore


WATCH = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


class LocalWordTests(unittest.TestCase):
    @mock.patch.object(asr_worker, "get_model", return_value=object())
    def test_vad_retry_keeps_the_words_from_the_successful_pass(self, _get_model):
        calls = []
        segments = [
            SimpleNamespace(
                start=0.0, end=1.25, text=" hello ",
                words=[SimpleNamespace(word=" hello", start=0.0, end=0.5)],
            ),
            SimpleNamespace(
                start=1.25, end=2.5, text="world",
                words=[SimpleNamespace(word="world", start=1.25, end=2.0)],
            ),
        ]

        class Pipeline:
            def __init__(self, model):
                self.model = model

            def transcribe(self, _path, **kwargs):
                calls.append(kwargs["vad_filter"])
                if kwargs["vad_filter"]:
                    return [], SimpleNamespace(duration=10.0)
                return segments, SimpleNamespace(duration=10.0)

        job = {"progress": 0, "message": ""}
        with mock.patch("faster_whisper.BatchedInferencePipeline", Pipeline):
            try:
                asr_worker.transcribe("dummy.mp3", 10.0, job)
            except Exception as exc:  # turn the current NameError into a clear RED
                self.fail(f"local transcription raised {exc!r}")

        self.assertEqual(calls, [True, False])
        self.assertEqual(job["segments"], [
            {"start": 0.0, "end": 1.25, "text": "hello"},
            {"start": 1.25, "end": 2.5, "text": "world"},
        ])
        self.assertEqual(job["words"], [
            {"w": " hello", "s": 0.0, "e": 0.5},
            {"w": "world", "s": 1.25, "e": 2.0},
        ])


class JobWordPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        from DeepTubeAssistant.asr_jobs import JobStore

        self.store = JobStore(str(Path(self.tmp.name) / "jobs"))
        self.media_root = str(Path(self.tmp.name) / "media")
        for patcher in (
            mock.patch.object(asr_worker, "get_store", return_value=self.store),
            mock.patch.object(asr_worker, "MEDIA_ROOT", self.media_root),
            mock.patch.dict(asr_worker.JOBS, {}, clear=True),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_process_job_persists_the_words_with_the_finished_segments(self):
        record = self.store.create(WATCH, "", "")
        job_id = record["id"]
        asr_worker.JOBS[job_id] = asr_worker._job_payload(
            job_id, WATCH, "", "", "", record,
        )
        audio = Path(self.media_root) / job_id / "audio.mp3"
        audio.parent.mkdir(parents=True, exist_ok=True)
        audio.write_bytes(b"test audio")
        words = [{"w": "hello", "s": 0.0, "e": 0.5}]

        def fake_transcribe(_path, _duration, job, store=None, job_id=None):
            job.update(
                status="done", progress=100, message="done",
                segments=[{"start": 0.0, "end": 1.0, "text": "hello"}],
                words=words,
            )

        with mock.patch.object(asr_worker, "download_audio",
                               return_value=(str(audio), "title", 5.0)), \
                mock.patch.object(asr_worker, "transcribe", fake_transcribe):
            asr_worker.process_job(job_id)

        stored = self.store.get(job_id)
        self.assertEqual(stored["status"], "done")
        # The persisted lines are re-cut from the word timings, so their
        # timestamps track the words, not the pre-cut segment.
        self.assertEqual(stored["segments"], [
            {"start": 0.0, "end": 0.5, "text": "hello"},
        ])
        self.assertEqual(stored.get("words"), words)


class CloudWordTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source = Path(self.tmp.name) / "source.mp3"
        self.source.write_bytes(b"test audio")

    def test_post_transcription_preserves_segments_and_provider_words(self):
        payload = {
            "segments": [{"start": 0.0, "end": 1.0, "text": " hello "}],
            "words": [{"word": "hello", "start": 0.0, "end": 0.5}],
        }
        with mock.patch.object(asr_worker, "transcribe_chunk", return_value=payload):
            result = asr_worker._post_transcription("x", "groq", "key", "model", 5.0)

        self.assertEqual(result, {
            "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
            "words": [{"w": "hello", "s": 0.0, "e": 0.5}],
        })

    def test_word_upload_parameter_is_limited_to_capable_providers(self):
        seen = {}

        def fake_post(_url, **kwargs):
            seen[kwargs["data"]["model"]] = kwargs["data"]
            return SimpleNamespace(status_code=200, text="", json=lambda: {"segments": []})

        opener = asr_cloud.build_opener()
        with mock.patch("requests.post", side_effect=fake_post):
            for provider in ("groq", "openai", "siliconflow"):
                opener(str(self.source), provider, "key", "", 10)

        self.assertEqual(seen["whisper-large-v3-turbo"]["timestamp_granularities[]"],
                         ["segment", "word"])
        self.assertEqual(seen["whisper-1"]["timestamp_granularities[]"],
                         ["segment", "word"])
        self.assertNotIn("timestamp_granularities[]", seen["FunAudioLLM/SenseVoiceSmall"])

    def test_chunked_cloud_words_get_source_offsets_without_changing_segments_contract(self):
        chunks = [
            SimpleNamespace(path="second.mp3", start=10.0, end=20.0, index=1),
            SimpleNamespace(path="first.mp3", start=0.0, end=10.0, index=0),
        ]
        results = {
            "first.mp3": {
                "segments": [{"start": 1.0, "end": 2.0, "text": "first"}],
                "words": [{"w": "first", "s": 1.0, "e": 1.5}],
            },
            "second.mp3": {
                "segments": [{"start": 2.0, "end": 3.0, "text": "second"}],
                "words": [{"w": "second", "s": 2.0, "e": 2.5}],
            },
        }
        job = {"message": "", "progress": 0}
        with mock.patch.object(asr_worker, "CLOUD_MAX_SECONDS", 10), \
                mock.patch.object(asr_worker, "prepare_audio_chunks", return_value=chunks), \
                mock.patch.object(asr_worker, "_post_transcription",
                                  side_effect=lambda path, *args: results[path]):
            try:
                merged = asr_worker.transcribe_cloud(
                    str(self.source), "groq", "key", "model", 20.0, job,
                )
            except Exception as exc:
                self.fail(f"cloud chunk merge raised {exc!r}")

        self.assertEqual(merged, [
            {"start": 1.0, "end": 2.0, "text": "first"},
            {"start": 12.0, "end": 13.0, "text": "second"},
        ])
        self.assertEqual(job["words"], [
            {"w": "first", "s": 1.0, "e": 1.5},
            {"w": "second", "s": 12.0, "e": 12.5},
        ])

    def test_short_cloud_words_survive_a_checkpoint_and_resume(self):
        store = JobStore(str(Path(self.tmp.name) / "jobs"))
        record = store.create(WATCH, "groq", "model")
        job_id = record["id"]
        result = {
            "segments": [{"start": 0.0, "end": 1.0, "text": "cached"}],
            "words": [{"w": "cached", "s": 0.0, "e": 0.5}],
        }
        with mock.patch.object(asr_worker, "_post_transcription", return_value=result):
            first_job = {"message": "", "progress": 0}
            first = asr_worker.transcribe_cloud(
                str(self.source), "groq", "key", "model", 5.0, first_job,
                store=store, job_id=job_id,
            )

        self.assertEqual(first, result["segments"])
        self.assertEqual(first_job["words"], result["words"])
        with mock.patch.object(asr_worker, "_post_transcription",
                               side_effect=AssertionError("resume uploaded again")):
            resumed_job = {"message": "", "progress": 0}
            resumed = asr_worker.transcribe_cloud(
                str(self.source), "groq", "key", "model", 5.0, resumed_job,
                store=store, job_id=job_id,
            )
        self.assertEqual(resumed, result["segments"])
        self.assertEqual(resumed_job["words"], result["words"])


if __name__ == "__main__":
    unittest.main()
