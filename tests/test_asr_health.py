"""Task 7 tests — ``/health`` says WHERE the service runs from, and the port
is selectable for tests.

The standalone runtime smoke check (``scripts/setup_asr_runtime.ps1``) and
the acceptance harness (``tests/v08_acceptance.py``) both have to prove that
the service answering on 127.0.0.1 is the one THEY started:

* the interpreter must be the standalone runtime, not whatever ``python``
  happens to be first on PATH, and
* the service source must be the extension folder under test.

``/health`` therefore reports the interpreter path (``python``), the folder
of the service modules (``sourceDir``) and whether bytecode writing is
switched off (``noBytecode``). ``DTA_ASR_PORT`` lets a test start the real
service next to a running one instead of on the production port 8767.

No network, no GPU and no real API key are needed.

Run from the workspace root:
    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \
        python -m unittest tests.test_asr_health -v
"""
import importlib
import json
import os
import subprocess
import sys
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from DeepTubeAssistant import asr_http, asr_service, asr_worker

#: A port that is valid and never the production port.
TEST_PORT = 18767


def get_health(port: int) -> dict:
    """``GET /health`` from a loopback server, bypassing every proxy."""
    request = urllib.request.Request(f"http://127.0.0.1:{port}/health")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


class HealthPayloadTests(unittest.TestCase):
    """The ``/health`` payload describes the running service itself."""

    def test_health_reports_the_interpreter_and_the_source_folder(self):
        health = asr_worker.health()
        self.assertEqual(Path(health["python"]).resolve(), Path(sys.executable).resolve())
        self.assertEqual(
            Path(health["sourceDir"]).resolve(),
            Path(asr_worker.__file__).resolve().parent,
        )

    def test_health_reports_whether_bytecode_writing_is_off(self):
        health = asr_worker.health()
        self.assertIs(health["noBytecode"], sys.dont_write_bytecode)

    def test_health_separates_the_device_from_the_loaded_model(self):
        # Before the model is loaded the device is only a default; the flag
        # says whether a model is really on it.
        with mock.patch.object(asr_worker, "_MODEL", None), \
                mock.patch.object(asr_worker, "_DEVICE", "cpu"):
            health = asr_worker.health()
            self.assertFalse(health["modelLoaded"])
            self.assertEqual(health["device"], "cpu")
        with mock.patch.object(asr_worker, "_MODEL", object()), \
                mock.patch.object(asr_worker, "_DEVICE", "cuda"):
            health = asr_worker.health()
            self.assertTrue(health["modelLoaded"])
            self.assertEqual(health["device"], "cuda")

    def test_the_default_model_is_turbo_in_a_fresh_process(self):
        root = Path(asr_worker.__file__).resolve().parent.parent
        env = dict(os.environ)
        env.pop("DTA_ASR_MODEL", None)
        env["PYTHONPATH"] = str(root) + os.pathsep + env.get("PYTHONPATH", "")
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", "-B", "-c",
             "from DeepTubeAssistant import asr_worker; print(asr_worker.MODEL_NAME)"],
            cwd=root, env=env, capture_output=True, text=True, encoding="utf-8",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "turbo")

    def test_health_keeps_the_fields_the_extension_and_the_bat_rely_on(self):
        health = asr_worker.health()
        for key in ("ok", "model", "device", "busy"):
            self.assertIn(key, health)
        self.assertIs(health["ok"], True)
        self.assertIsInstance(health["busy"], bool)

    def test_the_health_route_serves_the_same_payload(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), asr_http.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            payload = get_health(server.server_address[1])
        finally:
            server.shutdown()
            server.server_close()
        expected = asr_worker.health()
        self.assertEqual(payload, expected)
        self.assertEqual(
            Path(payload["sourceDir"]).resolve(),
            Path(asr_service.__file__).resolve().parent,
            "the service entry script lives in the reported folder",
        )


class ServicePortTests(unittest.TestCase):
    """``DTA_ASR_PORT`` selects the port; the default stays 8767."""

    def _port_with(self, value):
        env = dict(os.environ)
        env.pop("DTA_ASR_PORT", None)
        if value is not None:
            env["DTA_ASR_PORT"] = value
        with mock.patch.dict(os.environ, env, clear=True):
            return importlib.reload(asr_service).PORT

    def tearDown(self):
        importlib.reload(asr_service)  # back to the real environment

    def test_the_default_port_is_the_one_the_extension_talks_to(self):
        self.assertEqual(self._port_with(None), 8767)

    def test_the_environment_selects_another_port(self):
        self.assertEqual(self._port_with(str(TEST_PORT)), TEST_PORT)

    def test_an_unusable_value_falls_back_to_the_default(self):
        for value in ("", "  ", "abc", "0", "-5", "70000"):
            self.assertEqual(self._port_with(value), 8767, f"DTA_ASR_PORT={value!r}")


if __name__ == "__main__":
    unittest.main()
