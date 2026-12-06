"""Task 3 tests — cloud ASR retry policy (bounded backoff, Retry-After, no
retry on authentication/validation failures).

`transcribe_chunk` retries transient failures — network errors, 429 and 5xx —
with a bounded exponential backoff and never retries 400/401/403. No network
and no real API key are used: the HTTP layer is replaced by a recording
opener, and the backoff schedule is recorded instead of slept through.

Run from the workspace root:
    PYTHONPYCACHEPREFIX=<temporary-directory>/DeepTubePycache \
        python -m unittest tests.test_asr_cloud -v
"""
import unittest
from unittest import mock
from unittest.mock import Mock

from DeepTubeAssistant import asr_cloud
from DeepTubeAssistant.asr_cloud import (
    MAX_ATTEMPTS,
    MAX_RETRY_DELAY,
    RETRY_DELAYS,
    CloudError,
    parse_segments,
    transcribe_chunk,
)
from DeepTubeAssistant.asr_jobs import JobCancelled


def http_error(status, text="boom", headers=None):
    """The project's response-shaped failure (status_code + text + headers)."""
    response = Mock(status_code=status, text=text)
    if headers is not None:
        response.headers = headers
    return RuntimeError(response)


class CloudRetryTests(unittest.TestCase):
    """Retry classification, attempt bound and backoff schedule."""

    def setUp(self):
        self.delays = []
        patcher = mock.patch.object(asr_cloud, "_sleep", self.delays.append)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_429_is_retried_and_the_second_attempt_succeeds(self):
        # The brief's scenario, expanded: the first attempt fails with the
        # project's response-shaped 429, the second one succeeds.
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise http_error(429, "slow down")
            return {"segments": [{"start": 0, "end": 1, "text": "ok"}]}

        payload = transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(payload, {"segments": [{"start": 0, "end": 1, "text": "ok"}]})
        self.assertEqual(parse_segments(payload), [{"start": 0.0, "end": 1.0, "text": "ok"}])
        self.assertEqual(self.delays, [1])

    def test_retry_schedule_is_bounded_to_four_attempts(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise http_error(429, "still slow")

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), MAX_ATTEMPTS)
        # 1 s, 2 s, 4 s between the four attempts (the 8 s slot closes the
        # schedule but a fifth attempt is never made).
        self.assertEqual(self.delays, [1, 2, 4])

    def test_retry_schedule_constant_is_one_two_four_eight(self):
        self.assertEqual(RETRY_DELAYS, (1, 2, 4, 8))
        self.assertEqual(MAX_ATTEMPTS, 4)

    def test_numeric_retry_after_overrides_the_schedule(self):
        def opener(*args, **kwargs):
            raise CloudError("429 slow down", status_code=429, retry_after=7)

        with self.assertRaises(CloudError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        # every retry waits the advertised 7 s instead of the 1/2/4 schedule
        self.assertEqual(self.delays, [7, 7, 7])

    def test_retry_after_header_is_honored(self):
        def opener(*args, **kwargs):
            raise http_error(429, "slow down", headers={"Retry-After": "5"})

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(self.delays, [5, 5, 5])

    def test_non_numeric_retry_after_falls_back_to_the_schedule(self):
        def opener(*args, **kwargs):
            raise http_error(429, "slow down", headers={"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"})

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(self.delays, [1, 2, 4])

    def test_401_is_never_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise http_error(401, "bad key")

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.delays, [])

    def test_400_is_never_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise http_error(400, "bad request")

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.delays, [])

    def test_403_is_never_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise http_error(403, "forbidden")

        with self.assertRaises(RuntimeError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.delays, [])

    def test_503_is_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise http_error(503, "unavailable")
            return {"segments": []}

        transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(self.delays, [1])

    def test_network_error_is_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise ConnectionResetError("connection reset by peer")
            return {"segments": []}

        transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(self.delays, [1])

    def test_a_requests_connection_error_is_retried(self):
        # production raises requests.exceptions.*, which is NOT a builtin
        # ConnectionError — it must be classified as a transport error
        import requests

        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise requests.exceptions.ConnectionError("connection aborted")
            return {"segments": []}

        transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(self.delays, [1])

    def test_a_requests_read_timeout_is_retried(self):
        import requests

        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise requests.exceptions.ReadTimeout("read timed out")
            return {"segments": []}

        transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(self.delays, [1])

    def test_a_requests_http_error_with_a_503_is_retried(self):
        import requests

        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                response = requests.Response()
                response.status_code = 503
                raise requests.exceptions.HTTPError("503", response=response)
            return {"segments": []}

        transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 2)
        self.assertEqual(self.delays, [1])

    def test_final_failure_raises_the_last_error(self):
        errors = []

        def opener(*args, **kwargs):
            error = http_error(500, "attempt %d" % len(errors))
            errors.append(error)
            raise error

        with self.assertRaises(RuntimeError) as caught:
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertIs(caught.exception, errors[-1])
        self.assertEqual(len(errors), MAX_ATTEMPTS)

    def test_api_key_never_appears_in_the_raised_error(self):
        def opener(*args, **kwargs):
            raise CloudError("groq HTTP 401: unauthorized", status_code=401)

        with self.assertRaises(CloudError) as caught:
            transcribe_chunk("x", "groq", "sk-SUPERSECRET", "", opener=opener)

        self.assertNotIn("SUPERSECRET", str(caught.exception))
        self.assertNotIn("SUPERSECRET", repr(caught.exception))

    def test_opener_receives_the_provider_model_and_key(self):
        seen = {}

        def opener(path, provider, api_key, model, timeout):
            seen.update(path=path, provider=provider, api_key=api_key, model=model, timeout=timeout)
            return {"segments": []}

        transcribe_chunk("chunk.mp3", "groq", "sk-key", "whisper-large-v3-turbo", timeout=42, opener=opener)

        self.assertEqual(seen["path"], "chunk.mp3")
        self.assertEqual(seen["provider"], "groq")
        self.assertEqual(seen["api_key"], "sk-key")
        self.assertEqual(seen["model"], "whisper-large-v3-turbo")
        self.assertEqual(seen["timeout"], 42)

    def test_a_permanent_error_is_not_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise FileNotFoundError("no such chunk file")

        with self.assertRaises(FileNotFoundError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.delays, [])

    def test_an_unknown_provider_is_not_retried(self):
        calls = []

        def opener(*args, **kwargs):
            calls.append(1)
            raise CloudError("unknown cloud provider: x", retryable=False)

        with self.assertRaises(CloudError):
            transcribe_chunk("x", "nope", "secret", "", opener=opener)

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.delays, [])

    def test_a_negative_retry_after_is_clamped_to_zero(self):
        def opener(*args, **kwargs):
            raise CloudError("429 slow down", status_code=429, retry_after=-3)

        with self.assertRaises(CloudError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        self.assertEqual(self.delays, [0, 0, 0])

    def test_an_absurd_retry_after_is_capped(self):
        def opener(*args, **kwargs):
            raise CloudError("429 slow down", status_code=429, retry_after=3600)

        with self.assertRaises(CloudError):
            transcribe_chunk("x", "groq", "secret", "", opener=opener)

        # the single worker must not be blocked for an hour
        self.assertEqual(self.delays, [MAX_RETRY_DELAY] * 3)

    def test_should_abort_stops_the_retry_loop(self):
        state = {"calls": 0}

        def opener(*args, **kwargs):
            state["calls"] += 1
            raise http_error(429, "slow down")

        def should_abort():
            return state["calls"] >= 1

        with self.assertRaises(JobCancelled):
            transcribe_chunk("x", "groq", "secret", "", opener=opener,
                             should_abort=should_abort)

        # the failed attempt is not repeated after the abort
        self.assertEqual(state["calls"], 1)
        self.assertEqual(self.delays, [])


class PayloadTests(unittest.TestCase):
    """Provider payload -> segment list, including the plain-text fallback."""

    def test_parse_segments_rounds_strips_and_drops_blanks(self):
        payload = {"segments": [
            {"start": 1.256, "end": 2.794, "text": " hello "},
            {"start": 3, "end": 4, "text": "   "},
        ]}
        self.assertEqual(parse_segments(payload),
                         [{"start": 1.26, "end": 2.79, "text": "hello"}])

    def test_parse_segments_falls_back_to_plain_text(self):
        payload = {"text": "no timestamps here"}
        self.assertEqual(parse_segments(payload, duration=12.5),
                         [{"start": 0.0, "end": 12.5, "text": "no timestamps here"}])

    def test_parse_segments_of_an_empty_payload_is_empty(self):
        self.assertEqual(parse_segments({}), [])
        self.assertEqual(parse_segments(None), [])
