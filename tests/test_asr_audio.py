"""Task 2 tests — audio preprocessing and timestamp-safe chunking.

Every ffmpeg test generates a real MP3 sine source with lavfi (no binary
fixtures), so chunk boundaries, byte sizes, and recursive halving are proven
against the actual encoder. No API keys and no network are used; generated
audio lives only in system temp directories, never inside DeepTubeAssistant/.

Run from the workspace root:
    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \
        python -m unittest tests.test_asr_audio -v
"""
import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from DeepTubeAssistant.asr_audio import merge_chunk_segments, prepare_audio_chunks

# 24 kbps mono MP3 carries 3,000 payload bytes/second (+ ID3/LAME header).
BYTES_PER_SECOND_24K = 3_000
HEADER_SLACK = 4_096


def make_sine(path, seconds):
    """Generate a real MP3 of ``seconds`` length via ffmpeg lavfi."""
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
         str(path)],
        check=True, capture_output=True,
    )


class AudioTests(unittest.TestCase):
    def test_merge_applies_each_chunk_offset(self):
        chunks = [
            {"start": 0, "end": 10, "segments": [{"start": 1, "end": 2, "text": "a"}]},
            {"start": 10, "end": 20, "segments": [{"start": 1, "end": 2, "text": "b"}]},
        ]
        self.assertEqual(merge_chunk_segments(chunks)[1], {"start": 11, "end": 12, "text": "b"})

    def test_ffmpeg_generates_multiple_chunks(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 5)
            chunks = prepare_audio_chunks(str(source), tmp, 5, max_seconds=2)
            self.assertGreaterEqual(len(chunks), 3)
            self.assertAlmostEqual(chunks[1].start, 2, delta=0.1)
            # Checkpoint evidence: encoder version plus every chunk boundary
            # and byte size, in the test output.
            version = subprocess.run(["ffmpeg", "-version"], check=True,
                                     capture_output=True, text=True).stdout.splitlines()[0]
            print(f"[checkpoint] {version}")
            for chunk in chunks:
                size = os.path.getsize(chunk.path)
                print(f"[checkpoint] chunk #{chunk.index} [{chunk.start:g}, {chunk.end:g}) "
                      f"{Path(chunk.path).name} {size} bytes")

    def test_chunks_are_contiguous_and_cover_the_source(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 5)
            chunks = prepare_audio_chunks(str(source), tmp, 5, max_seconds=2)
            self.assertEqual(chunks[0].start, 0)
            for prev, nxt in zip(chunks, chunks[1:]):
                self.assertEqual(prev.end, nxt.start)  # no gaps, no overlaps
            self.assertEqual(chunks[-1].end, 5)
            self.assertEqual([c.index for c in chunks], list(range(len(chunks))))
            for chunk in chunks:
                self.assertLessEqual(chunk.end - chunk.start, 2)
                bound = (chunk.end - chunk.start) * BYTES_PER_SECOND_24K + HEADER_SLACK
                self.assertLessEqual(os.path.getsize(chunk.path), bound)

    def test_fractional_duration_tail_is_not_dropped(self):
        # Regression: the plan's integer ceil-division undercounted whenever
        # the tail beyond the last full chunk was shorter than 1 s
        # (e.g. 900.7 s -> chunks ending at 900), silently dropping the final
        # sub-second of audio. yt-dlp durations are floats.
        with TemporaryDirectory() as tmp:
            tail = Path(tmp) / "a"
            tail.mkdir()
            source = tail / "source.mp3"
            make_sine(source, 4.5)  # 2*2 + 0.5: the undercount trigger
            chunks = prepare_audio_chunks(str(source), tail, 4.5, max_seconds=2)
            self.assertEqual([c.end for c in chunks], [2, 4, 4.5])
            self.assertEqual(chunks[-1].end - chunks[-1].start, 0.5)
            for prev, nxt in zip(chunks, chunks[1:]):
                self.assertEqual(prev.end, nxt.start)

            plain = Path(tmp) / "b"
            plain.mkdir()
            source2 = plain / "source.mp3"
            make_sine(source2, 5.5)  # plain fractional tail
            chunks2 = prepare_audio_chunks(str(source2), plain, 5.5, max_seconds=2)
            self.assertEqual([c.end for c in chunks2], [2, 4, 5.5])

    def test_sub_millisecond_tail_is_merged_into_the_previous_chunk(self):
        # Regression (Task 2 review, minor): a duration landing within 1 ms
        # above an exact multiple of max_seconds produced a sub-millisecond
        # tail chunk. ffmpeg then received "-ss 4.000 -to 4.000" (the tail
        # rounded to the same value) and failed with "-to smaller than -ss",
        # which aborted the whole cloud job.
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 4.5)
            chunks = prepare_audio_chunks(str(source), tmp, 4.0005, max_seconds=2)
            # the 0.5 ms tail is merged into chunk 1 instead of becoming a sliver
            self.assertEqual([c.end for c in chunks], [2, 4.0005])
            for chunk in chunks:
                self.assertGreaterEqual(chunk.end - chunk.start, 0.001)
            for prev, nxt in zip(chunks, chunks[1:]):
                self.assertEqual(prev.end, nxt.start)

    def test_oversized_chunks_are_recursively_halved(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 8)
            # 4 s at 24 kbps is ~12.4 KB — above the 11 KB cap — so every
            # 4-second span must halve (2 s is ~6.6 KB and fits).
            chunks = prepare_audio_chunks(str(source), tmp, 8, max_seconds=4, max_bytes=11_000)
            self.assertEqual([Path(c.path).name for c in chunks],
                             ["chunk-0000a.mp3", "chunk-0000b.mp3",
                              "chunk-0001a.mp3", "chunk-0001b.mp3"])
            self.assertEqual([c.start for c in chunks], [0, 2, 4, 6])
            self.assertEqual([c.end for c in chunks], [2, 4, 6, 8])
            leftovers = [f for f in os.listdir(tmp) if f.startswith("chunk-") and f.endswith(".mp3")]
            self.assertEqual(len(leftovers), 4)  # oversized first attempts removed
            for chunk in chunks:
                self.assertLessEqual(chunk.end - chunk.start, 2.1)  # spans were halved
                size = os.path.getsize(chunk.path)
                self.assertLessEqual(size, 11_000)  # the size invariant, scaled down
                print(f"[checkpoint] halved chunk #{chunk.index} [{chunk.start:g}, {chunk.end:g}) "
                      f"{Path(chunk.path).name} {size} bytes <= 11000")

    def test_zero_duration_falls_back_to_probing_the_file(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 5)
            chunks = prepare_audio_chunks(str(source), tmp, 0, max_seconds=2)
            self.assertEqual(chunks[0].start, 0)
            self.assertGreaterEqual(len(chunks), 2)
            self.assertGreater(chunks[-1].end, 4.5)

    def test_merge_sorts_out_of_order_chunks_rounds_and_strips(self):
        chunks = [
            {"start": 20.0, "end": 30.0,
             "segments": [{"start": 1.5, "end": 2.5, "text": " late"}]},
            {"start": 0.0, "end": 10.0,
             "segments": [{"start": 1.25, "end": 2.75, "text": "first "}]},
            {"start": 10.5, "end": 20.0,
             "segments": [{"start": 1.25, "end": 2.75, "text": "mid"}]},
        ]
        merged = merge_chunk_segments(chunks)
        self.assertEqual(merged, [
            {"start": 1.25, "end": 2.75, "text": "first"},
            {"start": 11.75, "end": 13.25, "text": "mid"},
            {"start": 21.5, "end": 22.5, "text": "late"},
        ])


