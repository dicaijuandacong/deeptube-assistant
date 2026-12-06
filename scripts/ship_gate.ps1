param(
    [string]$PythonExe = "",
    [string]$PublicRoot = ""
)
# Ship gate: everything must be green before any deploy or public push.
# Fails fast with a clear message; exits non-zero on the first failure.
$ErrorActionPreference = "Stop"
Set-StrictMode -Version 2.0

if (-not $PublicRoot) { $PublicRoot = Split-Path -Parent $PSScriptRoot }

# Find a Python: repo-local runtime first, then PATH.
if (-not $PythonExe) {
    $candidates = @(
        (Join-Path $PublicRoot "runtime\asr-venv\Scripts\python.exe"),
        "python.exe"
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { $PythonExe = $candidate; break }
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($cmd) { $PythonExe = $cmd.Source; break }
    }
}
if (-not $PythonExe) { throw "no Python found: build runtime\asr-venv (scripts\setup_asr_runtime.ps1) or pass -PythonExe" }

function Step([string]$Name, [scriptblock]$Run) {
    Write-Host "`n==> $Name" -ForegroundColor Cyan
    & $Run
    if ($LASTEXITCODE -ne 0) {
        Write-Host "`nFAILED: $Name" -ForegroundColor Red
        exit $LASTEXITCODE
    }
    Write-Host "OK: $Name" -ForegroundColor Green
}

Push-Location $PublicRoot
try {
    Step "Node extension tests (all .test.mjs)" {
        # Log everything; on failure print the failing test names, not TAP noise.
        # PS 5.1 wraps native stderr in ErrorRecords; EAP=Stop would throw
        # NativeCommandError and mask the real verdict. Capture with 2>&1 under
        # Continue instead, so stdout and stderr both survive intact.
        $log = Join-Path $env:TEMP "ship_gate_node_tests.log"
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $output = node --test tests/*.test.mjs 2>&1 | ForEach-Object { "$_" }
        $code = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        $output | Out-File -Encoding utf8 $log
        $output | Select-Object -Last 8
        if ($code -ne 0) {
            Write-Host "--- failing tests ---" -ForegroundColor Yellow
            $output | Select-String -Pattern "^not ok" | ForEach-Object { Write-Host $_.Line }
        }
        $global:LASTEXITCODE = $code
    }
    Step "Python ASR tests (all test_asr_*.py)" {
        # Same stderr guard: unittest writes all progress/summary to stderr.
        $log = Join-Path $env:TEMP "ship_gate_python_tests.log"
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        $output = & $PythonExe -X utf8 -B -m unittest discover -s tests -p "test_asr_*.py" 2>&1 | ForEach-Object { "$_" }
        $code = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        $output | Out-File -Encoding utf8 $log
        $output | Select-Object -Last 8
        if ($code -ne 0) {
            Write-Host "--- failing tests ---" -ForegroundColor Yellow
            $output | Select-String -Pattern "^(FAIL|ERROR): " | ForEach-Object { Write-Host $_.Line }
        }
        $global:LASTEXITCODE = $code
    }
    Step "Sensitive-data scan (no keys, no personal paths)" {
        # The scanner itself holds the pattern strings, so it is exempt;
        # everything else in the tree must be clean.
        $files = Get-ChildItem -Recurse -File |
            Where-Object { $_.FullName -notmatch "\\.git\\" -and $_.Name -ne "ship_gate.ps1" }
        $hits = Select-String -Path $files.FullName `
            -Pattern "Taoge|CacheHub|dicaijuandacong|467283760|qq\.com|CKTioge|CK \(Taoge\)|sk-[A-Za-z0-9]{20,}|gsk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]|github_pat_|E:\\project|E:/project|逆向深造|C:\\Users" `
            -ErrorAction SilentlyContinue
        if ($hits) {
            $hits | ForEach-Object { Write-Host ($_.Path + ": " + $_.Line.Trim()) }
            throw "sensitive data found in the public tree"
        }
    }
    Write-Host "`nSHIP GATE PASSED — safe to deploy or push." -ForegroundColor Green
} finally {
    Pop-Location
}
