"""Task 3 tests — durable job checkpoints: redaction, resume and cancellation.

`JobStore` keeps one `job.json` per job outside the extension directory. It
is written atomically (temp file + `os.replace`) and never contains secrets:
`api_key`, `apiKey`, `authorization` and `headers` are stripped wherever
they appear. Cancellation is durable (it survives a new store instance) and
the worker stops scheduling further chunks once a job is cancelled.

No network and no real API key are used. The service integration tests patch
the cloud upload with a recorder and generate their audio with ffmpeg lavfi.

Run from the workspace root:
    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \
        python -m unittest tests.test_asr_jobs -v
"""
import contextlib
import io
import json
import os
import queue
import subprocess
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from DeepTubeAssistant.asr_jobs import JobCancelled, JobStore, redact
from DeepTubeAssistant import asr_http


def make_sine(path, seconds):
    """Generate a real MP3 of ``seconds`` length via ffmpeg lavfi."""
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
         str(path)],
        check=True, capture_output=True,
    )


class JobStoreTests(unittest.TestCase):
    """Persistence, redaction and cancellation at the store level."""

    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.tmp = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(self.tmp)

    def test_checkpoint_excludes_key_and_cancel_is_persistent(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'whisper-large-v3-turbo')
        self.store.update(job['id'], api_key='secret', status='transcribing')
        with open(self.store.path(job['id']), encoding='utf-8') as handle:
            self.assertNotIn('secret', handle.read())
        self.store.cancel(job['id'])
        self.assertEqual(self.store.get(job['id'])['status'], 'cancelled')

    def test_create_persists_a_queued_record(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'whisper-large-v3-turbo')
        record = self.store.get(job['id'])
        self.assertEqual(record['status'], 'queued')
        self.assertEqual(record['url'], 'https://youtu.be/abc')
        self.assertEqual(record['provider'], 'groq')
        self.assertEqual(record['model'], 'whisper-large-v3-turbo')
        self.assertEqual(record['chunks'], [])
        self.assertEqual(record['next_chunk'], 0)
        self.assertTrue(Path(self.store.path(job['id'])).name == 'job.json')

    def test_update_returns_the_merged_record_and_keeps_the_key_in_memory_only(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        merged = self.store.update(job['id'], api_key='sk-SECRET', status='transcribing')
        self.assertEqual(merged['api_key'], 'sk-SECRET')       # in-memory payload
        on_disk = json.loads(Path(self.store.path(job['id'])).read_text(encoding='utf-8'))
        self.assertNotIn('api_key', on_disk)
        self.assertEqual(on_disk['status'], 'transcribing')

    def test_every_sensitive_name_is_stripped_at_any_depth(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.update(
            job['id'],
            api_key='sk-SECRET',
            apiKey='sk-SECRET',
            authorization='Bearer sk-SECRET',
            headers={'Authorization': 'Bearer sk-SECRET'},
            request={'headers': {'Authorization': 'Bearer sk-SECRET'}, 'url': 'https://x/y'},
        )
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertNotIn('SECRET', text)
        self.assertNotIn('headers', text)
        self.assertNotIn('authorization', text)
        # the harmless part of the nested record survives
        self.assertIn('https://x/y', text)

    def test_update_is_atomic_and_leaves_no_temp_file(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        for index in range(5):
            self.store.update(job['id'], progress=index * 10)
        leftovers = [p.name for p in Path(self.store.path(job['id'])).parent.iterdir()
                     if p.name.endswith('.tmp')]
        self.assertEqual(leftovers, [])
        self.assertEqual(self.store.get(job['id'])['progress'], 40)

    def test_cancel_survives_a_new_store_instance(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.cancel(job['id'])
        reopened = JobStore(self.tmp)
        self.assertEqual(reopened.get(job['id'])['status'], 'cancelled')
        self.assertTrue(reopened.is_cancelled(job['id']))

    def test_record_chunk_persists_segments_and_the_next_index(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.record_chunk(job['id'], 0, 0.0, 900.0, [{"start": 1, "end": 2, "text": "a"}])
        record = self.store.get(job['id'])
        self.assertEqual(record['next_chunk'], 1)
        self.assertEqual(record['chunks'][0]['index'], 0)
        self.assertEqual(record['chunks'][0]['start'], 0.0)
        self.assertEqual(record['chunks'][0]['end'], 900.0)
        self.assertEqual(record['chunks'][0]['segments'], [{"start": 1, "end": 2, "text": "a"}])

    def test_record_chunk_keeps_chunks_ordered_and_tracks_the_first_gap(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.record_chunk(job['id'], 1, 900.0, 1800.0, [{"start": 0, "end": 1, "text": "b"}])
        record = self.store.get(job['id'])
        self.assertEqual(record['next_chunk'], 0)          # chunk 0 is still missing
        self.store.record_chunk(job['id'], 0, 0.0, 900.0, [{"start": 0, "end": 1, "text": "a"}])
        record = self.store.get(job['id'])
        self.assertEqual(record['next_chunk'], 2)
        self.assertEqual([c['index'] for c in record['chunks']], [0, 1])

    def test_redact_removes_the_secret_from_free_text(self):
        self.assertEqual(redact("boom sk-SECRET", "sk-SECRET"), "boom ***")
        self.assertEqual(redact("boom", ""), "boom")
        self.assertEqual(redact(None, "sk-SECRET"), None)

    def test_a_job_id_cannot_escape_the_store_root(self):
        for bad in ("../escape", "..\\escape", "..", ""):
            with self.assertRaises(ValueError):
                self.store.path(bad)
        self.assertEqual(self.store.get("../escape"), {})

    def test_the_cancelled_status_is_terminal(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.cancel(job['id'])
        self.store.update(job['id'], status='downloading')
        self.assertEqual(self.store.get(job['id'])['status'], 'cancelled')
        self.store.update(job['id'], status='done', progress=100)
        self.assertEqual(self.store.get(job['id'])['status'], 'cancelled')

    def test_a_short_secret_does_not_mangle_the_transcript(self):
        # a two character "secret" would rewrite every occurrence in the
        # transcript — it is only redacted in the free-text fields
        job = self.store.create('https://youtu.be/abc', 'groq', 'model', secret='xy')
        self.store.update(job['id'], error='boom xy',
                          segments=[{'start': 0, 'end': 1, 'text': 'a xy b'}])
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertIn('boom ***', text)      # the error field is redacted
        self.assertIn('a xy b', text)        # the transcript keeps its words

    def test_a_secret_field_is_never_persisted(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.update(job['id'], secret='sk-SECRET')
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertNotIn('SECRET', text)

    def test_a_known_secret_is_redacted_from_the_written_values(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.set_secret(job['id'], 'sk-SECRET')
        self.store.update(job['id'], error='boom sk-SECRET',
                          message='failed with sk-SECRET')
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertNotIn('SECRET', text)
        self.assertIn('***', text)

    def test_the_store_owns_the_secret_without_an_explicit_set_secret(self):
        # the store must redact a key that is embedded in free text even when
        # the caller never called set_secret — the key is handed over once,
        # with create(..., secret=...)
        job = self.store.create('https://youtu.be/abc', 'groq', 'model',
                                secret='sk-SECRET')
        self.store.update(job['id'], error='boom sk-SECRET')
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertNotIn('SECRET', text)
        self.assertIn('***', text)

    def test_a_short_secret_is_redacted_too(self):
        self.assertEqual(redact("boom ab", "ab"), "boom ***")
        job = self.store.create('https://youtu.be/abc', 'groq', 'model', secret='xy')
        self.store.update(job['id'], error='boom xy')
        text = Path(self.store.path(job['id'])).read_text(encoding='utf-8')
        self.assertNotIn('xy', text)

    def test_cancelling_an_unknown_job_creates_no_file(self):
        self.store.cancel('deadbeef')
        self.assertFalse(Path(self.store.root, 'deadbeef').exists())
        self.assertEqual(self.store.get('deadbeef'), {})

    def test_the_checkpoint_write_is_atomic(self):
        job = self.store.create('https://youtu.be/abc', 'groq', 'model')
        self.store.update(job['id'], progress=10)
        seen = {}
        real_replace = os.replace

        def fake_replace(src, dst):
            # the old content must still be there while the new one is staged
            seen['before'] = Path(dst).read_text(encoding='utf-8')
            seen['staged'] = Path(src).read_text(encoding='utf-8')
            real_replace(src, dst)

        with mock.patch('os.replace', fake_replace):
            self.store.update(job['id'], progress=20)
        self.assertIn('"progress": 10', seen['before'])
        self.assertIn('"progress": 20', seen['staged'])


class ServiceJobTests(unittest.TestCase):
    """The service wires the store into the cloud path: resume, cancel and
    redaction of the persisted job."""

    def setUp(self):
        from DeepTubeAssistant import asr_http, asr_worker
        self.service = asr_worker
        self._tmp = TemporaryDirectory()
        self.tmp = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        self.store = JobStore(str(Path(self.tmp) / 'jobs'))
        patcher = mock.patch.object(asr_worker, '_STORE', self.store)
        patcher.start()
        self.addCleanup(patcher.stop)
        # The worker registry and queues are process-wide: isolate them for
        # every test so one test cannot make another reuse its active job.
        jobs_patch = mock.patch.dict(asr_worker.JOBS, {}, clear=True)
        jobs_patch.start()
        self.addCleanup(jobs_patch.stop)
        queue_patch = mock.patch.object(asr_worker, 'JOB_QUEUE', queue.Queue())
        queue_patch.start()
        self.addCleanup(queue_patch.stop)
        cloud_queue_patch = mock.patch.object(asr_worker, 'CLOUD_QUEUE', queue.Queue())
        cloud_queue_patch.start()
        self.addCleanup(cloud_queue_patch.stop)
        working_patch = mock.patch.object(asr_worker, '_WORKING', threading.Event())
        working_patch.start()
        self.addCleanup(working_patch.stop)
        self.thresholds = (asr_worker.CLOUD_MAX_SECONDS, asr_worker.CLOUD_MAX_BYTES)

    def tearDown(self):
        (self.service.CLOUD_MAX_SECONDS, self.service.CLOUD_MAX_BYTES) = self.thresholds

    def _audio(self, seconds=5):
        source = Path(self.tmp) / 'source.mp3'
        make_sine(source, seconds)
        return source

    def test_different_client_ids_share_the_same_active_local_job(self):
        with mock.patch.dict(self.service.JOBS, {}, clear=True), \
                mock.patch.object(self.service, 'JOB_QUEUE', queue.Queue()):
            first = self.service.new_job(
                'https://youtu.be/same-video', 'groq', '', 'whisper', job_id='aaaaaaaaaaaa'
            )
            second = self.service.new_job(
                'https://youtu.be/same-video', 'groq', '', 'whisper', job_id='bbbbbbbbbbbb'
            )
            self.assertEqual(first, 'aaaaaaaaaaaa')
            self.assertEqual(second, first)
            self.assertEqual(self.service.JOB_QUEUE.qsize(), 1)

    def test_active_jobs_from_different_cloud_providers_are_not_merged(self):
        with mock.patch.dict(self.service.JOBS, {}, clear=True), \
                mock.patch.object(self.service, 'JOB_QUEUE', queue.Queue()):
            first = self.service.new_job('https://youtu.be/same-video', 'groq', 'sk-A', 'm')
            second = self.service.new_job('https://youtu.be/same-video', 'openai', 'sk-B', 'm')
            self.assertNotEqual(second, first)
            self.assertEqual(self.service.CLOUD_QUEUE.qsize(), 2)

    def test_retrying_an_error_job_id_adopts_the_same_active_work(self):
        with mock.patch.dict(self.service.JOBS, {}, clear=True), \
                mock.patch.object(self.service, 'JOB_QUEUE', queue.Queue()):
            active = self.service.new_job(
                'https://youtu.be/same-video', 'groq', '', 'whisper', job_id='aaaaaaaaaaaa'
            )
            failed = self.store.create('https://youtu.be/same-video', 'groq', 'whisper',
                                       job_id='bbbbbbbbbbbb')
            self.store.update(failed['id'], status='error')

            resumed = self.service.new_job(
                'https://youtu.be/same-video', 'groq', '', 'whisper', job_id='bbbbbbbbbbbb'
            )

            self.assertEqual(resumed, active)
            self.assertEqual(self.service.JOB_QUEUE.qsize(), 1)
            self.assertEqual(self.service.JOBS[resumed]['status'], 'queued')

    def test_a_cloud_job_falling_back_to_local_blocks_a_new_local_submission(self):
        with mock.patch.dict(self.service.JOBS, {}, clear=True), \
                mock.patch.object(self.service, 'JOB_QUEUE', queue.Queue()):
            cloud = self.service.new_job(
                'https://youtu.be/same-video', 'groq', 'sk-KEY', 'whisper'
            )
            # The fallback entry point has already switched the running engine.
            self.service.JOBS[cloud].update(
                status='transcribing', mode='local',
                message='云端失败，回退本地 GPU…',
            )

            local = self.service.new_job('https://youtu.be/same-video', '', '', '')

            self.assertEqual(local, cloud)
            self.assertEqual(self.service.CLOUD_QUEUE.qsize(), 1)
            self.assertEqual(self.service.JOB_QUEUE.qsize(), 0)

    def test_transient_cloud_failure_records_the_local_fallback_mode(self):
        source = self._audio(1)
        with mock.patch.dict(self.service.JOBS, {}, clear=True), \
                mock.patch.object(self.service, 'JOB_QUEUE', queue.Queue()):
            job_id = self.service.new_job(
                'https://youtu.be/abc', 'groq', 'sk-KEY', 'whisper'
            )

            def fake_transcribe(path, duration, job, store=None, job_id=None):
                job.update(status='done', progress=100, message='done',
                           segments=[{"start": 0, "end": 1, "text": "local"}],
                           words=[])

            with mock.patch.object(self.service, 'download_audio',
                                   return_value=(str(source), 't', 1)), \
                    mock.patch.object(self.service, 'transcribe_cloud',
                                      side_effect=RuntimeError('network down')), \
                    mock.patch.object(self.service, 'transcribe', fake_transcribe):
                self.service.process_job(job_id)

            self.assertEqual(self.service.JOBS[job_id]['mode'], 'local')
            self.assertEqual(self.store.get(job_id)['mode'], 'local')
            self.assertEqual(self.store.get(job_id)['status'], 'done')

    def test_resume_skips_already_transcribed_chunks(self):
        source = self._audio()
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        # chunk 0 was already transcribed by an earlier run
        self.store.record_chunk(job_id, 0, 0.0, 2.0, [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            merged = self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SECRET", "", 5, job,
                store=self.store, job_id=job_id)

        self.assertEqual(posted, ["chunk-0001.mp3", "chunk-0002.mp3"])
        self.assertEqual(merged, [
            {"start": 1, "end": 2, "text": "cached"},
            {"start": 3, "end": 4, "text": "fresh"},
            {"start": 5, "end": 6, "text": "fresh"},
        ])
        # both freshly transcribed chunks are checkpointed
        stored = self.store.get(job_id)['chunks']
        self.assertEqual([c['index'] for c in stored], [0, 1, 2])
        self.assertEqual(self.store.get(job_id)['next_chunk'], 3)

    def test_cancelled_job_schedules_no_chunk(self):
        source = self._audio()
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        self.store.cancel(job_id)
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "never"}]

        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            with self.assertRaises(JobCancelled):
                self.service.transcribe_cloud(
                    str(source), "siliconflow", "sk-SECRET", "", 5, job,
                    store=self.store, job_id=job_id)

        self.assertEqual(posted, [])
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')

    def test_cancel_during_the_first_chunk_stops_the_later_chunks(self):
        source = self._audio()
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            self.store.cancel(job_id)   # the user cancels while chunk 0 is in flight
            return [{"start": 1, "end": 2, "text": "one"}]

        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            with self.assertRaises(JobCancelled):
                self.service.transcribe_cloud(
                    str(source), "siliconflow", "sk-SECRET", "", 5, job,
                    store=self.store, job_id=job_id)

        # chunks already in flight finished; nothing BEYOND the parallel
        # window was ever scheduled after the cancel landed.
        self.assertNotIn("chunk-0002.mp3", posted)
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')

    def test_cloud_run_never_persists_the_api_key(self):
        source = self._audio()
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']

        def fake_post(path, provider, api_key, model, duration):
            return [{"start": 1, "end": 2, "text": "x"}]

        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SUPERSECRET", "", 5, job,
                store=self.store, job_id=job_id)

        for path in Path(self.store.path(job_id)).parent.rglob("*"):
            if path.is_file():
                self.assertNotIn("SUPERSECRET", path.read_text(encoding="utf-8"))

    def test_a_short_cloud_job_checkpoints_the_whole_file(self):
        # a job whose audio fits into one chunk must be checkpointed as
        # chunk 0, otherwise a resume re-uploads (and re-pays) the file
        source = self._audio(5)
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        self.service.CLOUD_MAX_SECONDS = 900
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            merged = self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SECRET", "", 5, job,
                store=self.store, job_id=job_id)
        self.assertEqual(posted, ["source.mp3"])
        self.assertEqual(merged, [{"start": 1.0, "end": 2.0, "text": "fresh"}])
        chunk = self.store.get(job_id)['chunks'][0]
        self.assertEqual(chunk['index'], 0)
        self.assertEqual(chunk['start'], 0.0)
        self.assertEqual(chunk['end'], 5.0)
        self.assertEqual(chunk['segments'], [{"start": 1, "end": 2, "text": "fresh"}])

    def test_a_resumed_short_job_performs_zero_uploads(self):
        source = self._audio(5)
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        # the whole file was already transcribed by an earlier run
        self.store.record_chunk(job_id, 0, 0.0, 5.0,
                                [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        self.service.CLOUD_MAX_SECONDS = 900
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            merged = self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SECRET", "", 5, job,
                store=self.store, job_id=job_id)
        self.assertEqual(posted, [])          # nothing was uploaded again
        self.assertEqual(merged, [{"start": 1.0, "end": 2.0, "text": "cached"}])

    def test_a_stored_chunk_with_a_different_start_is_not_reused(self):
        # the stored chunk belongs to another cut of the media: reusing it
        # with the fresh offsets would silently corrupt the timestamps
        source = self._audio(5)
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        self.store.record_chunk(job_id, 0, 10.0, 12.0,
                                [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        self.service.CLOUD_MAX_SECONDS = 900
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            merged = self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SECRET", "", 5, job,
                store=self.store, job_id=job_id)
        # the mismatching chunk was uploaded again instead of being reused
        self.assertEqual(posted, ["source.mp3"])
        self.assertEqual(merged, [{"start": 1.0, "end": 2.0, "text": "fresh"}])

    def test_the_stored_chunk_start_is_used_for_the_offset(self):
        # the cached segments belong to the stored span, so the stored start
        # is the offset — not the start of the freshly planned chunk
        source = self._audio(5)
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        self.store.record_chunk(job_id, 0, 0.4, 5.0,
                                [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        self.service.CLOUD_MAX_SECONDS = 900
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            job = {"message": "", "progress": 0}
            merged = self.service.transcribe_cloud(
                str(source), "siliconflow", "sk-SECRET", "", 5, job,
                store=self.store, job_id=job_id)
        self.assertEqual(posted, [])          # the chunk still matched
        self.assertEqual(merged, [{"start": 1.4, "end": 2.4, "text": "cached"}])

    def test_worker_error_message_never_persists_the_api_key(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SUPERSECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        with mock.patch.object(self.service, 'download_audio',
                               side_effect=RuntimeError('boom sk-SUPERSECRET')):
            self.service.process_job(job_id)
        record = self.store.get(job_id)
        self.assertEqual(record['status'], 'error')
        self.assertNotIn('SUPERSECRET', json.dumps(record, ensure_ascii=False))
        self.assertIn('***', record['error'])

    def test_a_cancelled_queued_job_is_never_downloaded(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.store.cancel(job_id)
        downloaded = []
        with mock.patch.object(self.service, 'download_audio',
                               side_effect=AssertionError("must not download")) as download:
            self.service.process_job(job_id)
            downloaded.append(download.called)
        self.assertEqual(downloaded, [False])
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')
        self.assertEqual(self.service.JOBS[job_id]['status'], 'cancelled')

    def test_a_late_cancel_is_not_overwritten_by_the_worker(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        posted = []

        # the job is cancelled while the first chunk is in flight
        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            self.store.cancel(job_id)
            return [{"start": 1, "end": 2, "text": "one"}]

        source = self._audio()
        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            with mock.patch.object(self.service, 'download_audio',
                                   return_value=(str(source), "t", 5)):
                self.service.process_job(job_id)
        # chunks already in flight finished; nothing BEYOND the parallel
        # window was scheduled, and the durable status stayed cancelled
        # (the worker's own write cannot undo it)
        self.assertNotIn("chunk-0002.mp3", posted)
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')
        self.assertEqual(self.service.JOBS[job_id]['status'], 'cancelled')
        self.assertNotIn('api_key', self.service.JOBS[job_id])

    def test_a_cancel_during_the_last_chunk_is_not_overwritten(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        posted = []

        # the job is cancelled while the LAST chunk is in flight: there is no
        # further chunk to schedule, so only the durable status can protect it
        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            if Path(path).name == "chunk-0002.mp3":
                self.store.cancel(job_id)
            return [{"start": 1, "end": 2, "text": "one"}]

        source = self._audio()
        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            with mock.patch.object(self.service, 'download_audio',
                                   return_value=(str(source), "t", 5)):
                self.service.process_job(job_id)
        self.assertEqual(posted, ["chunk-0000.mp3", "chunk-0001.mp3", "chunk-0002.mp3"])
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')
        self.assertEqual(self.service.JOBS[job_id]['status'], 'cancelled')

    def test_a_cancelled_job_is_never_resumed(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.store.cancel(job_id)
        # a resume request with the same job id must not restart the job
        again = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET',
                                     'whisper', job_id=job_id)
        self.assertEqual(again, job_id)
        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')

    def test_a_resumed_job_reuses_the_persisted_chunks(self):
        source = self._audio()
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'SenseVoice')
        job_id = record['id']
        self.store.record_chunk(job_id, 0, 0.0, 2.0, [{"start": 1, "end": 2, "text": "cached"}])
        posted = []

        def fake_post(path, provider, api_key, model, duration):
            posted.append(Path(path).name)
            return [{"start": 1, "end": 2, "text": "fresh"}]

        # the extension re-submits the same job id (the key is sent again)
        self.service.new_job('https://youtu.be/abc', 'siliconflow', 'sk-SECRET',
                             'SenseVoice', job_id=job_id)
        self.assertEqual(self.store.get(job_id)['status'], 'queued')
        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription', fake_post):
            with mock.patch.object(self.service, 'download_audio',
                                   return_value=(str(source), "t", 5)):
                self.service.process_job(job_id)
        # chunk 0 was already transcribed -> it was not uploaded again
        self.assertEqual(posted, ["chunk-0001.mp3", "chunk-0002.mp3"])
        self.assertEqual(self.store.get(job_id)['status'], 'done')
        segments = self.store.get(job_id)['segments']
        self.assertEqual(segments[0], {"start": 1.0, "end": 2.0, "text": "cached"})

    def test_the_printed_log_line_is_redacted(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SUPERSECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        buffer = io.StringIO()
        with mock.patch.object(self.service, 'download_audio',
                               side_effect=RuntimeError('boom sk-SUPERSECRET')):
            with contextlib.redirect_stdout(buffer):
                self.service.process_job(job_id)
        printed = buffer.getvalue()
        self.assertIn('FAILED', printed)
        self.assertNotIn('SUPERSECRET', printed)
        self.assertIn('***', printed)

    def test_concurrent_resume_submissions_queue_the_job_once(self):
        # the job exists on disk but not in memory (the service restarted):
        # the check-then-act must be atomic, or the job runs twice
        record = self.store.create('https://youtu.be/abc', 'siliconflow', 'm')
        job_id = record['id']
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        before = self.service.CLOUD_QUEUE.qsize()
        errors = []

        def submit():
            try:
                self.service.new_job('https://youtu.be/abc', 'siliconflow', 'sk-SECRET',
                                     'm', job_id=job_id)
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=submit) for _ in range(5)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(self.service.CLOUD_QUEUE.qsize() - before, 1)

    def test_cancel_route_marks_the_job_cancelled(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        server = ThreadingHTTPServer(('127.0.0.1', 0), asr_http.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            request = urllib.request.Request(
                f'http://127.0.0.1:{port}/asr/{job_id}/cancel', data=b'', method='POST')
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(request, timeout=5) as response:
                payload = json.loads(response.read().decode('utf-8'))
            self.assertTrue(payload['ok'])
            self.assertEqual(payload['status'], 'cancelled')
        finally:
            server.shutdown()
            server.server_close()

        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')
        self.assertEqual(self.service.JOBS[job_id]['status'], 'cancelled')

    def test_a_done_job_is_never_cancelled(self):
        # A job that already SUCCEEDED must keep its result: the cancel is
        # a no-op and the durable record stays "done".
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.store.update(job_id, status='done',
                          segments=[{"start": 0, "end": 1, "text": "the result"}])
        before = self.store.get(job_id)

        result = self.store.cancel(job_id)

        after = self.store.get(job_id)
        self.assertEqual(after['status'], 'done')
        self.assertEqual(after['segments'], before['segments'])
        self.assertNotIn('cancelled_at', after)
        self.assertEqual(result.get('status'), 'done')

    def test_a_running_job_is_still_cancelled(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.assertEqual(self.store.get(job_id)['status'], 'queued')

        self.store.cancel(job_id)

        self.assertEqual(self.store.get(job_id)['status'], 'cancelled')

    def test_cancelling_an_unknown_job_creates_nothing(self):
        result = self.store.cancel('deadbeef1234')

        self.assertEqual(result, {})
        self.assertFalse(os.path.exists(self.store.path('deadbeef1234')))

    def test_the_cancel_route_leaves_a_done_job_untouched(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.store.update(job_id, status='done',
                          segments=[{"start": 0, "end": 1, "text": "the result"}])
        server = ThreadingHTTPServer(('127.0.0.1', 0), asr_http.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            request = urllib.request.Request(
                f'http://127.0.0.1:{port}/asr/{job_id}/cancel', data=b'', method='POST')
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(request, timeout=5) as response:
                payload = json.loads(response.read().decode('utf-8'))
            self.assertTrue(payload['ok'])
            self.assertEqual(payload['status'], 'done')
        finally:
            server.shutdown()
            server.server_close()

        self.assertEqual(self.store.get(job_id)['status'], 'done')
        self.assertNotIn('cancelled_at', self.store.get(job_id))

    def test_the_cancel_route_answers_404_for_an_unknown_job(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), asr_http.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            request = urllib.request.Request(
                f'http://127.0.0.1:{port}/asr/deadbeef1234/cancel', data=b'', method='POST')
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with self.assertRaises(urllib.error.HTTPError) as caught:
                opener.open(request, timeout=5)
            self.assertEqual(caught.exception.code, 404)
        finally:
            server.shutdown()
            server.server_close()

    def test_status_route_reports_a_cancelled_job(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'whisper')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        server = ThreadingHTTPServer(('127.0.0.1', 0), asr_http.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(f'http://127.0.0.1:{port}/asr/{job_id}/cancel', data=b'', timeout=5):
                pass
            with opener.open(f'http://127.0.0.1:{port}/asr/{job_id}', timeout=5) as response:
                payload = json.loads(response.read().decode('utf-8'))
            self.assertEqual(payload['status'], 'cancelled')
        finally:
            server.shutdown()
            server.server_close()

    def test_the_checkpoint_root_is_outside_the_extension_directory(self):
        extension = Path(self.service.__file__).resolve().parent
        root = Path(self.service.JOBS_ROOT).resolve()
        self.assertNotIn(extension, root.parents)
        self.assertNotIn(extension, Path(self.store.root).resolve().parents)

    def test_a_client_supplied_job_id_is_adopted_for_a_new_job(self):
        # The extension generates the job id, so a reload can resume the very
        # same job instead of starting a second one.
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET',
                                       'whisper', job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.assertEqual(job_id, 'a1b2c3d4e5f6')
        self.assertEqual(self.store.get(job_id)['status'], 'queued')

    def test_a_taken_client_job_id_is_never_reused(self):
        first = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'm',
                                      job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, first, None)
        second = self.service.new_job('https://youtu.be/other', 'groq', 'sk-SECRET', 'm',
                                       job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, second, None)
        self.assertNotEqual(second, 'a1b2c3d4e5f6')
        self.assertEqual(self.store.get(first)['url'], 'https://youtu.be/abc')

    def test_a_terminal_job_of_another_video_is_never_reused(self):
        # The id of a FINISHED job of another video must not be handed out
        # again: the caller would adopt the finished result of that video.
        first = self.service.new_job('https://youtu.be/first', 'siliconflow',
                                      'sk-SECRET', 'm', job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, first, None)
        self.store.cancel(first)
        second = self.service.new_job('https://youtu.be/second', 'siliconflow',
                                       'sk-SECRET', 'm', job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, second, None)
        self.assertNotEqual(second, 'a1b2c3d4e5f6')
        self.assertEqual(self.store.get(first)['status'], 'cancelled')
        self.assertEqual(self.store.get(second)['status'], 'queued')
        self.assertEqual(self.store.get(second)['url'], 'https://youtu.be/second')

    def test_a_malformed_client_job_id_is_replaced(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'm',
                                       job_id='not a valid id')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        self.assertNotEqual(job_id, 'not a valid id')
        self.assertEqual(self.store.get(job_id)['status'], 'queued')

    def test_the_same_client_job_id_is_not_queued_twice(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'm',
                                       job_id='a1b2c3d4e5f6')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        before = self.service.CLOUD_QUEUE.qsize()
        again = self.service.new_job('https://youtu.be/abc', 'groq', 'sk-SECRET', 'm',
                                      job_id='a1b2c3d4e5f6')
        self.assertEqual(again, 'a1b2c3d4e5f6')
        self.assertEqual(self.service.CLOUD_QUEUE.qsize(), before)

    def test_a_job_id_of_another_video_is_never_resumed(self):
        first = self.service.new_job('https://youtu.be/first', 'siliconflow', 'sk-SECRET', 'm')
        self.addCleanup(self.service.JOBS.pop, first, None)
        self.store.record_chunk(first, 0, 0.0, 2.0, [{"start": 1, "end": 2, "text": "A"}])
        # the same job id with a DIFFERENT url must not reuse the other
        # video's chunk cache
        second = self.service.new_job('https://youtu.be/second', 'siliconflow',
                                       'sk-SECRET', 'm', job_id=first)
        self.addCleanup(self.service.JOBS.pop, second, None)
        self.assertNotEqual(second, first)
        self.assertEqual(self.store.get(second)['chunks'], [])

    def test_the_same_job_id_is_not_queued_twice(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'siliconflow', 'sk-SECRET', 'm')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        before = self.service.CLOUD_QUEUE.qsize()
        self.service.new_job('https://youtu.be/abc', 'siliconflow', 'sk-SECRET', 'm',
                              job_id=job_id)
        self.assertEqual(self.service.CLOUD_QUEUE.qsize(), before)

    def test_the_media_dir_and_the_checkpoint_dir_never_overlap(self):
        media = Path(self.service.MEDIA_ROOT).resolve()
        jobs = Path(self.service.JOBS_ROOT).resolve()
        self.assertNotIn(media, jobs.parents)
        self.assertNotIn(jobs, media.parents)
        self.assertTrue(self.service.check_store_layout())

    def test_a_checkpoint_survives_the_cleanup_of_its_media(self):
        job_id = self.service.new_job('https://youtu.be/abc', 'siliconflow', 'sk-SECRET', 'm')
        self.addCleanup(self.service.JOBS.pop, job_id, None)
        source = self._audio()
        self.service.CLOUD_MAX_SECONDS = 2
        self.service.CLOUD_MAX_BYTES = 10 ** 9
        with mock.patch.object(self.service, '_post_transcription',
                               return_value=[{"start": 1, "end": 2, "text": "x"}]):
            with mock.patch.object(self.service, 'download_audio',
                                   return_value=(str(source), "t", 5)):
                self.service.process_job(job_id)
        # the media of the job is gone, the checkpoint is not
        self.assertFalse(Path(self.service.MEDIA_ROOT, job_id).exists())
        self.assertTrue(Path(self.store.path(job_id)).exists())

    def test_restore_jobs_requeues_a_local_job_and_flags_a_cloud_job(self):
        local = self.store.create('https://youtu.be/local', '', '')
        cloud = self.store.create('https://youtu.be/cloud', 'groq', 'whisper')
        self.store.update(local['id'], status='transcribing', mode='local')
        self.store.update(cloud['id'], status='transcribing', mode='cloud')
        self.addCleanup(self.service.JOBS.pop, local['id'], None)
        self.service.restore_jobs()
        # the local job runs again after the restart
        self.assertIn(local['id'], self.service.JOBS)
        # the cloud job cannot continue: its API key was never persisted
        record = self.store.get(cloud['id'])
        self.assertEqual(record['status'], 'error')
        self.assertIn('jobId', record['error'])
        # its chunk checkpoints survive, so a re-submit resumes it
        self.assertEqual(record['chunks'], [])

    def test_an_old_checkpoint_without_a_mode_is_restored_as_a_cloud_job(self):
        # a checkpoint written by the previous build has no "mode" field; a
        # cloud job must not be silently re-queued on the local GPU
        record = self.store.create('https://youtu.be/abc', 'groq', 'whisper')
        self.store.update(record['id'], status='transcribing')
        path = Path(self.store.path(record['id']))
        stored = json.loads(path.read_text(encoding='utf-8'))
        stored.pop('mode', None)
        path.write_text(json.dumps(stored), encoding='utf-8')
        self.service.restore_jobs()
        self.assertEqual(self.store.get(record['id'])['status'], 'error')
        self.assertIn('jobId', self.store.get(record['id'])['error'])

    def test_a_local_job_with_a_cloud_provider_is_requeued_after_a_restart(self):
        # a cloud provider WITHOUT a key runs on the local GPU — it must be
        # re-queued, not flagged as an unresumable cloud job
        record = self.store.create('https://youtu.be/local', 'groq', 'whisper')
        self.store.update(record['id'], status='transcribing', mode='local')
        self.addCleanup(self.service.JOBS.pop, record['id'], None)
        self.service.restore_jobs()
        self.assertIn(record['id'], self.service.JOBS)
        self.assertNotEqual(self.store.get(record['id'])['status'], 'error')


if __name__ == '__main__':
    unittest.main()
