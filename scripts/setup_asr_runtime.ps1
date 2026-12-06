<#
.SYNOPSIS
    Create or refresh the standalone ASR runtime of DeepTube Assistant and wire its launchers to it.

.DESCRIPTION
    The local transcription service (DeepTubeAssistant\asr_service.py: yt-dlp +
    faster-whisper on the GPU) used to run on whatever "python" happened to be
    first on PATH, which tied the extension to one machine's interpreter and
    wrote __pycache__ into the extension folder. This script gives the service
    its own interpreter, OUTSIDE the folder Chrome loads:

        1. uv venv <ProjectRoot>\runtime\asr-venv --python 3.12
        2. uv pip install -r scripts\asr-requirements.txt
           (faster-whisper, requests, nvidia-cuda-runtime-cu12, plus two
           additions that the first real transcription proved necessary)
        3. CUDA smoke check through the service's OWN code path: the DLL
           preload, the model on the GPU, one transcription
        4. rewrite DeepTubeAssistant\start_asr.bat and the startup VBS to
           runtime\asr-venv\Scripts\python[w].exe -B   (never a system Python)

    The script reads, writes or needs no API key. The only file it writes into
    the extension folder is start_asr.bat.

.PARAMETER Python
    The Python version uv builds the runtime on. Default: 3.12.

.PARAMETER ProjectRoot
    The project folder (holds runtime\, DeepTubeAssistant\, scripts\).
    Default: the parent of the folder this script lives in (the parent of
    v08-workspace when the script is run from there).

.PARAMETER RuntimeDir
    The runtime folder. Default: <ProjectRoot>\runtime\asr-venv.

.PARAMETER ExtensionDir
    The extension folder whose start_asr.bat is rewritten and whose
    asr_service.py the smoke check runs. Default: <ProjectRoot>\DeepTubeAssistant.

.PARAMETER ServiceScript
    The asr_service.py the startup VBS launches. Default: the one in
    -ExtensionDir. Pass it explicitly to wire the workspace launcher while the
    VBS keeps pointing at the live extension folder.

.PARAMETER StartupVbs
    The startup script. Default: DeepTubeASR.vbs in the user's Startup folder.

.PARAMETER NoStartup
    Leave the startup VBS untouched.

.PARAMETER NoBat
    Leave start_asr.bat untouched.

.PARAMETER NoSmoke
    Skip the CUDA smoke check.

.PARAMETER Recreate
    Delete and rebuild an existing runtime instead of refreshing its packages.

.PARAMETER AllowCpu
    Accept a model that loads on the CPU only. Without this switch a runtime
    that cannot run whisper on the GPU is an error.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup_asr_runtime.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\setup_asr_runtime.ps1 -ExtensionDir v08-workspace\DeepTubeAssistant -ServiceScript DeepTubeAssistant\asr_service.py
