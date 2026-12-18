"""download_audio: one yt-dlp invocation, smallest stream, JSON metadata.

The cloud lane's wall time is dominated by the YouTube download, so the
selector prefers the smallest audio stream (everything is resampled to
16 kHz mono for ASR downstream anyway) and a single yt-dlp call does both
metadata and download.
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "DeepTubeAssistant"))
import asr_worker  # noqa: E402


class DownloadAudioTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.calls = []

    def _fake_run(self, payload, write_file=True, fail_first=False):
        def fake(cmd, timeout=None):
            self.calls.append(cmd)
            if fail_first and len(self.calls) == 1:
                return 1, "", "boom"
            if write_file:
                with open(os.path.join(self.tmp, "audio.opus"), "wb") as fh:
                    fh.write(b"opus-bytes")
            return 0, (payload if isinstance(payload, str) else json.dumps(payload)) + "\n", ""
        return fake

    def test_single_invocation_smallest_stream_and_metadata(self):
        with mock.patch.object(asr_worker, "_run",
                               self._fake_run({"title": "T", "duration": 42})):
            path, title, duration = asr_worker.download_audio("http://x", self.tmp)
        self.assertTrue(path.endswith("audio.opus"))
        self.assertEqual((title, duration), ("T", 42.0))
        self.assertEqual(len(self.calls), 1, "metadata and download must be one yt-dlp call")
        cmd = self.calls[0]
        selector = cmd[cmd.index("-f") + 1]
        # smallest direct-HTTPS stream first; HLS audio (plain `worstaudio`)
        # downloads fragment-by-fragment and is far slower
        self.assertIn("abr<=64", selector)
        self.assertIn("protocol^=https", selector)
        self.assertNotIn("worstaudio", selector)
        self.assertIn("--print-json", cmd)

    def test_unparseable_metadata_still_returns_the_file(self):
        with mock.patch.object(asr_worker, "_run", self._fake_run("not json at all")):
            path, title, duration = asr_worker.download_audio("http://x", self.tmp)
        self.assertTrue(path.endswith("audio.opus"))
        self.assertEqual((title, duration), ("", 0.0))

    def test_non_dict_metadata_still_returns_the_file(self):
        with mock.patch.object(asr_worker, "_run", self._fake_run(None)):
            path, _t, _d = asr_worker.download_audio("http://x", self.tmp)
        self.assertTrue(path.endswith("audio.opus"))

    def test_success_without_a_file_is_a_failure(self):
        with mock.patch.object(asr_worker, "_run", self._fake_run({}, write_file=False)):
            with self.assertRaises(RuntimeError):
                asr_worker.download_audio("http://x", self.tmp)

    def test_proxy_attempt_precedes_direct(self):
        with mock.patch.object(asr_worker, "PROXY", "http://127.0.0.1:10809"), \
                mock.patch.object(asr_worker, "_run", self._fake_run({}, fail_first=True)):
            path, _t, _d = asr_worker.download_audio("http://x", self.tmp)
        self.assertTrue(path.endswith("audio.opus"))
        self.assertEqual(len(self.calls), 2)
        self.assertIn("--proxy", self.calls[0])
        self.assertNotIn("--proxy", self.calls[1])

    def test_cookies_file_is_passed_when_present(self):
        with mock.patch.object(asr_worker, "COOKIES_FILE", r"C:\somewhere\yt-cookies.txt"), \
                mock.patch.object(asr_worker, "_run", self._fake_run({})):
            asr_worker.download_audio("http://x", self.tmp)
        cmd = self.calls[0]
        self.assertIn("--cookies", cmd)
        self.assertEqual(cmd[cmd.index("--cookies") + 1], r"C:\somewhere\yt-cookies.txt")

    def test_no_cookies_flag_without_a_file(self):
        with mock.patch.object(asr_worker, "COOKIES_FILE", None), \
                mock.patch.object(asr_worker, "_run", self._fake_run({})):
            asr_worker.download_audio("http://x", self.tmp)
        self.assertNotIn("--cookies", self.calls[0])

    def test_bot_wall_gets_a_self_help_message(self):
        wall = ("ERROR: [youtube] xyz: Sign in to confirm you're not a bot. "
                "Use --cookies-from-browser or --cookies for the authentication.")
        def failing(cmd, timeout=None):
            self.calls.append(cmd)
            return 1, "", wall
        with mock.patch.object(asr_worker, "COOKIES_FILE", None), \
                mock.patch.object(asr_worker, "_run", failing), \
                mock.patch.object(asr_worker, "PROXY", ""):
            with self.assertRaises(RuntimeError) as ctx:
                asr_worker.download_audio("http://x", self.tmp)
        self.assertIn("机器人墙", str(ctx.exception))
        self.assertIn("runtime", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
