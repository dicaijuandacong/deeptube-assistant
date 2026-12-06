"""Cloud ASR uploads with bounded, status-aware retry.

`transcribe_chunk` POSTs one audio file to an OpenAI-compatible
`/v1/audio/transcriptions` endpoint and retries only transient failures:

* transport errors (connection reset, timeout, DNS) — retried,
* HTTP 429 — retried,
* HTTP 5xx — retried,
* HTTP 400/401/403 (and every other 4xx that is not 429) — never retried.

The backoff is bounded: at most ``MAX_ATTEMPTS`` (4) attempts with the
``RETRY_DELAYS`` schedule ``(1, 2, 4, 8)`` seconds — the delays actually
used between the four attempts are 1 s, 2 s and 4 s, the 8 s slot closes
the schedule. A numeric ``Retry-After`` (response header or exception
attribute) overrides the schedule.

The API key is used for the outgoing request only. It is never logged, never
written to a checkpoint file and never embedded in an error message: the
provider's response body is the only third-party text that can reach an
error message.

Standalone smoke check: ``python asr_cloud.py`` prints the retry policy
without touching the network.
"""
from __future__ import annotations

import os
import time

# Task 3 modules are siblings: asr_jobs holds the shared cancellation
# signal, asr_cloud raises it when an upload is aborted.
if __package__:
    from .asr_jobs import JobCancelled
else:
    from asr_jobs import JobCancelled

#: OpenAI-compatible transcription endpoints and their default models.
CLOUD_ASR = {
    "siliconflow": ("https://api.siliconflow.cn/v1/audio/transcriptions",
                    "FunAudioLLM/SenseVoiceSmall"),
    "groq": ("https://api.groq.com/openai/v1/audio/transcriptions",
             "whisper-large-v3-turbo"),
    "openai": ("https://api.openai.com/v1/audio/transcriptions",
               "whisper-1"),
}

#: Providers whose OpenAI-compatible endpoint accepts word timestamp requests.
#: SenseVoice keeps the original request shape and still returns segments.
WORD_TIMESTAMP_PROVIDERS = frozenset({"groq", "openai"})

#: Proxy used for cloud uploads (same env var as the service's yt-dlp proxy).
PROXY = os.environ.get("DTA_ASR_PROXY", "http://127.0.0.1:10809")

#: Bounded exponential backoff schedule, in seconds.
RETRY_DELAYS = (1, 2, 4, 8)

#: Hard cap on the attempts per chunk (the first try included). With this
#: cap the delays that are actually used between the attempts are 1 s, 2 s
#: and 4 s; the 8 s slot closes the four-step schedule and would apply to a
#: fifth attempt (raise MAX_ATTEMPTS to use it).
MAX_ATTEMPTS = 4

#: Upper bound for a single backoff wait. A provider may ask for hours
#: ("Retry-After: 3600"); the worker is single threaded, so the wait is
#: capped and the next attempt is made instead of blocking the whole queue.
#: Raise it with DTA_ASR_MAX_RETRY_DELAY to honour a longer Retry-After.
MAX_RETRY_DELAY = float(os.environ.get("DTA_ASR_MAX_RETRY_DELAY", "60"))


class CloudError(RuntimeError):
    """A cloud transcription attempt failed.

    Subclasses ``RuntimeError`` so the existing service error handling keeps
    working. Carries the HTTP status (when there was one), a numeric
    ``Retry-After`` hint (when the provider sent one) and whether the
    failure is worth retrying at all.
    """

    def __init__(self, message, status_code=None, retry_after=None, text="",
                 retryable=True):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = retry_after
        self.text = text
        self.retryable = retryable


def is_retryable_status(status) -> bool:
    """True for the statuses that are worth retrying (429 and 5xx)."""
    if not isinstance(status, int) or isinstance(status, bool):
        return False
    return status == 429 or status >= 500


def is_transport_error(exc) -> bool:
    """True for failures that look like a transient network problem.

    Only connection/timeout errors are retried without a status code: a
    missing file, a broken JSON body or a programming error is permanent
    and must not burn four attempts.
    """
    if isinstance(exc, (ConnectionError, TimeoutError)):
        return True
    try:
        import requests
    except ImportError:  # pragma: no cover — requests is a hard dependency
        return False
    return isinstance(exc, requests.exceptions.RequestException)


def is_retryable(exc) -> bool:
    """Decide whether a failed attempt is worth repeating.

    * a known HTTP status decides on its own (429 and 5xx yes, 4xx no),
    * a :class:`CloudError` carries its own verdict,
    * everything else is retried only when it looks like a transport error.
    """
    status = status_of(exc)
    if status is not None:
        return is_retryable_status(status)
    if isinstance(exc, CloudError):
        return exc.retryable
    return is_transport_error(exc)


def _first_arg(exc):
    """The first exception argument (the project wraps a response object)."""
    args = getattr(exc, "args", None)
    if args:
        return args[0]
    return None


