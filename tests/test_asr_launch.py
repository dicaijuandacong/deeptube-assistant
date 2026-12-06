"""Tests — the launcher runs the service on the STANDALONE runtime and never
writes bytecode into the extension directory.

``start_asr.bat`` must not depend on whatever ``python`` happens to be first
on PATH: the service runs on ``runtime\\asr-venv`` (created by
``scripts/setup_asr_runtime.ps1``, outside the loaded extension folder) with
``-B``, so no ``__pycache__`` ever lands next to the sources Chrome loads.
When the runtime is missing the launcher has to say so instead of falling
back to a system interpreter.

The launch test needs the standalone runtime; without it that ONE test is
skipped with the command that creates it (the static tests still run).

Run from the workspace root:
    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \\
        python -m unittest tests.test_asr_launch -v
"""
import json
import os
import re
import shutil
import socket
import subprocess
import time
import unittest
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory

EXTENSION = Path(__file__).resolve().parents[1] / "DeepTubeAssistant"
BAT = EXTENSION / "start_asr.bat"
#: A launch line: "<anything>\\Scripts\\python[w].exe" <args>
LAUNCH_LINE = re.compile(r'^\s*"([^"]*\\Scripts\\pythonw?\.exe)"\s+(.*?)\s*$', re.IGNORECASE)
#: A bare interpreter call — exactly what the launcher must NOT do any more.
BARE_INTERPRETER = re.compile(r'^\s*(?:start\s+"?)?pythonw?(?:\.exe)?"?\s', re.IGNORECASE)


def launch_lines(bat_text):
    """The interpreter launch lines of the bat: [(interpreter, args), ...]."""
    found = []
    for line in bat_text.splitlines():
        match = LAUNCH_LINE.match(line)
        if match:
            found.append((match.group(1), match.group(2)))
    return found


def clean_env(**extra):
    """The environment of the launched bat: no inherited bytecode prefix."""
    env = {key: value for key, value in os.environ.items()
           if key != "PYTHONPYCACHEPREFIX"}
    env.update(extra)
    return env


def run_bat(bat, cwd, env, timeout=20):
    """Run the launcher the way Explorer does (``cmd /c``); returns the process.

    ``stdin`` is NUL so a ``pause`` in the script returns immediately.
    """
    return subprocess.Popen(
        [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c", str(bat)],
        cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )


def output_of(proc, timeout):
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        out, _ = proc.communicate(timeout=10)
    return out.decode("utf-8", errors="replace")


def bytecode_under(folder):
    caches = sorted(str(path) for path in Path(folder).rglob("__pycache__"))
    files = sorted(str(path) for path in Path(folder).rglob("*.pyc"))
    return caches, files


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def port_open(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.3)
        try:
            probe.connect(("127.0.0.1", port))
        except OSError:
            return False
        return True


def get_health(port, timeout=3):
    request = urllib.request.Request(f"http://127.0.0.1:{port}/health")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def kill_tree(pid):
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                   capture_output=True, check=False)


def standalone_runtime():
    """The runtime python the launcher would find for THIS extension folder."""
    candidates = [os.environ.get("DTA_ASR_RUNTIME") or "",
                  str(EXTENSION.parent / "runtime" / "asr-venv"),
                  str(EXTENSION.parent.parent / "runtime" / "asr-venv")]
    for candidate in candidates:
        if candidate and Path(candidate, "Scripts", "python.exe").is_file():
            return Path(candidate).resolve()
    return None


