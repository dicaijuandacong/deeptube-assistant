# Changelog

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