#>
[CmdletBinding()]
param(
    [string] $Python = '3.12',
    [string] $ProjectRoot = '',
    [string] $RuntimeDir = '',
    [string] $ExtensionDir = '',
    [string] $ServiceScript = '',
    [string] $StartupVbs = '',
    [switch] $NoStartup,
    [switch] $NoBat,
    [switch] $NoSmoke,
    [switch] $Recreate,
    [switch] $AllowCpu
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Write-Step([string] $Text) { Write-Host ''; Write-Host "==> $Text" -ForegroundColor Cyan }
function Write-Ok([string] $Text) { Write-Host "    ok   $Text" -ForegroundColor Green }
function Write-Info([string] $Text) { Write-Host "    $Text" }
function Write-Note([string] $Text) { Write-Host "    note $Text" -ForegroundColor Yellow }
function Fail([string] $Text) {
    Write-Host ''
    Write-Host "ERROR: $Text" -ForegroundColor Red
    exit 1
}
function Resolve-Full([string] $Path) {
    return [System.IO.Path]::GetFullPath($Path)
}
function Same-Path([string] $Left, [string] $Right) {
    return ((Resolve-Full $Left).TrimEnd('\') -ieq (Resolve-Full $Right).TrimEnd('\'))
}
function Write-IfChanged([string] $Path, [string] $Text, [System.Text.Encoding] $Encoding, [string] $BackupDir) {
    $current = $null
    if (Test-Path -LiteralPath $Path) {
        # ReadAllText honours a byte order mark, so a UTF-16 file compares equal too.
        $current = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    }
    if ($current -eq $Text) { Write-Info "unchanged: $Path"; return }
    if (Test-Path -LiteralPath $Path) {
        if ($BackupDir) {
            New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
            $backup = Join-Path $BackupDir ((Split-Path -Leaf $Path) + '.' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
            Copy-Item -LiteralPath $Path -Destination $backup -Force
            Write-Info "backup of the previous file: $backup"
        }
    }
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Text, $Encoding)
    Write-Ok "written: $Path"
}

# ---------------------------------------------------------------------------
# where things live
# ---------------------------------------------------------------------------
if (-not $ProjectRoot) {
    $scriptParent = Split-Path -Parent $PSScriptRoot
    if ((Split-Path -Leaf $scriptParent) -eq 'v08-workspace') {
        $ProjectRoot = Split-Path -Parent $scriptParent      # the SDD workspace layout
    } else {
        $ProjectRoot = $scriptParent
    }
}
if (-not $RuntimeDir) { $RuntimeDir = Join-Path $ProjectRoot 'runtime\asr-venv' }
if (-not $ExtensionDir) { $ExtensionDir = Join-Path $ProjectRoot 'DeepTubeAssistant' }
if (-not $ServiceScript) { $ServiceScript = Join-Path $ExtensionDir 'asr_service.py' }
if (-not $StartupVbs) { $StartupVbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'DeepTubeASR.vbs' }
$Requirements = Join-Path $PSScriptRoot 'asr-requirements.txt'
$RuntimeDir = Resolve-Full $RuntimeDir
$ExtensionDir = Resolve-Full $ExtensionDir
$ServiceScript = Resolve-Full $ServiceScript
$pythonExe = Join-Path $RuntimeDir 'Scripts\python.exe'
$pythonwExe = Join-Path $RuntimeDir 'Scripts\pythonw.exe'
$batPath = Join-Path $ExtensionDir 'start_asr.bat'
$Backups = Join-Path $ProjectRoot 'runtime\backups'

Write-Host 'DeepTube Assistant - standalone ASR runtime'
Write-Info "project    : $ProjectRoot"
Write-Info "runtime    : $RuntimeDir"
Write-Info "extension  : $ExtensionDir"
Write-Info "launcher   : $batPath"
Write-Info "startup    : $StartupVbs"

# ---------------------------------------------------------------------------
# prerequisites
# ---------------------------------------------------------------------------
Write-Step 'Checking the prerequisites'
$uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uv) {
    Fail "uv was not found on PATH. Install it (https://docs.astral.sh/uv/ or 'winget install astral-sh.uv') and run this script again."
}
Write-Info "uv         : $($uv.Source)"
$missingTools = @('yt-dlp', 'ffmpeg') | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) }
if ($missingTools) {
    Fail ("the ASR service starts these programs by name and they are not on PATH: " +
        ($missingTools -join ', ') + ". Install them (e.g. 'winget install yt-dlp.yt-dlp FFmpeg') and run this script again.")
}
Write-Info "yt-dlp     : $((Get-Command yt-dlp).Source)"
Write-Info "ffmpeg     : $((Get-Command ffmpeg).Source)"
if (-not (Test-Path -LiteralPath $ServiceScript)) { Fail "asr_service.py not found: $ServiceScript" }
if (-not (Test-Path -LiteralPath $Requirements)) { Fail "requirements file missing next to this script: $Requirements" }

# ---------------------------------------------------------------------------
# 1. the runtime
# ---------------------------------------------------------------------------
Write-Step "Standalone runtime (uv venv, Python $Python)"
if ((Test-Path -LiteralPath $pythonExe) -and -not $Recreate) {
    Write-Info 'the runtime exists - its packages are refreshed (use -Recreate to rebuild it from scratch)'
} else {
    if (Test-Path -LiteralPath $pythonExe) {
        & $uv.Source venv --clear $RuntimeDir --python $Python
    } else {
        & $uv.Source venv $RuntimeDir --python $Python
    }
    if ($LASTEXITCODE -ne 0) { Fail "uv venv failed with exit code $LASTEXITCODE" }
}
if (-not (Test-Path -LiteralPath $pythonExe)) { Fail "the runtime interpreter was not created: $pythonExe" }

