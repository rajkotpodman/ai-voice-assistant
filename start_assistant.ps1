param(
    [switch]$Offline
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$BrainDir = Join-Path $Root "ai-brain"
$DesktopDir = Join-Path $Root "desktop-app"

$VenvPython = Join-Path $Root ".venv\Scripts\python.exe"
$PythonExe = if (Test-Path $VenvPython) { $VenvPython } else { "python" }

Write-Host "=== Starting AI Voice Assistant & PC Robot ===" -ForegroundColor Cyan
Write-Host "Emergency Kill Switch: Ctrl+Shift+X" -ForegroundColor Yellow

$BrainArgs = @("-m", "ai_brain.server")
if ($Offline) { $BrainArgs += "--offline" }

$BrainProc = Start-Process -FilePath $PythonExe -ArgumentList $BrainArgs -WorkingDirectory $BrainDir -PassThru
Write-Host "[AI-BRAIN] Started (PID=$($BrainProc.Id)) on ws://127.0.0.1:8765" -ForegroundColor Green

$TauriExe = Join-Path $DesktopDir "src-tauri\target\release\speakoflow.exe"
if (Test-Path $TauriExe) {
    $AppProc = Start-Process -FilePath $TauriExe -WorkingDirectory $DesktopDir -PassThru
    Write-Host "[DESKTOP-APP] Launched $TauriExe (PID=$($AppProc.Id))" -ForegroundColor Green
} else {
    Write-Host "[DESKTOP-APP] Release binary not built yet; running pc_robot verification..." -ForegroundColor Yellow
    Push-Location (Join-Path $DesktopDir "crates\pc-robot")
    cargo test
    Pop-Location
}

Write-Host "Press Ctrl+C in the AI-Brain window or use Ctrl+Shift+X to halt actions." -ForegroundColor Cyan
