"""Deterministic audio preprocessing and timestamp-safe chunking.

Cloud ASR providers cap upload size and duration, so long downloads are
split with ffmpeg into mono 16 kHz 24 kbps MP3 chunks — about 2.7 MB per
default 15-minute chunk, far below the 20 MB cap. Spans whose encoded file
still exceeds ``max_bytes`` are recursively halved instead of raising, and
``merge_chunk_segments`` rebuilds one transcript by offsetting every
per-chunk segment with its chunk's start time, so merged timestamps stay
correct no matter which order the chunks were transcribed in.

Standalone smoke check: ``python asr_audio.py <audio-file>`` prints the
chunk plan into a temp dir and removes the files afterwards.
"""
from __future__ import annotations

import math
import subprocess
from dataclasses import dataclass
from pathlib import Path

#: Chunks shorter than this cannot be halved further; one that is STILL
#: above ``max_bytes`` at this length makes the size invariant unsatisfiable.
MIN_CHUNK_SECONDS = 0.5
#: A trailing span shorter than this is a sliver: ffmpeg rounds the seek
#: boundaries to milliseconds, so "-ss 4.000 -to 4.000" makes it abort with
#: "-to value smaller than -ss". Such a tail is merged into the previous
#: chunk instead of becoming a chunk of its own.
MIN_TAIL_SECONDS = 0.001
#: 24 kbps MP3 carries 3,000 payload bytes per second (plus ID3/LAME header).
BYTES_PER_SECOND_24K = 3_000


@dataclass(frozen=True)
class AudioChunk:
    """One preprocessed audio file covering ``[start, end)`` of the source."""

    path: str
    start: float
    end: float
    index: int


def _run(cmd: list[str], what: str) -> subprocess.CompletedProcess:
    """Run a subprocess with captured output; surface failures with context."""
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace"
        )
    except FileNotFoundError as exc:
        raise RuntimeError(f"{what}: {cmd[0]} not found on PATH") from exc
    if proc.returncode != 0:
        detail = " | ".join((proc.stderr or proc.stdout or "").strip().splitlines()[-5:])
        raise RuntimeError(f"{what}: {cmd[0]} exited {proc.returncode}: {detail[-500:]}")
    return proc


def probe_duration(input_path: str) -> float:
    """Return the container duration of ``input_path`` in seconds (ffprobe)."""
    proc = _run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(input_path)],
        f"probe duration of {input_path}",
    )
    try:
        return float(proc.stdout.strip().splitlines()[0])
    except (IndexError, ValueError) as exc:
        raise RuntimeError(
            f"probe_duration: no usable duration for {input_path}: {proc.stdout!r}"
        ) from exc


def _export_range(input_path: str, work_dir: Path, start: float, end: float,
                  name: str, max_bytes: int, chunks: list[AudioChunk]) -> None:
    """Export ``[start, end)`` to ``work_dir/name.mp3``.

    If the encoded file exceeds ``max_bytes`` the span is recursively halved
    (name gains an ``a``/``b`` suffix) instead of raising, so the size
    invariant always holds. Chunks are appended in timeline order and their
    ``index`` equals their final position in the list.
    """
    output = work_dir / f"{name}.mp3"
    _run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
         "-i", str(input_path), "-ss", f"{start:.3f}", "-to", f"{end:.3f}",
         "-vn", "-ac", "1", "-ar", "16000", "-b:a", "24k", str(output)],
        f"export chunk [{start:.3f}s, {end:.3f}s)",
    )
    size = output.stat().st_size
    if size <= max_bytes:
        chunks.append(AudioChunk(str(output), float(start), float(end), len(chunks)))
        return
    try:
        output.unlink()  # oversized first attempt must not linger in work_dir
    except OSError:
        pass
    span = end - start
    if span <= MIN_CHUNK_SECONDS:
        raise RuntimeError(
            f"chunk [{start:.3f}s, {end:.3f}s) encoded to {size} bytes "
            f"(> {max_bytes}) and cannot be halved further"
        )
    middle = start + span / 2.0
    _export_range(input_path, work_dir, start, middle, name + "a", max_bytes, chunks)
    _export_range(input_path, work_dir, middle, end, name + "b", max_bytes, chunks)