# ---------------------------------------------------------------------------
# 2. the packages
# ---------------------------------------------------------------------------
Write-Step 'Packages (uv pip install -r asr-requirements.txt)'
& $uv.Source pip install --python $pythonExe -r $Requirements
if ($LASTEXITCODE -ne 0) { Fail "uv pip install failed with exit code $LASTEXITCODE" }
$pythonVersion = & $pythonExe -c "import sys; print(sys.version.split()[0])"
$installed = @(& $uv.Source pip list --python $pythonExe |
    Where-Object { $_ -match '^(faster-whisper|ctranslate2|av|requests|nvidia-cuda-runtime-cu12|nvidia-cublas-cu12)\s' } |
    ForEach-Object { (($_ -split '\s+') | Where-Object { $_ }) -join ' ' })
Write-Ok ("Python {0}: {1}" -f $pythonVersion, ($installed -join ', '))

# ---------------------------------------------------------------------------
# 3. the smoke check (the service's own code path)
# ---------------------------------------------------------------------------
if ($NoSmoke) {
    Write-Note 'smoke check skipped (-NoSmoke)'
} else {
    Write-Step 'CUDA smoke check: DLL preload -> model on the GPU -> one transcription'
    $smokeScript = Join-Path (Split-Path -Parent $RuntimeDir) 'asr_smoke.py'
    $smoke = @'
"""CUDA smoke check for the DeepTube Assistant ASR runtime.

Started by scripts\\setup_asr_runtime.ps1 with the runtime's own interpreter:

    <runtime>\\Scripts\\python.exe -X utf8 -B -I runtime\\asr_smoke.py <extension dir>

It exercises the service's REAL code path - the CUDA DLL preload that runs
when ``asr_worker`` is imported (it is what makes cublas64_12.dll loadable),
the model load on the GPU and one transcription through
``asr_worker.transcribe`` (PyAV decoding + the first cuBLAS/cuDNN encode) -
and prints one ``DTA_SMOKE {...}`` line.

Exit codes: 0 = whisper ran on the GPU, 2 = it ran on the CPU only,
1 = an exception. No network and no API key are needed.
"""
import json
import os
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True


def main():
    extension_dir = os.path.abspath(sys.argv[1])
    sys.path.insert(0, extension_dir)
    started = time.time()
    import asr_worker  # the import IS part of the check: it preloads the CUDA DLLs

    asr_worker.get_model()  # whisper on the GPU (or the cpu fallback)
    job = {"progress": 0, "message": "", "segments": None}
    with tempfile.TemporaryDirectory() as tmp:
        tone = os.path.join(tmp, "smoke.wav")
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i",
             "sine=frequency=440:duration=2", "-ac", "1", "-ar", "16000", tone],
            check=True,
        )
        asr_worker.transcribe(tone, 2.0, job)
    result = asr_worker.health()
    result.update({
        "loadSeconds": round(time.time() - started, 1),
        "transcribeStatus": job["status"],
        "segments": len(job["segments"]),
    })
    print("DTA_SMOKE " + json.dumps(result, ensure_ascii=False))
    return 0 if result["device"] == "cuda" else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # noqa: BLE001 - the message is the result
        print("DTA_SMOKE_ERROR %s: %s" % (type(error).__name__, error))
        sys.exit(1)
'@
    Write-IfChanged -Path $smokeScript -Text (($smoke -replace "`r?`n", "`r`n") + "`r`n") `
        -Encoding (New-Object System.Text.UTF8Encoding($false)) -BackupDir ''
    $smokeOut = & $pythonExe -X utf8 -B -I $smokeScript $ExtensionDir
    $smokeCode = $LASTEXITCODE
    foreach ($line in $smokeOut) { Write-Info $line }
    $jsonLine = @($smokeOut | Where-Object { "$_" -like 'DTA_SMOKE *' }) | Select-Object -Last 1
    if ($smokeCode -eq 1 -or -not $jsonLine) {
        Fail "the smoke check raised (exit code $smokeCode) - see the DTA_SMOKE_ERROR line above. Re-run with -Recreate to rebuild the runtime."
    }
    $result = ("{0}" -f $jsonLine).Substring('DTA_SMOKE '.Length) | ConvertFrom-Json
    if ($smokeCode -eq 2 -and -not $AllowCpu) {
        Fail ("whisper did not load on the GPU (device=" + $result.device + ", model=" + $result.model +
            "). Check the NVIDIA driver / GPU memory, re-run with -Recreate, or pass -AllowCpu to accept the (slow) CPU path.")
    }
    if ($smokeCode -ne 0) { Fail "the smoke check ended with exit code $smokeCode" }
    if (-not (Same-Path $result.python $pythonExe)) { Fail "the smoke check ran on another interpreter: $($result.python)" }
    if (-not (Same-Path $result.sourceDir $ExtensionDir)) { Fail "the smoke check ran another service folder: $($result.sourceDir)" }
    if (-not $result.noBytecode) { Fail '-B is not in effect: the interpreter would write __pycache__' }
    Write-Ok ("device={0} model={1} load={2}s transcribe={3} ({4} segments on a 2 s test tone)" -f `
        $result.device, $result.model, $result.loadSeconds, $result.transcribeStatus, $result.segments)
}

