# Local Kokoro-FastAPI CPU Setup Script for Windows 10/11
# Usage:
#   .\setup_kokoro.ps1
#   .\setup_kokoro.ps1 -Voice hf_alpha      # Hindi female voice
#   .\setup_kokoro.ps1 -Voice hm_omega      # Hindi male voice
#   .\setup_kokoro.ps1 -Port 8880

param(
    [string]$Voice = "af_heart",
    [int]$Port = 8880,
    [string]$InstallDir = "$PSScriptRoot\kokoro-fastapi"
)

$ErrorActionPreference = "Stop"

Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host " SpeakoFlow Local Kokoro-FastAPI Setup (Windows CPU) " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "Selected KOKORO_VOICE : $Voice"
Write-Host "Target URL            : http://localhost:$Port"
Write-Host ""

# Update .env if present (never writes API keys; only optional Kokoro vars)
$envFile = Join-Path $PSScriptRoot ".env"
if (Test-Path $envFile) {
    $lines = Get-Content $envFile | Where-Object {
        $_ -notmatch '^KOKORO_BASE_URL=' -and $_ -notmatch '^KOKORO_VOICE='
    }
    $lines += "KOKORO_BASE_URL=http://localhost:$Port"
    $lines += "KOKORO_VOICE=$Voice"
    Set-Content -Path $envFile -Value $lines -Encoding UTF8
    Write-Host "[OK] Updated .env with KOKORO_BASE_URL and KOKORO_VOICE=$Voice" -ForegroundColor Green
} else {
    Write-Host "[INFO] Optional env vars to add if desired:" -ForegroundColor Yellow
    Write-Host "       KOKORO_BASE_URL=http://localhost:$Port"
    Write-Host "       KOKORO_VOICE=$Voice"
}

# Option 1: Use Docker if installed and running
$dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
if ($dockerCmd) {
    Write-Host ""
    Write-Host "[INFO] Docker detected. Attempting CPU container launch..." -ForegroundColor Cyan
    try {
        docker info *> $null
        Write-Host "[INFO] Starting ghcr.io/remsky/kokoro-fastapi-cpu:latest on port $Port..." -ForegroundColor Green
        docker run --rm -p "${Port}:8880" -e "DEFAULT_VOICE=$Voice" ghcr.io/remsky/kokoro-fastapi-cpu:latest
        exit $LASTEXITCODE
    } catch {
        Write-Host "[WARN] Docker is installed but daemon is not running. Falling back to local Python setup..." -ForegroundColor Yellow
    }
}

# Option 2: Clone and run Kokoro-FastAPI in a local Python virtualenv
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Error "Git is required for local setup. Install Git for Windows (https://git-scm.com/download/win) or start Docker Desktop."
}

$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if (-not $pythonCmd) {
    Write-Error "Python 3.10+ is required for local CPU setup. Install from https://www.python.org/downloads/."
}

if (-not (Test-Path $InstallDir)) {
    Write-Host "[INFO] Cloning remsky/Kokoro-FastAPI into $InstallDir..." -ForegroundColor Cyan
    git clone https://github.com/remsky/Kokoro-FastAPI.git $InstallDir
} else {
    Write-Host "[OK] Existing Kokoro-FastAPI directory found at $InstallDir" -ForegroundColor Green
}

Push-Location $InstallDir
try {
    $venvDir = Join-Path $InstallDir ".venv"
    if (-not (Test-Path $venvDir)) {
        Write-Host "[INFO] Creating Python virtual environment..." -ForegroundColor Cyan
        python -m venv $venvDir
    }

    $venvPython = Join-Path $venvDir "Scripts\python.exe"
    Write-Host "[INFO] Upgrading pip and installing Kokoro-FastAPI CPU dependencies..." -ForegroundColor Cyan
    & $venvPython -m pip install --upgrade pip
    if (Test-Path (Join-Path $InstallDir "requirements.txt")) {
        & $venvPython -m pip install -r requirements.txt
    } else {
        & $venvPython -m pip install -e ".[cpu]"
    }

    $env:USE_GPU = "false"
    $env:USE_ONNX = "false"
    $env:DEFAULT_VOICE = $Voice
    $env:MODEL_DIR = "src/models"
    $env:VOICES_DIR = "src/voices/v1_0"
    $env:PORT = "$Port"

    Write-Host ""
    Write-Host "[OK] Launching Kokoro-FastAPI CPU server on http://localhost:$Port (voice: $Voice)" -ForegroundColor Green
    Write-Host "     Press Ctrl+C to stop."
    Write-Host ""

    if (Test-Path (Join-Path $InstallDir "api\src\main.py")) {
        & $venvPython -m uvicorn api.src.main:app --host 127.0.0.1 --port $Port
    } else {
        & $venvPython -m uvicorn main:app --host 127.0.0.1 --port $Port
    }
} finally {
    Pop-Location
}