def _numeric(value):
    """Return ``value`` as a float when it is a real number, else ``None``."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def status_of(exc) -> int | None:
    """Extract the HTTP status code from a failure, or ``None`` for transport
    errors.

    The status is looked up on the exception itself, on a ``response``
    attribute (``requests`` style) and on the first exception argument (the
    project raises ``RuntimeError(response_like_object)``).
    """
    for candidate in (exc, getattr(exc, "response", None), _first_arg(exc)):
        status = _numeric(getattr(candidate, "status_code", None))
        if status is not None:
            return int(status)
    return None


def retry_after_of(exc):
    """Numeric ``Retry-After`` (seconds) advertised by a failed response."""
    for candidate in (exc, getattr(exc, "response", None), _first_arg(exc)):
        seconds = _numeric(getattr(candidate, "retry_after", None))
        if seconds is not None:
            return seconds
        headers = getattr(candidate, "headers", None)
        if headers is None:
            continue
        raw = None
        getter = getattr(headers, "get", None)
        if callable(getter):
            raw = getter("Retry-After")
        if raw is None:
            raw = getattr(headers, "Retry-After", None)
        seconds = _numeric(raw)
        if seconds is None and isinstance(raw, str) and raw.strip().isdigit():
            seconds = float(raw.strip())
        if seconds is not None:
            return seconds
    return None


def _sleep(seconds: float) -> None:
    """Indirection so tests can record the backoff schedule without waiting."""
    time.sleep(seconds)


def build_opener(proxy: str | None = None):
    """Return the default HTTP opener for a cloud provider.

    The returned callable has the signature
    ``opener(path, provider, api_key, model, timeout)`` and returns the
    provider payload as a dict. A non-200 response raises :class:`CloudError`
    carrying the status and a numeric ``Retry-After``.
    """
    def opener(path, provider, api_key, model, timeout):
        import requests  # deferred: only needed for cloud mode

        if provider not in CLOUD_ASR:
            raise CloudError(f"unknown cloud provider: {provider}",
                             retryable=False)
        url, default_model = CLOUD_ASR[provider]
        proxies = {"http": proxy, "https": proxy} if proxy else None
        data = {"model": model or default_model, "response_format": "verbose_json"}
        if provider in WORD_TIMESTAMP_PROVIDERS:
            data["timestamp_granularities[]"] = ["segment", "word"]
        with open(path, "rb") as handle:
            response = requests.post(
                url,
                headers={"Authorization": f"Bearer {api_key}"},
                files={"file": (os.path.basename(path), handle)},
                data=data,
                proxies=proxies,
                timeout=timeout,
            )
        if response.status_code != 200:
            body = (response.text or "")[:200]
            raise CloudError(
                f"{provider} HTTP {response.status_code}: {body}",
                status_code=response.status_code,
                retry_after=retry_after_of(response),
                text=body,
            )
        return response.json()

    return opener


def transcribe_chunk(path, provider, api_key, model, timeout=1200, opener=None,
                     *, should_abort=None):
    """Transcribe one audio chunk, retrying transient cloud failures.

    Returns the provider payload (a dict such as ``{'segments': [...]}``).
    ``opener`` is the HTTP seam used by the tests; it is called as
    ``opener(path=..., provider=..., api_key=..., model=..., timeout=...)``.

    ``should_abort`` is an optional callable checked before every attempt
    and before every backoff wait: when it returns True the upload is
    abandoned with :class:`JobCancelled` instead of burning another (paid)
    attempt. It keeps the documented call form
    ``transcribe_chunk(path, provider, api_key, model, timeout=1200,
    opener=None)`` unchanged.
    """
    call = opener if opener is not None else build_opener(PROXY)

    def aborted() -> bool:
        return should_abort is not None and bool(should_abort())

    for attempt in range(1, MAX_ATTEMPTS + 1):
        if aborted():
            raise JobCancelled("cloud upload aborted")
        try:
            return call(path=path, provider=provider, api_key=api_key,
                        model=model, timeout=timeout)
        except Exception as exc:  # noqa: BLE001 — classified below
            if not is_retryable(exc):
                raise  # 400/401/403 and permanent failures: a retry cannot help
            if attempt >= MAX_ATTEMPTS:
                raise
            delay = retry_after_of(exc)
            if delay is None:
                delay = RETRY_DELAYS[min(attempt - 1, len(RETRY_DELAYS) - 1)]
            delay = max(0.0, min(float(delay), MAX_RETRY_DELAY))
            if aborted():
                raise JobCancelled("cloud upload aborted") from exc
            _sleep(delay)
    raise RuntimeError("transcribe_chunk: unreachable retry state")


def parse_segments(payload, duration=0.0):
    """Provider payload -> ``[{'start', 'end', 'text'}, ...]``.

    Blank segments are dropped, timestamps are rounded to two decimals and
    the text is stripped. A provider that only returns plain text yields one
    segment covering ``duration`` seconds.
    """
    if isinstance(payload, dict):
        raw = payload.get("segments") or []
        plain = str(payload.get("text") or "").strip()
    elif isinstance(payload, list):
        raw, plain = payload, ""
    else:
        raw, plain = [], ""

    segments = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        body = str(item.get("text", "")).strip()
        if not body:
            continue
        segments.append({
            "start": round(float(item.get("start", 0) or 0), 2),
            "end": round(float(item.get("end", 0) or 0), 2),
            "text": body,
        })
    if not segments and plain:
        segments.append({
            "start": 0.0,
            "end": round(float(duration or 0.0), 2),
            "text": plain,
        })
    return segments


def parse_words(payload):
    """Provider payload -> compact ``[{'w', 's', 'e'}, ...]`` word timestamps."""
    raw = payload.get("words") or [] if isinstance(payload, dict) else []
    words = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        body = str(item.get("word", ""))
        if not body.strip():
            continue
        try:
            start = round(float(item.get("start", 0) or 0), 2)
            end = round(float(item.get("end", 0) or 0), 2)
        except (TypeError, ValueError):
            continue
        words.append({"w": body, "s": start, "e": end})
    return words


if __name__ == "__main__":
    print(f"providers: {', '.join(sorted(CLOUD_ASR))}")
    print(f"attempts:  {MAX_ATTEMPTS}   delays: {list(RETRY_DELAYS)} s")
    print("retryable: transport errors, 429, 5xx; never 400/401/403")