class ServiceCloudChunkTests(unittest.TestCase):
    """asr_worker cloud path: long audio is chunked by real ffmpeg and its
    per-chunk segments come back merged with source-absolute timestamps."""

    def _patch(self, service, seconds, bytes_cap, fake_post):
        self._orig = (service._post_transcription, service.CLOUD_MAX_SECONDS, service.CLOUD_MAX_BYTES)
        service._post_transcription = fake_post
        service.CLOUD_MAX_SECONDS = seconds
        service.CLOUD_MAX_BYTES = bytes_cap

    def _restore(self, service):
        (service._post_transcription, service.CLOUD_MAX_SECONDS,
         service.CLOUD_MAX_BYTES) = self._orig

    def test_long_audio_is_chunked_and_merged_with_offsets(self):
        from DeepTubeAssistant import asr_worker
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 5)
            posted = []

            def fake_post(path, provider, api_key, model, duration):
                posted.append((Path(path).name, duration))
                return [{"start": 1, "end": 2, "text": "x"}]

            self._patch(asr_worker, 2, 10 ** 9, fake_post)
            try:
                job = {"message": "", "progress": 0}
                merged = asr_worker.transcribe_cloud(
                    str(source), "siliconflow", "", "", 5, job)
            finally:
                self._restore(asr_worker)
            self.assertEqual([p[0] for p in posted],
                             ["chunk-0000.mp3", "chunk-0001.mp3", "chunk-0002.mp3"])
            self.assertEqual([p[1] for p in posted], [2.0, 2.0, 1.0])
            self.assertEqual(merged, [
                {"start": 1, "end": 2, "text": "x"},
                {"start": 3, "end": 4, "text": "x"},
                {"start": 5, "end": 6, "text": "x"},
            ])
            self.assertEqual(job["progress"], 99)

    def test_short_audio_is_uploaded_whole_without_chunks(self):
        from DeepTubeAssistant import asr_worker
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.mp3"
            make_sine(source, 5)
            posted = []

            def fake_post(path, provider, api_key, model, duration):
                posted.append((Path(path).name, duration))
                return [{"start": 1, "end": 2, "text": "whole"}]

            self._patch(asr_worker, 900, 20_000_000, fake_post)
            try:
                job = {"message": "", "progress": 0}
                merged = asr_worker.transcribe_cloud(
                    str(source), "siliconflow", "", "", 5, job)
            finally:
                self._restore(asr_worker)
            self.assertEqual(posted, [("source.mp3", 5)])
            self.assertEqual(merged, [{"start": 1, "end": 2, "text": "whole"}])
            self.assertFalse(
                [f for f in os.listdir(tmp) if f.startswith("chunk-")])


if __name__ == "__main__":
    unittest.main()
