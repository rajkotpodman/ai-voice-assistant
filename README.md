# AI Voice Assistant & PC Robot (Windows 10/11 x64)

Ultra-fast, security-first Windows 10/11 x64 AI Voice Assistant & PC Robot with live screen perception (`960x540` JPEG dirty-region diffing + Windows UI Automation), a 5-level action ladder (`L0`–`L4`), a global hardware Kill Switch (`Ctrl+Shift+X`), automatic **Online -> Offline** fallback, and a rooted Android (Termux) LAN/USB bridge.

---

## Architecture

```mermaid
flowchart LR
  User["User Voice / Screen / Android Phone"] -->|"Mic PCM16 + 960x540 Dirty JPEG"| Brain["ai-brain (Python 3.11+ / Pipecat)"]
  Brain -->|"ONLINE: Gemini Live WS / Groq Backup"| Cloud["Gemini Live & Groq"]
  Brain -->|"OFFLINE Fallback (No Internet)"| Local["faster-whisper + Ollama qwen2.5:3b + Kokoro-FastAPI"]
  Brain -->|"Tool Calls + Verbal Confirmation Guard"| Rust["desktop-app (Rust / Tauri 2 + pc_robot)"]
  Rust -->|"L0 CLI / L1 UIA / L2 Shortcut / L3 Unicode Paste / L4 Click"| Win["Windows 10/11 OS"]
  KS["Kill Switch (Ctrl+Shift+X)"] -->|"Immediate Halt"| Rust
  Rust -->|"Audit & Replay"| Logs["logs/actions.jsonl & logs/calls.jsonl"]
  Android["android-bridge (Termux + Root)"] <-->|"ws://192.168.x.x:9455"| Brain
```

---

## Setup: Windows 10/11 x64

### 1. Python AI Brain (`ai-brain/`)
```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r ai-brain\requirements.txt
```

### 2. Rust PC Robot & Tauri 2 HUD (`desktop-app/`)
```powershell
cd desktop-app\crates\pc-robot
cargo test
```
*(To build the full Tauri 2 desktop installer, install Node.js/Bun, CMake, and MSVC Build Tools, then run `cargo tauri build` inside `desktop-app/`.)*

### 3. Launch Both Together
```powershell
.\start_assistant.ps1
```
API keys (Gemini / Groq) are **BYO-Key** and stored exclusively in **Windows Credential Manager** via the HUD **BYO-Key Settings** tab—never hardcoded.

---

## Offline Mode (Zero Internet Required)
When internet drops (or `--offline` is passed), `ai-brain` switches automatically and shows an **`OFFLINE`** badge on the HUD:
1. **STT:** `faster-whisper` (`base` / `small` CPU `int8`)
2. **LLM:** Local [Ollama](https://ollama.com/) running `qwen2.5:3b` (`http://localhost:11434/v1`)
3. **TTS:** Local `remsky/Kokoro-FastAPI` (`http://localhost:8880/v1`)

```powershell
ollama pull qwen2.5:3b
.\start_assistant.ps1 -Offline
```

---

## Custom Wake Word (`.onnx`), Silero VAD & Midnight Whisper Mode

Install the optional lightweight CPU packages inside your Python venv:
```powershell
.\.venv\Scripts\python.exe -m pip install openwakeword silero-vad
```
*(If omitted, `--voice-loop` gracefully falls back to RMS energy detection without crashing.)*

### Drop In a Custom Wake Word File
1. Place your custom ONNX wake word file (e.g., `hey_buddy.onnx`) inside `models/` (all `*.onnx` files are already gitignored).
2. The default built-in `openwakeword` model is `hey_jarvis` (works out of the box with no extra `.onnx` file). To override it later with a custom file such as `models/hey_jignesh.onnx`, set:
   ```powershell
   $env:WAKE_WORD_MODEL="models/hey_jignesh.onnx"
   $env:WAKE_WORD_THRESHOLD="0.55"
   ```
3. When `--voice-loop` runs, the assistant stays silent and sends **no audio to Groq Whisper** until the wake word triggers. Silero VAD then detects exact speech start and stop (ignoring fans, typing, and short noise bursts).

### Midnight Whisper Mode
- Controlled by `WHISPER_MODE` (`auto` / `on` / `off`, default `auto`) and `WHISPER_VOLUME` (default `0.35` = 35%).
- In `auto` mode between `00:00` and `06:00` local time, playback volume automatically drops to 35% with a slightly softened speech rate across Kokoro, Windows SAPI, and browser speech fallback.
- You can toggle **Wake Word** and **Whisper Mode** directly from the **Floating HUD** and **Assistant Settings** panel.

---

## Android Bridge (Rooted Android + Termux over LAN / USB Tether)
1. On your rooted Android phone inside Termux:
   ```bash
   cd android-bridge/termux
   bash install_termux_bridge.sh
   python termux_root_call_hook.py --pc-ip 192.168.1.100
   ```
2. Toggle **`AI Call Auto-Answer: On / Off`** directly from the Windows Floating HUD. Call transcripts and summaries are saved to `logs/calls.jsonl`.

---

## Security Controls
- **Global Hardware Kill Switch (`Ctrl+Shift+X`):** Immediately halts all `L0`–`L4` mouse, keyboard, and CLI actions.
- **Destructive Command Blocklist:** Blocks `format`, `rmdir /s`, `del`, `shutdown`, `diskpart`, `bcdedit`, etc. unless explicitly approved.
- **Verbal Confirmation Gate:** Forces verbal confirmation before destructive CLI, file deletion, or message-sending actions.

---

## License Attribution
- **`SpeakoFlow`** (`vendor/SpeakoFlow`): MIT License — Copyright (c) 2026 Abhishek Barali, Copyright (c) 2025 CJ Pais
- **`Pipecat`** (`vendor/pipecat`): BSD-2-Clause License — Copyright (c) 2024–2026 Daily
- **`VoxPilot`** (`vendor/voxpilot`): MIT License — Copyright (c) 2026 codeninjavik
