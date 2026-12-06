@echo off
rem DeepTube Assistant - local ASR service launcher (yt-dlp + faster-whisper on the GPU).
rem Keep this window open while using the extension's local transcription.
rem
rem The service runs on the STANDALONE runtime, never on a system Python
rem (the runtime is created by scripts\setup_asr_runtime.ps1). It is looked
rem up in this order:
rem     1. the DTA_ASR_RUNTIME environment variable
rem     2. ..\runtime\asr-venv       (live layout:     <project>\DeepTubeAssistant)
rem     3. ..\..\runtime\asr-venv    (workspace layout: <project>\v08-workspace\DeepTubeAssistant)
rem
rem -B: never write __pycache__ into the extension directory. Chrome loads
rem that folder as-is, so no bytecode may be shipped next to the sources.
rem (The alternative would be PYTHONPYCACHEPREFIX pointing at a temp dir.)
setlocal
cd /d "%~dp0"
title DeepTube ASR (127.0.0.1:8767)
set "DTA_RUNTIME=%DTA_ASR_RUNTIME%"
if not defined DTA_RUNTIME set "DTA_RUNTIME=%~dp0..\runtime\asr-venv"
if not exist "%DTA_RUNTIME%\Scripts\python.exe" set "DTA_RUNTIME=%~dp0..\..\runtime\asr-venv"
if exist "%DTA_RUNTIME%\Scripts\python.exe" goto run
set "DTA_SETUP=%~dp0..\scripts\setup_asr_runtime.ps1"
if not exist "%DTA_SETUP%" set "DTA_SETUP=%~dp0..\..\scripts\setup_asr_runtime.ps1"
echo [DeepTube ASR] The standalone Python runtime was not found.
echo                Looked for: %DTA_RUNTIME%\Scripts\python.exe
echo                Create it with:  powershell -ExecutionPolicy Bypass -File "%DTA_SETUP%"
echo                (or point the DTA_ASR_RUNTIME environment variable at the runtime folder)
pause
exit /b 1

:run
"%DTA_RUNTIME%\Scripts\python.exe" -X utf8 -B asr_service.py
set "DTA_EXIT=%ERRORLEVEL%"
if not "%DTA_EXIT%"=="0" echo [DeepTube ASR] The service ended with exit code %DTA_EXIT%.
pause
exit /b %DTA_EXIT%