# The extension folder must stay free of bytecode (Chrome loads it as-is).
$stray = @(Get-ChildItem -LiteralPath $ExtensionDir -Recurse -Force |
    Where-Object { $_.Name -eq '__pycache__' -or $_.Extension -in @('.pyc', '.pyo') })
if ($stray.Count -gt 0) {
    Fail ("bytecode inside the extension folder: " + (($stray | ForEach-Object { $_.FullName }) -join '; ') +
        ". Delete it - the launchers written below start the service with -B.")
}

# ---------------------------------------------------------------------------
# 4a. start_asr.bat
# ---------------------------------------------------------------------------
# ASCII only on purpose: cmd reads a .bat in the OEM code page, so a
# non-ASCII character (a Chinese folder name) would be garbled. The runtime
# is therefore found RELATIVELY, and an unusual location goes through the
# DTA_ASR_RUNTIME environment variable (see below).
$bat = @'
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
'@
$batText = ($bat -replace "`r?`n", "`r`n") + "`r`n"
if ($NoBat) { Write-Note 'start_asr.bat left untouched (-NoBat)' } else {
    Write-Step 'Wiring start_asr.bat to the runtime'
    Write-IfChanged -Path $batPath -Text $batText -Encoding ([System.Text.Encoding]::ASCII) -BackupDir $Backups
}

# A runtime outside the two relative layouts needs the environment variable.
$layouts = @(
    (Resolve-Full (Join-Path $ExtensionDir '..\runtime\asr-venv')),
    (Resolve-Full (Join-Path $ExtensionDir '..\..\runtime\asr-venv'))
)
if (@($layouts | Where-Object { Same-Path $_ $RuntimeDir }).Count -eq 0) {
    [Environment]::SetEnvironmentVariable('DTA_ASR_RUNTIME', $RuntimeDir, 'User')
    Write-Note "the runtime is not next to the project: the user environment variable DTA_ASR_RUNTIME now points at it (new processes pick it up)"
}

# ---------------------------------------------------------------------------
# 4b. the startup VBS (hidden at logon)
# ---------------------------------------------------------------------------
# UTF-16 LE with BOM on purpose: wscript reads a .vbs in the ANSI code page
# unless it is Unicode - an ANSI file would garble the Chinese project path.
$vbsText = (@(
        "' DeepTube Assistant - local ASR service, started hidden at logon.",
        "' Written by scripts\setup_asr_runtime.ps1 - change THAT script, not this file.",
        "' The service runs on the standalone runtime; -B keeps __pycache__ out of the",
        "' extension folder, which Chrome loads as-is. No key is stored in this file.",
        ('CreateObject("Wscript.Shell").Run """{0}"" -X utf8 -B ""{1}""", 0, False' -f $pythonwExe, $ServiceScript)
    ) -join "`r`n") + "`r`n"
if ($NoStartup) { Write-Note 'startup VBS left untouched (-NoStartup)' } else {
    Write-Step 'Wiring the startup VBS to the runtime (pythonw.exe -B, hidden window)'
    Write-IfChanged -Path $StartupVbs -Text $vbsText -Encoding ([System.Text.Encoding]::Unicode) -BackupDir $Backups
}

# A launcher never carries a key.
foreach ($text in @($batText, $vbsText)) {
    if ($text -match '(?i)sk-[a-z0-9]{8,}|bearer\s|apikey|api_key') {
        Fail 'a launcher text contains something that looks like an API key - refusing to write it'
    }
}

# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------
Write-Host ''
Write-Step 'Done'
Write-Info "runtime                   : $RuntimeDir  (Python $pythonVersion)"
Write-Info "service started at logon  : $ServiceScript"
Write-Info "launcher                  : $batPath"
Write-Info "startup script (hidden)   : $StartupVbs"
Write-Info "next: start the service (double-click start_asr.bat, or run the VBS), then"
Write-Info '      curl.exe --noproxy "*" http://127.0.0.1:8767/health'
Write-Info '      -> ok:true, device:"cuda", python:<runtime>\Scripts\python[w].exe, noBytecode:true'
exit 0
