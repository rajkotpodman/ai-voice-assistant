param(
    [switch]$Offline,
    [switch]$NoVoiceLoop,
    [switch]$WithPhoneBridge
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BrainDir = Join-Path $Root "ai-brain"
$DesktopDir = Join-Path $Root "desktop-app"
$AndroidBridgeDir = Join-Path $Root "android-bridge"

$env:PC_ROBOT_BRIDGE_URL = "http://127.0.0.1:9420"
if (-not $env:WHISPER_MODEL) { $env:WHISPER_MODEL = "whisper-large-v3-turbo" }
if (-not $env:KOKORO_VOICE) { $env:KOKORO_VOICE = "af_heart" }
if (-not $env:KOKORO_BASE_URL) { $env:KOKORO_BASE_URL = "http://localhost:8880" }
if (-not $env:OLLAMA_BASE_URL) { $env:OLLAMA_BASE_URL = "http://localhost:11434" }
if (-not $env:OLLAMA_MODEL) { $env:OLLAMA_MODEL = "qwen2.5:3b" }

$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$PythonExe = if (Test-Path $VenvPython) { $VenvPython } else { "python" }

Write-Host "=== Starting AI Voice Assistant & PC Robot ===" -ForegroundColor Cyan
Write-Host "Emergency Kill Switch: Ctrl+Shift+X" -ForegroundColor Yellow
Write-Host "PC Robot Bridge URL:   $env:PC_ROBOT_BRIDGE_URL" -ForegroundColor Cyan

# 1. Start Python ai-brain voice-to-action server
$BrainArgs = @("-m", "ai_brain.server")
if (-not $NoVoiceLoop) { $BrainArgs += "--voice-loop" }
if ($Offline) { $BrainArgs += "--offline" }

$BrainProc = Start-Process -FilePath $PythonExe -ArgumentList $BrainArgs -WorkingDirectory $BrainDir -PassThru
Write-Host "[AI-BRAIN] Started (PID=$($BrainProc.Id)) on ws://127.0.0.1:8765" -ForegroundColor Green

# 1b. Optional Android Phone Link Bridge (Bluetooth-first / Cable-fallback; off by default to save RAM)
if ($WithPhoneBridge) {
    $BridgeScript = Join-Path $AndroidBridgeDir "pc_ws_bridge.py"
    if (Test-Path $BridgeScript) {
        $PhoneProc = Start-Process -FilePath $PythonExe -ArgumentList @($BridgeScript, "--enable-phone-link") -WorkingDirectory $AndroidBridgeDir -PassThru
        Write-Host "[PHONE-LINK] Started (PID=$($PhoneProc.Id)) on ws://127.0.0.1:9455" -ForegroundColor Green
    } else {
        Write-Host "[PHONE-LINK] Bridge script not found at $BridgeScript" -ForegroundColor Yellow
    }
}

# 2. Start Tauri 2 Desktop App (which hosts the localhost-only 127.0.0.1:9420 bridge)
$TauriExe = Join-Path $DesktopDir "src-tauri\target\release\speakoflow.exe"
if (Test-Path $TauriExe) {
    $AppProc = Start-Process -FilePath $TauriExe -WorkingDirectory $DesktopDir -PassThru
    Write-Host "[DESKTOP-APP] Launched $TauriExe (PID=$($AppProc.Id))" -ForegroundColor Green

    # 3. Verify http://127.0.0.1:9420/health responds with live JSON
    $BridgeReady = $false
    for ($i = 0; $i -lt 16; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $Health = Invoke-RestMethod -Uri "http://127.0.0.1:9420/health" -TimeoutSec 2
            $BridgeJson = $Health | ConvertTo-Json -Compress
            Write-Host "[BRIDGE] LIVE at http://127.0.0.1:9420/health -> $BridgeJson" -ForegroundColor Green
            $BridgeReady = $true
            break
        } catch {
            # Still starting up
        }
    }
    if (-not $BridgeReady) {
        Write-Host "[BRIDGE] Still starting. Open http://127.0.0.1:9420/health in your browser in a few seconds." -ForegroundColor Yellow
    }
} else {
    Write-Host "[DESKTOP-APP] Release binary not found at $TauriExe" -ForegroundColor Yellow
    Write-Host "  To start the desktop app with the 9420 bridge, run in desktop-app\:" -ForegroundColor Yellow
    Write-Host "    cargo tauri dev     (or 'cargo tauri build' to create speakoflow.exe)" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Health check: http://127.0.0.1:9420/health" -ForegroundColor Cyan
Write-Host "Press Ctrl+C in the AI-Brain window or use Ctrl+Shift+X to halt PC actions." -ForegroundColor Cyan
