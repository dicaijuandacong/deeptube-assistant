"""GPU protection: the whisper model must not squat the small 6 GB card.

The model loads lazily (only when a local job really needs it) and unloads
itself after idle, so the GPU stays free for everything else the user runs.
"""
import time
import unittest
from unittest import mock

from DeepTubeAssistant import asr_worker


class GpuProtectTests(unittest.TestCase):
    def setUp(self):
        patches = (
            mock.patch.object(asr_worker, "_MODEL", object()),
            mock.patch.object(asr_worker, "_DEVICE", "cuda"),
            mock.patch.object(asr_worker, "_LAST_LOCAL_ACTIVE", time.time()),
            mock.patch.object(asr_worker, "_WORKING", __import__("threading").Event()),
        )
        for patcher in patches:
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_an_idle_model_is_unloaded_and_the_device_resets(self):
        asr_worker._LAST_LOCAL_ACTIVE = time.time() - asr_worker._MODEL_IDLE_SECONDS - 5
        self.assertTrue(asr_worker.maybe_unload_model())
        self.assertIsNone(asr_worker._MODEL)
        self.assertEqual(asr_worker._DEVICE, "cpu")

    def test_a_running_local_job_blocks_the_unload(self):
        asr_worker._LAST_LOCAL_ACTIVE = time.time() - 99999
        asr_worker._WORKING.set()
        self.assertFalse(asr_worker.maybe_unload_model())
        self.assertIsNotNone(asr_worker._MODEL)

    def test_recent_local_activity_keeps_the_model_warm(self):
        asr_worker._LAST_LOCAL_ACTIVE = time.time()
        self.assertFalse(asr_worker.maybe_unload_model())
        self.assertIsNotNone(asr_worker._MODEL)

    def test_transcribing_marks_local_activity(self):
        seen = {}

        def fake_get_model():
            seen["ts"] = asr_worker._LAST_LOCAL_ACTIVE
            raise RuntimeError("stop here")

        asr_worker._LAST_LOCAL_ACTIVE = 0
        with mock.patch.object(asr_worker, "get_model", fake_get_model), \
                self.assertRaises(RuntimeError):
            asr_worker.transcribe("x.mp3", 1, {"progress": 0, "message": ""})
        # The timestamp must be refreshed BEFORE the model is touched, or a
        # reaper thread could rip the model out mid-transcription.
        self.assertGreater(seen["ts"], 0)


if __name__ == "__main__":
    unittest.main()
