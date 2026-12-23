# Changelog

## 0.14.3 - 2026-12-23

- Added googlevideo.com to host_permissions (the webRequest capture could legally see nothing before — Chrome silently scoped the listener to permitted hosts) and skipWaiting + clients.claim at worker startup (the old service worker was stuck "waiting" behind the always-open YouTube tabs and never activated, so the running worker predated the browser-lane feature entirely while pages already ran the new code).

## 0.14.2 - 2026-12-23

- Media requests issued inside YouTube's worker arrive with tabId -1 and were being dropped entirely. They are now attributed to the most recently active YouTube tab — the capture actually fills on a playing video (verified via the session-store probe).

## 0.14.1 - 2026-12-23

- The webRequest capture now persists to chrome.storage.session (debounced per tab): the MV3 service worker dies after ~30 s idle and used to take every captured URL with it, so a video playing for a minute left nothing to answer with — the lane looked dead while the capture had actually worked minutes earlier.

## 0.14.0 - 2026-12-23

- The capture moves to the browser layer: YouTube fetches media segments inside a dedicated worker (MSE-in-Worker) that no page-world hook and no Performance API can see — chrome.webRequest in the service worker sees every request of the profile regardless of which global scope issued it. The page world now only decides WHICH itags are audio (from the live player response) and the service worker supplies the captured URL for them. Adds the `webRequest` permission (one approval prompt on update).

## 0.13.3 - 2026-12-23

- Lane telemetry: a submit now carries why the audio capture failed (reason + the itags the page actually streamed), logged once at the service — a dead lane can never fail silently again.
- Removed the maintenance page's self-reload (?reloadExt=1): current Chrome re-verifies unpacked extensions on every reload() and disables them again, which is what kept making the extension vanish.

## 0.13.2 - 2026-12-23

- Audio itags are now derived from the LIVE player response instead of a hardcoded table — a new YouTube audio format can no longer silently kill the browser lane (every googlevideo itag is captured; audio ones are picked at query time).
- The capture gets a second chance after 1.5 s: a just-started video often has not fetched its first audio segment when the auto flow submits.
- Lane transparency: the panel's sub line says which download lane the job takes (itag=… → CDN direct, or the itags the page actually streamed when nothing was captured).

## 0.13.1 - 2026-12-23

- Videos that errored during an outage (the bot-wall era) self-heal on the next open: a resume that lands on an errored job drops the old marker and submits ONE fresh job in the same visit — the retry carries no jobId, so it can never loop. Previously each reopen just re-showed the old error forever.

## 0.13.0 - 2026-12-18

- Browser lane: the extension captures the audio stream URL the page itself is playing (deciphered, po-token'd) and the service downloads it straight from the CDN — the "confirm you're not a bot" wall never applies and no cookie jar can go stale. yt-dlp stays the fallback; the captured URL is re-read per job and survives nothing being exported at all.
- Panel search, YouTube-transcript style: a dedicated search row above the list, case-insensitive matching over the original text and the translation, every occurrence highlighted, a match count, and Enter/Shift+Enter jumping the video to the next/previous match (Esc clears).
- Test-fidelity fix: the integration harness now provides navigator.locks like a real browser — cache writes are serialized in tests exactly as in production.

## 0.12.1 - 2026-12-18

- YouTube now walls anonymous datacenter traffic ("Sign in to confirm you're not a bot"): every no-caption transcription failed at the download step for days. yt-dlp now attaches a logged-in cookie jar when one is present — export youtube.com cookies once to `runtime\youtube-cookies.txt` (Netscape format, gitignored) or point `DTA_ASR_COOKIES` at it; the jar is re-read per download, so re-exports need no restart.
- The bot wall, when hit without a jar, is reported as a one-line self-help message instead of a raw yt-dlp dump.

## 0.12.0 - 2026-12-06

- Provisional subtitles stream in: finished chunks are shown in the panel and overlay while the rest of a long cloud transcription is still running, instead of making the user wait for the final merge.
- Faster audio fetch: one yt-dlp invocation now does metadata + download, and the smallest direct-HTTPS audio stream is preferred (25 min video: 22 MB -> 10 MB, download phase ~40% faster). HLS audio formats are excluded — they download fragment-by-fragment and are far slower.

## 0.11.4 - 2026-12-06

- Cached transcripts from old pipeline versions (giant unpunctuated blocks) are now detected on restore, dropped inside the write lock, and re-fetched with the current pipeline — stale quality can no longer be served forever.
- New cache maintenance page (`maintenance.html`, linked from the options page): lists every cached transcript with a quality verdict, and can purge stale entries after downloading a JSON backup.

## 0.11.3 - 2026-12-06

- Stale ASR markers from a dead session no longer stall a video forever: never-submitted markers are cleared on sight, and a resume the service forgot is re-submitted as a fresh job automatically.

## 0.11.2 - 2026-12-06

- Punctuation-based re-segmentation for providers that return whole chunks without word timing (SenseVoice): long chunks are split at sentence breaks with proportional timing — verified live (2 → 400 readable lines on a 27-minute video).

## 0.11.1 - 2026-12-06

- Cloud chunk uploads run 3-way parallel per job (long videos ~3x faster end-to-end).
- The smart engine now picks the fastest configured engine first (Groq before SiliconFlow before OpenAI).

## 0.11.0 - 2026-12-05

- Added the "smart" engine: SiliconFlow → Groq → OpenAI automatic failover, free first; any engine failure switches to the next configured one, and the local GPU stays the last resort.
- Per-engine key fields in the options page; a legacy single key migrates automatically.
- GPU protection: the whisper model now loads lazily on the first local job and unloads after ten idle minutes, keeping the small card free.

## 0.10.1 - 2026-12-05

- Re-cut finished transcripts into short subtitle lines from word timestamps (pause + punctuation + length caps), fixing run-on unpunctuated lines.
- Added a Chinese initial prompt to the local pipeline to coax punctuation out of faster-whisper.

## 0.10.0 - 2026-12-05

- Added a parallel cloud lane: cloud transcriptions run next to the local GPU instead of queuing behind it.
- Added the "auto" engine: local GPU first, Groq the moment the GPU is busy (requires a Groq key; degrades to local without one).
- Queued local jobs now download their audio while the GPU transcribes, so the GPU never waits for yt-dlp between jobs.

## 0.9.1 - 2026-12-05

- Increased side-panel subtitle typography for readability.

## 0.9.0 - 2026-12-05

- Added zero-click automatic captions: cache, YouTube tracks, then the selected ASR engine.
- Prevented duplicate active transcription jobs across tabs, retries and client job IDs.
- Switched the local default model to faster-whisper `turbo`.
- Added local and cloud word-level timestamps with checkpoint persistence.
- Increased video overlay subtitle size and contrast.
- Corrected the engine label when a cloud provider is selected without an API key and the job actually runs locally.