def prepare_audio_chunks(input_path: str, work_dir: str, duration: float,
                         max_seconds: float = 900,
                         max_bytes: int = 20_000_000) -> list[AudioChunk]:
    """Split ``input_path`` into upload-safe chunks under ``work_dir``.

    Returns timeline-ordered ``AudioChunk`` entries that cover ``[0,
    duration)`` with no gaps or overlaps: each at most ``max_seconds`` long
    (default 15 minutes), preprocessed to mono 16 kHz 24 kbps MP3, and at
    most ``max_bytes`` on disk (default 20 MB) — oversized spans are
    recursively halved instead of raising. A falsy ``duration`` falls back
    to probing the file with ffprobe.
    """
    if max_seconds <= 0:
        raise ValueError(f"max_seconds must be positive, got {max_seconds}")
    if duration <= 0:
        duration = probe_duration(input_path)
    duration = float(duration)
    if duration < MIN_TAIL_SECONDS:
        raise RuntimeError(
            f"prepare_audio_chunks: duration {duration}s is below the {MIN_TAIL_SECONDS}s minimum"
        )
    work = Path(work_dir)
    work.mkdir(parents=True, exist_ok=True)
    # Float-safe ceil: the integer idiom (d + m - 1) // m undercounts when
    # the tail beyond the last full chunk is shorter than 1 s (e.g. 900.7 s
    # with 900 s chunks -> one chunk, 0.7 s dropped). math.ceil is exact.
    count = max(1, math.ceil(duration / max_seconds))
    spans: list[list[float]] = []
    for index in range(count):
        start = index * max_seconds
        end = min(duration, start + max_seconds)
        if end <= start:  # defensive: exact multiples never yield a tail chunk
            break
        spans.append([start, end])
    # A duration that lands within MIN_TAIL_SECONDS above an exact multiple of
    # max_seconds would leave a sub-millisecond tail span. ffmpeg rounds the
    # seek boundaries to milliseconds, so that span becomes "-ss 4.000 -to
    # 4.000" and ffmpeg aborts the whole job — merge it into the previous
    # chunk (the audio it covers is at most 1 ms) instead of exporting it.
    if len(spans) > 1 and (spans[-1][1] - spans[-1][0]) < MIN_TAIL_SECONDS:
        spans[-2][1] = duration
        spans.pop()
    chunks: list[AudioChunk] = []
    for index, (start, end) in enumerate(spans):
        _export_range(str(input_path), work, start, end, f"chunk-{index:04d}",
                      max_bytes, chunks)
    if not chunks:
        raise RuntimeError(f"prepare_audio_chunks produced no chunks for {input_path}")
    return chunks


def merge_chunk_segments(chunk_results: list[dict]) -> list[dict]:
    """Merge per-chunk transcripts into one with source-absolute timestamps.

    Each item is ``{'start': chunk_start, 'end': chunk_end, 'segments':
    [{'start', 'end', 'text'}, ...]}`` — the shape produced by transcribing
    ``AudioChunk`` entries. Every segment is offset by its chunk's start and
    chunks are sorted first, so the merged transcript is correct regardless
    of transcription order.
    """
    merged: list[dict] = []
    for chunk in sorted(chunk_results, key=lambda item: item["start"]):
        offset = float(chunk["start"])
        for segment in chunk["segments"]:
            merged.append({
                "start": round(float(segment["start"]) + offset, 2),
                "end": round(float(segment["end"]) + offset, 2),
                "text": str(segment["text"]).strip(),
            })
    return merged


def merge_chunk_words(chunk_results: list[dict]) -> list[dict]:
    """Merge compact word timestamps using each chunk's source offset.

    Words use the service's wire shape ``{'w', 's', 'e'}``. Older checkpoints
    have no ``words`` field and simply contribute an empty list.
    """
    merged: list[dict] = []
    for chunk in sorted(chunk_results, key=lambda item: item["start"]):
        offset = float(chunk["start"])
        for word in chunk.get("words") or []:
            merged.append({
                "w": str(word["w"]),
                "s": round(float(word["s"]) + offset, 2),
                "e": round(float(word["e"]) + offset, 2),
            })
    merged.sort(key=lambda word: (word["s"], word["e"]))
    return merged


if __name__ == "__main__":
    import sys
    import tempfile

    if len(sys.argv) != 2:
        print("usage: python asr_audio.py <audio-file>")
        raise SystemExit(2)
    src = sys.argv[1]
    with tempfile.TemporaryDirectory() as tmp:
        plan = prepare_audio_chunks(src, tmp, 0)
        print(f"{src}: {len(plan)} chunk(s), total {plan[-1].end:.2f}s")
        for chunk in plan:
            size = Path(chunk.path).stat().st_size
            print(f"  #{chunk.index} [{chunk.start:8.2f}, {chunk.end:8.2f}) "
                  f"{Path(chunk.path).name} {size} bytes")
