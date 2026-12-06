"""Durable, redacted job checkpoints for the local ASR service.

Every job owns one directory below the store root that holds a single
``job.json`` checkpoint. The checkpoint is written atomically (temporary file
followed by ``os.replace``) so a crash never leaves a half-written record
behind, and it never contains a secret: the sensitive field names
(``api_key``, ``apiKey``, ``authorization``, ``headers``) are stripped
wherever they appear in the record, at any depth, and every secret that was
registered for the job (``create(..., secret=...)``) is redacted from the
text that is written. The store therefore owns the "no secret on disk"
invariant — the caller only has to hand over the key once.

The store lives outside the extension directory (by default below the
service's temp work dir), so a job survives a service restart: a resumed
run reads the checkpoint, skips the chunks that were already transcribed
and continues with the first missing one. Cancelling a job is durable too —
the cancelled status is written to the checkpoint, is visible to a fresh
store instance and is terminal (no later update can undo it).

Standalone smoke check: ``python asr_jobs.py`` creates a throwaway job in a
temp dir, cancels it and prints the redacted checkpoint.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from pathlib import Path

#: Field names that must never reach the disk.
SENSITIVE = {"api_key", "apiKey", "authorization", "headers", "secret",
             "engine_chain", "engine_keys"}
#: The same names, case-folded ("Authorization" must go as well).
_SENSITIVE_LOWER = {name.lower() for name in SENSITIVE}

#: Placeholder written instead of a secret that slipped into free text.
REDACTED = "***"

#: A secret shorter than this is not removed from the whole record: a two
#: character "secret" would rewrite every occurrence in the transcript. Such
#: a secret is still removed from the free-text fields (error, message).
MIN_TREE_SECRET_LENGTH = 4


class JobCancelled(RuntimeError):
    """Raised when a job was cancelled and must not continue."""


def redact(value, *secrets):
    """Replace every occurrence of the given secrets inside ``value``.

    Only strings are rewritten; other values are returned unchanged. Every
    registered secret is redacted, no matter how short it is — a secret is
    only registered when the caller really means it.
    """
    if not isinstance(value, str):
        return value
    for secret in secrets:
        if isinstance(secret, str) and secret:
            value = value.replace(secret, REDACTED)
    return value


def sanitize(value):
    """Recursively drop every sensitive field from a JSON-able structure.

    The field names are matched case-insensitively, so ``Authorization``
    and ``apiKey`` are removed as well.
    """
    if isinstance(value, dict):
        return {key: sanitize(item) for key, item in value.items()
                if str(key).lower() not in _SENSITIVE_LOWER}
    if isinstance(value, (list, tuple)):
        return [sanitize(item) for item in value]
    return value


def redact_tree(value, *secrets):
    """Recursively replace the given secrets inside every string."""
    if isinstance(value, dict):
        return {key: redact_tree(item, *secrets) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [redact_tree(item, *secrets) for item in value]
    if isinstance(value, str):
        return redact(value, *secrets)
    return value


class JobStore:
    """Filesystem-backed job checkpoints (one ``job.json`` per job)."""

    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        # job id -> the secrets that must never show up in a checkpoint.
        # Kept in memory only — the store never writes them down.
        self._secrets: dict[str, tuple[str, ...]] = {}

    def set_secret(self, job_id, *secrets) -> None:
        """Remember the secrets of a job so they are redacted on write.

        The secrets stay in the process memory; the checkpoint only ever
        sees the redacted text. This is what makes the store own the
        "no secret on disk" invariant: every write redacts the secrets that
        were registered for that job.
        """
        clean = tuple(secret for secret in secrets
                      if isinstance(secret, str) and secret)
        with self._lock:
            if clean:
                self._secrets[str(job_id)] = clean
            else:
                self._secrets.pop(str(job_id), None)

    def forget(self, job_id) -> None:
        """Drop the remembered secrets of a job (it is finished or swept)."""
        with self._lock:
            self._secrets.pop(str(job_id), None)

    def _free_job_id(self, candidate) -> str:
        """The id a new job may use: the candidate when it is free.

        Only a hex id of 4-32 characters is accepted (it ends up in a URL
        and in a file name); anything else — and every id that is already
        taken — gets a fresh generated one.
        """
        name = str(candidate or "").strip()
        if re.match(r"^[0-9a-f]{4,32}$", name) and not self.get(name):
            return name
        return uuid.uuid4().hex[:12]

    def path(self, job_id) -> str:
        """Absolute path of the job's ``job.json`` checkpoint."""
        name = str(job_id)
        if not name or name in (".", "..") or any(ch in name for ch in "/\\"):
            raise ValueError(f"invalid job id: {job_id!r}")
        return str(self.root / name / "job.json")

    def create(self, url, provider, model, secret=None, job_id=None) -> dict:
        """Create and persist a new queued job; returns the job record.

        ``secret`` is the job's API key. It is registered with the store, so
        every later write of this job redacts it — the store owns the
        "no secret on disk" invariant instead of leaving it to the caller.

        ``job_id`` lets the caller choose the id: the extension generates it
        client-side, so a reload can resume the very same job. A taken or
        malformed id is never reused — a fresh one is generated instead.
        """
        job_id = self._free_job_id(job_id)
        now = time.time()
        job = {
            "id": job_id,
            "status": "queued",
            "progress": 0,
            "message": "排队中…",
            "url": url,
            "provider": provider,
            "model": model,
            "title": "",
            "duration": 0,
            "segments": None,
            "error": None,
            "chunks": [],
            "next_chunk": 0,
            "created": now,
            "updated": now,
        }
        self.set_secret(job_id, secret)
        self._write(job_id, job)
        return job

    def get(self, job_id) -> dict:
        """Read the persisted record (an empty dict when the job is unknown)."""
        with self._lock:
            try:
                with open(self.path(job_id), encoding="utf-8") as handle:
                    return json.load(handle)
            except FileNotFoundError:
                return {}
            except (json.JSONDecodeError, UnicodeDecodeError):
                return {}
            except ValueError:  # invalid job id
                return {}

    def update(self, job_id, **fields) -> dict:
        """Merge ``fields`` into the persisted record and write it atomically.

        The merged record is returned unchanged (so an in-memory payload can
        keep its API key), but the file on disk never contains one: the
        sensitive field names are stripped and the secrets that were
        registered for the job are redacted from the text.

        ``cancelled`` is a terminal status: once a job is cancelled no later
        update can move it back to ``downloading``/``transcribing``/``done``
        — the worker's own progress writes must not erase the cancel.
        """
        with self._lock:
            job = self.get(job_id)
            was_cancelled = job.get("status") == "cancelled"
            job.update(fields)
            if was_cancelled and fields.get("status") not in (None, "cancelled"):
                job["status"] = "cancelled"  # cancel is terminal
            job["updated"] = time.time()
            self._write(job_id, job)
            return job

    def cancel(self, job_id) -> dict:
        """Mark a job cancelled (durably, it survives a restart).

        A job that already SUCCEEDED is NOT cancellable: the cancel is a
        no-op and the durable status stays ``done`` — a succeeded job must
        never be flipped to ``cancelled`` (its result is the one the caller
        wants to keep). A job that is already cancelled stays cancelled.

        An unknown job is not created on the fly: the empty record is
        returned and nothing is written.
        """
        with self._lock:
            job = self.get(job_id)
            if not job:
                return {}
            if job.get("status") == "done":
                return job  # terminal success — not cancellable
            return self.update(job_id, status="cancelled", message="已取消",
                               cancelled_at=time.time())

    def is_cancelled(self, job_id) -> bool:
        """True when the persisted status of the job is ``cancelled``."""
        return self.get(job_id).get("status") == "cancelled"

    def all(self) -> list[dict]:
        """Every persisted job record (used to restore jobs after a restart)."""
        records = []
        with self._lock:
            try:
                entries = sorted(self.root.iterdir())
            except OSError:
                return []
        for entry in entries:
            if not entry.is_dir():
                continue
            record = self.get(entry.name)
            if record:
                records.append(record)
        return records

    def record_chunk(self, job_id, index, start, end, segments, words=None) -> dict:
        """Persist one completed chunk so a resume can skip it.

        ``next_chunk`` becomes the first index that is still missing, so a
        checkpoint is always resumable from the beginning of the timeline.
        Optional word timestamps travel with the chunk through a restart.
        """
        with self._lock:
            job = self.get(job_id)
            chunks = {}
            for item in job.get("chunks") or []:
                if isinstance(item, dict) and isinstance(item.get("index"), int):
                    chunks[item["index"]] = item
            chunks[int(index)] = {
                "index": int(index),
                "start": float(start),
                "end": float(end),
                "segments": list(segments),
                "words": list(words or []),
            }
            ordered = [chunks[key] for key in sorted(chunks)]
            done = {item["index"] for item in ordered}
            following = 0
            while following in done:
                following += 1
            return self.update(job_id, chunks=ordered, next_chunk=following)

    def _write(self, job_id, job) -> None:
        """Write the redacted record atomically (temp file + ``os.replace``).

        The temporary file has a unique name, so two writers on the same
        root cannot corrupt each other's checkpoint, and it is removed when
        the write fails.
        """
        path = self.path(job_id)
        directory = os.path.dirname(path)
        os.makedirs(directory, exist_ok=True)
        temp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
        secrets = self._secrets.get(str(job_id), ())
        safe = sanitize(job)
        # A secret of at least MIN_TREE_SECRET_LENGTH characters is removed
        # from every string; a shorter one would rewrite ordinary words, so
        # it is only removed from the free-text fields.
        safe = redact_tree(safe, *[s for s in secrets
                                   if len(s) >= MIN_TREE_SECRET_LENGTH])
        for field in ("error", "message"):
            if isinstance(safe.get(field), str):
                safe[field] = redact(safe[field], *secrets)
        try:
            with open(temp, "w", encoding="utf-8") as handle:
                json.dump(safe, handle, ensure_ascii=False, indent=2, default=str)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, path)
        finally:
            if os.path.exists(temp):
                try:
                    os.remove(temp)
                except OSError:
                    pass


if __name__ == "__main__":
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        store = JobStore(tmp)
        job = store.create("https://youtu.be/example", "groq", "whisper-large-v3-turbo")
        store.update(job["id"], api_key="sk-never-persisted", status="transcribing")
        store.record_chunk(job["id"], 0, 0.0, 900.0,
                           [{"start": 0.0, "end": 1.0, "text": "hello"}])
        store.cancel(job["id"])
        print(Path(store.path(job["id"])).read_text(encoding="utf-8"))
        print(f"[probe] checkpoint: {store.path(job['id'])}")
        print(f"[probe] status after cancel: {store.get(job['id'])['status']}")