def copy_extension(target):
    """A clean copy of the extension (no bytecode copied, nothing cached)."""
    shutil.copytree(EXTENSION, target,
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


class LauncherShapeTests(unittest.TestCase):
    """What the launcher must look like, whatever machine it runs on."""

    def test_the_only_interpreter_is_the_standalone_runtime_with_B(self):
        lines = launch_lines(BAT.read_text(encoding="utf-8"))
        self.assertEqual(len(lines), 1, f"launch lines: {lines}")
        interpreter, args = lines[0]
        self.assertTrue(interpreter.lower().endswith("\\scripts\\python.exe"),
                        f"not the runtime interpreter: {interpreter}")
        self.assertIn("-B", args.split(), f"no -B on the launch line: {args}")
        self.assertTrue(args.endswith("asr_service.py"), args)

    def test_no_bare_system_interpreter_is_called_any_more(self):
        for line in BAT.read_text(encoding="utf-8").splitlines():
            self.assertFalse(BARE_INTERPRETER.match(line), f"bare interpreter: {line!r}")

    def test_a_missing_runtime_points_at_the_setup_script(self):
        with TemporaryDirectory() as tmp:
            copy = Path(tmp) / "DeepTubeAssistant"
            copy_extension(copy)
            # no runtime next to the copy and no override: the launcher has to
            # explain the situation instead of starting something else
            env = clean_env()
            env.pop("DTA_ASR_RUNTIME", None)
            proc = run_bat(copy / "start_asr.bat", copy, env)
            out = output_of(proc, timeout=20)
            caches, files = bytecode_under(copy)
        self.assertEqual(proc.returncode, 1, f"exit code {proc.returncode}: {out}")
        self.assertIn("runtime", out.lower())
        self.assertIn("setup_asr_runtime.ps1", out)
        self.assertEqual((caches, files), ([], []))

    def test_the_launch_command_does_not_depend_on_an_inherited_cache_prefix(self):
        # the bat must be self-sufficient: it may not rely on the caller
        # setting PYTHONPYCACHEPREFIX
        bat = BAT.read_text(encoding="utf-8").lower()
        self.assertNotIn("pycacheprefix", bat.split("python")[0])

    def test_the_extension_directory_holds_no_bytecode(self):
        # the project constraint: no __pycache__ may live inside the
        # extension directory (Chrome loads that folder as-is)
        caches, files = bytecode_under(EXTENSION)
        self.assertEqual(caches, [], f"bytecode cache inside the extension: {caches}")
        self.assertEqual(files, [], f"bytecode inside the extension: {files}")


class LauncherRuntimeTests(unittest.TestCase):
    """The launcher really starts the service — on the runtime, with -B."""

    def test_the_bat_starts_the_service_on_the_runtime_without_bytecode(self):
        runtime = standalone_runtime()
        if runtime is None:
            self.skipTest(
                "standalone runtime missing — create it with "
                "powershell -ExecutionPolicy Bypass -File scripts/setup_asr_runtime.ps1"
            )
        port = free_port()
        with TemporaryDirectory() as tmp:
            copy = Path(tmp) / "DeepTubeAssistant"
            copy_extension(copy)
            # The service of the copy must not share the checkpoints of a
            # real service (it would re-queue the jobs found there).
            jobs = Path(tmp) / "jobs"
            env = clean_env(
                DTA_ASR_RUNTIME=str(runtime), DTA_ASR_PORT=str(port),
                DTA_ASR_JOBS_DIR=str(jobs), PYTHONUTF8="1",
            )
            proc = run_bat(copy / "start_asr.bat", copy, env)
            health = None
            try:
                deadline = time.monotonic() + 90
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        break  # the launcher exited: nothing will listen
                    try:
                        health = get_health(port)
                        break
                    except OSError:
                        time.sleep(0.25)
                self.assertIsNone(proc.poll(), "the launcher exited before the service answered")
                self.assertIsNotNone(health, "the service did not answer /health within 90 s")
            finally:
                if proc.poll() is None:
                    kill_tree(proc.pid)
                    try:
                        proc.communicate(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
            self.assertEqual(
                Path(health["python"]).resolve(), (runtime / "Scripts" / "python.exe").resolve(),
                f"the service runs on the wrong interpreter: {health['python']}",
            )
            self.assertEqual(
                Path(health["sourceDir"]).resolve(), copy.resolve(),
                "the service does not run from the launched folder",
            )
            self.assertIs(health["noBytecode"], True, "-B is not in effect")
            # the launcher's console went away with the process tree
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and port_open(port):
                time.sleep(0.25)
            self.assertFalse(port_open(port), "the service kept listening after the tree was killed")
            caches, files = bytecode_under(copy)
        self.assertEqual(caches, [], f"the launch left __pycache__: {caches}")
        self.assertEqual(files, [], f"the launch left bytecode: {files}")


if __name__ == "__main__":
    unittest.main()
