"""GET /asr/<id> exposes merged partial segments while a chunked job runs.

The panel shows these as provisional subtitles, so a long video starts
reading seconds after the first chunk lands instead of only at the end.
"""
import json
import os
import sys
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "DeepTubeAssistant"))
import asr_http  # noqa: E402
import asr_worker  # noqa: E402


def _get(port, path):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
        return json.load(resp)


class PartialSegmentsRouteTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), asr_http.Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def test_running_job_returns_merged_partial_segments_in_order(self):
        chunks = [
            {"index": 1, "start": 900.0, "end": 1200.0,
             "segments": [{"start": 5.0, "end": 9.0, "text": "后"}]},
            {"index": 0, "start": 0.0, "end": 900.0,
             "segments": [{"start": 1.0, "end": 3.0, "text": "先"}]},
        ]
        job = {"status": "transcribing", "progress": 40}
        store = mock.Mock()
        store.get.return_value = {"status": "transcribing", "chunks": chunks}
        with mock.patch.dict(asr_worker.JOBS, {"aa11bb22cc33": job}), \
                mock.patch.object(asr_worker, "get_store", return_value=store):
            payload = _get(self.port, "/asr/aa11bb22cc33")
        self.assertEqual(payload["status"], "transcribing")
        partial = payload["partialSegments"]
        self.assertEqual([s["text"] for s in partial], ["先", "后"])
        self.assertEqual(partial[1]["start"], 905.0, "chunk offset applied")

    def test_done_job_has_no_partial(self):
        chunks = [{"index": 0, "start": 0.0, "end": 900.0,
                   "segments": [{"start": 1.0, "end": 3.0, "text": "先"}]}]
        store = mock.Mock()
        store.get.return_value = {"status": "done", "chunks": chunks}
        job = {"status": "done", "segments": [{"start": 0, "end": 1, "text": "x"}]}
        with mock.patch.dict(asr_worker.JOBS, {"aa11bb22cc33": job}), \
                mock.patch.object(asr_worker, "get_store", return_value=store):
            payload = _get(self.port, "/asr/aa11bb22cc33")
        self.assertNotIn("partialSegments", payload)

    def test_disk_only_record_also_serves_partial(self):
        chunks = [{"index": 0, "start": 0.0, "end": 900.0,
                   "segments": [{"start": 1.0, "end": 3.0, "text": "先"}]}]
        store = mock.Mock()
        store.get.return_value = {"status": "transcribing", "chunks": chunks}
        with mock.patch.dict(asr_worker.JOBS, {}, clear=True), \
                mock.patch.object(asr_worker, "get_store", return_value=store):
            payload = _get(self.port, "/asr/aa11bb22cc33")
        self.assertEqual(payload["partialSegments"][0]["text"], "先")

    def test_no_chunks_no_partial(self):
        store = mock.Mock()
        store.get.return_value = {"status": "error", "chunks": []}
        with mock.patch.dict(asr_worker.JOBS, {}, clear=True), \
                mock.patch.object(asr_worker, "get_store", return_value=store):
            payload = _get(self.port, "/asr/aa11bb22cc33")
        self.assertEqual(payload["status"], "error")
        self.assertNotIn("partialSegments", payload)


if __name__ == "__main__":
    unittest.main()
