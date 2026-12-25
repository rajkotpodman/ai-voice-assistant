<div align="center">

# SpeakoFlow

**Lightweight, Real-Human Video Avatar AI Voice Assistant & Android Call Handler for Windows 10/11**  
*Runs smoothly on an everyday 8GB RAM PC — no 24GB VRAM GPU required.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows 10/11](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D6?logo=windows&logoColor=white)](docs/INSTALLATION.md)
[![Tauri 2 + Rust](https://img.shields.io/badge/Tauri%202-Rust-FFC131?logo=tauri&logoColor=black)](docs/ARCHITECTURE.md)
[![Python 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](ai-brain/README.md)
[![Groq Powered](https://img.shields.io/badge/LLM%20%26%20STT-Groq%20Cloud-F55036)](https://groq.com/)
[![Release](https://img.shields.io/github/v/release/rajkotpodman/ai-voice-assistant?label=Release&color=10B981)](https://github.com/rajkotpodman/ai-voice-assistant/releases/latest)
[![Stars](https://img.shields.io/github/stars/rajkotpodman/ai-voice-assistant?style=social)](https://github.com/rajkotpodman/ai-voice-assistant/stargazers)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

<br />

![SpeakoFlow Dashboard](docs/assets/speakoflow-dashboard.png)

<br />

**[Download Latest Release](https://github.com/rajkotpodman/ai-voice-assistant/releases/latest)** ·
**[Quick Start](#quick-start)** ·
**[Features](#feature-highlights)** ·
**[Architecture](#architecture)** ·
**[Android Call Mode](#android-call-mode-setup)** ·
**[Roadmap](#roadmap)**

</div>

---

## Why SpeakoFlow?

Most photorealistic AI avatar assistants force you to run heavy 3D WebGL rigs, local 7B–14B models, or bloated Node/MCP child processes that demand **16–24 GB VRAM** and freeze everyday laptops.

**SpeakoFlow takes a smarter approach:**

| Challenge | How SpeakoFlow Solves It |
| :--- | :--- |
| Heavy 3D / GPU avatar engines | Real-time **HTML5 `<video>` → `<canvas>` green-screen chroma-key renderer** with bundled photorealistic loops (`male`/`female` × `idle`/`talking`) and 280 ms cross-fade — zero Three.js, near-zero VRAM. |
| Sluggish multi-second voice replies | Ultra-fast **Groq Cloud** pipeline (`Whisper Large v3 Turbo` STT + `GPT-OSS 120B` reasoning) with instant local fallback (**faster-whisper + Ollama `qwen2.5:3b` + Kokoro TTS**). |
| Talking over your assistant | True **mid-sentence voice barge-in** powered by **Silero VAD** — interrupt anytime and SpeakoFlow stops speaking immediately to listen. |
| Wasting tokens on screenshots & tools | **UIA text & Browser DOM first**, lazy `capture_screen` (`960×540`) vision only for visual/canvas apps, and zero-background-load optional Python tools. |
| Missed calls while working | Built-in **Android Incoming Call Handler** over **Bluetooth HFP** (wireless, no root) or **USB/ADB** with auto-answer, live barge-in, and automatic call summaries. |

---

## Feature Highlights

| Feature | What You Get |
| :--- | :--- |
| **Real-Human Video Avatar Overlay** | Dual-layered `<video>` → `<canvas>` chroma-key renderer with green-screen removal & spill suppression, 4 bundled loops (`male`/`female` × `idle`/`talking`), smooth 280 ms idle ↔ talking cross-fade, transparent borderless always-on-top Tauri 2 window, drag & aspect-ratio-locked resize, and one-click **Minimize to Avatar**. |
| **Ultra-Fast Voice & Barge-In Pipeline** | Built-in `hey_jarvis` wake word (`openwakeword`, plus drop-in custom `.onnx` support like `models/hey_jignesh.onnx`), **Silero VAD**, **Whisper Large v3 Turbo** STT, **GPT-OSS 120B** LLM (with `llama-3.3-70b-versatile` fallback), **Kokoro / Windows SAPI** TTS, **Midnight Whisper Mode** (auto 35% volume from `00:00–06:00`), and true mid-sentence barge-in. |
| **SpeakoFlow Productivity Suite** | **Dictate** (`Ctrl+Win`), **Hands-free** (`Space` while dictating), **Dictate & Clean up** (`Ctrl+Win+Shift`), **Ask the Assistant** (`Ctrl+Alt`), **Start a Conversation** (`Ctrl+Alt+C`), and **Cancel** (`Esc`), plus **History**, **Meetings**, **AI Cleanup**, **Dictionary**, **Insights**, and **Models** management. |
| **Desktop Control + On-Demand Vision** | Semantic Windows **UI Automation (UIA)** and **Browser DOM** extraction first. Invokes lazy `capture_screen` (max `960×540` JPEG) *only* when visual context is required (Paint, Excel, Word layouts, MP3 cutters, video editors, Blender) — saving tokens and RAM. |
| **Smart Runtime Modes (`MODE_PROMPTS`)** | Zero-overhead Python dictionary lazily picks strictly **one** mode string per turn — `chat`, `pc_control`, or `call` — never concatenated. |
| **Android Incoming Call Handler** | Priority 1 **Bluetooth HFP** (wireless, no root) + Priority 2 **USB/Cable** fallback + optional `scrcpy` mirror. Auto-detects phone connect/disconnect, auto-answers with a customizable greeting, supports live barge-in, and saves 2–3 line call summaries into local SQLite FTS5 memory. |
| **Lightweight Optional Tools** | Native Python **Local Filesystem** tool (`tools_fs.py`, restricted to safe user folders) and **Firecrawl Live Web Search/Scrape** (`tools_web.py`, API-key gated). Zero permanent Node.js/MCP child processes; both stay disabled during Call Mode. |
| **Privacy & Safety First** | Global Hardware **Kill Switch (`Ctrl+Shift+X`)**, strict allowed folder confinement, verbal confirmation before destructive commands or file overwrites, server-side-only API keys, and local `logs/voice_prefs.json` persistence. |

---

## Quick Start

### Option 1: Download Windows Installer *(Recommended)*

1. Open the **[Releases](https://github.com/rajkotpodman/ai-voice-assistant/releases/latest)** page.
2. Download the latest `SpeakoFlow_*_x64-setup.exe` (NSIS) or `.msi` installer for Windows 10/11 x64.
3. Launch **SpeakoFlow**, open **Keys / Settings**, and add your `GROQ_API_KEY` (or run offline with Ollama + Kokoro).

> **Note:** If Windows SmartScreen warns about an unsigned community build, click **More info → Run anyway**.

### Option 2: Run from Source (Windows 10/11)

Prerequisites: **Git**, **Python 3.11+**, **Node.js 20+** (or Bun), **Rust stable (MSVC)**, and **WebView2 Runtime**. See [docs/INSTALLATION.md](docs/INSTALLATION.md) for full details and troubleshooting.

```powershell
# 1. Clone the repository
git clone https://github.com/rajkotpodman/ai-voice-assistant.git
cd ai-voice-assistant

# 2. Configure environment variables (never commit .env)
Copy-Item .env.example .env
# Edit .env and add your GROQ_API_KEY (and optional FIRECRAWL_API_KEY)

# 3. Set up the lightweight Python AI Brain
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r ai-brain\requirements.txt
# Optional: wake word + Silero VAD (~60–120 MB RAM CPU)
.\.venv\Scripts\python.exe -m pip install openwakeword silero-vad

# 4. Install frontend dependencies
npm install

# 5. Build the Tauri 2 Windows desktop app & installer
cd desktop-app
npx tauri build --target x86_64-pc-windows-msvc
```

To launch the Python AI Brain and desktop HUD together during development:

```powershell
.\start_assistant.ps1
# Or force 100% offline mode (faster-whisper + Ollama + Kokoro):
.\start_assistant.ps1 -Offline
```

---

## Configuration

### Environment Variables (`.env`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GROQ_API_KEY` | *(required for online)* | Powers Groq Whisper STT (`whisper-large-v3-turbo`) and Groq LLMs (`openai/gpt-oss-120b` → `llama-3.3-70b-versatile`). |
| `WAKE_WORD_MODEL` | `hey_jarvis` | Built-in `openwakeword` model or path to a custom `.onnx` file (e.g., `models/hey_jignesh.onnx`). |
| `WAKE_WORD_THRESHOLD` | `0.55` | Detection sensitivity (`0.10–0.99`). |
| `WHISPER_MODE` | `auto` | Midnight Whisper Mode (`auto` = 00:00–06:00 local time, `on`, or `off`). |
| `WHISPER_VOLUME` | `0.35` | Playback volume multiplier while Midnight Whisper Mode is active (`0.05–1.0`). |
| `FIRECRAWL_API_KEY` | *(optional)* | Enables live web search & page scraping in `tools_web.py`. Leave blank to disable cleanly. |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Local Ollama endpoint for offline LLM fallback. |
| `OLLAMA_MODEL` | `qwen2.5:3b` | Local offline model name. |
| `KOKORO_BASE_URL` | `http://localhost:8880` | Local Kokoro-FastAPI TTS endpoint (falls back to Windows SAPI / browser speech). |
| `KOKORO_VOICE` | `af_heart` | Default Kokoro voice preset. |
| `PC_ROBOT_BRIDGE_URL` | `http://127.0.0.1:9420` | Local HTTP bridge between Python `ai-brain` and the Rust `pc_robot` crate. |

### Persisted HUD & Settings Toggles (`logs/voice_prefs.json`)

Every toggle changed in the Floating HUD or Assistant settings persists automatically (gitignored):

| Key | Default | Description |
| :--- | :---: | :--- |
| `wakeWordEnabled` | `true` | Gate mic input behind wake word before sending audio to Groq Whisper. |
| `wakeWordModel` / `wakeWordThreshold` | `"hey_jarvis"` / `0.55` | Active wake word model and sensitivity. |
| `whisperMode` / `whisperVolume` | `"auto"` / `0.35` | Midnight Whisper schedule and volume. |
| `autoConnectPhone` / `preferredPhoneMode` | `true` / `"bluetooth"` | Phone Link priority (`bluetooth`, `cable`, or `ask`). |
| `autoAnswerDelaySec` / `useScrcpy` | `2` / `false` | Seconds before auto-answer and optional `scrcpy` mirror toggle. |
| `enableFsTool` / `enableWebTool` | `true` / `true` | Lazy local File Search and Firecrawl Web Search toggles. |
| `allowedRoots` | `[]` *(uses Desktop/Docs/Downloads)* | Optional additional safe folders for `tools_fs.py`. |

---

## Android Call Mode Setup

Answer incoming Android SIM calls hands-free without rooting your phone:

1. **Pair Audio (Priority 1 — Bluetooth HFP):** Pair your Android phone with Windows Bluetooth so it exposes *Hands-Free AG Audio*. Install optional **VB-Cable** for clean virtual audio routing (`CABLE Input` / `CABLE Output`).
2. **Enable Call Detection (Optional Cable/Wireless ADB):** Connect via USB or Wireless ADB (`adb connect <phone-ip>:<port>`) so `call_handler.py` tracks exact `mCallState` transitions (`1` Ringing → `2` Active → `0` Idle).
3. **Auto-Answer & Summaries:** Enable **Auto-Answer** in the Floating HUD. When a call finishes, SpeakoFlow restores normal PC audio and saves a 2–3 line call summary to local SQLite FTS5 memory.

👉 Full step-by-step setup and echo-prevention guide: **[docs/ANDROID_CALL_MODE.md](docs/ANDROID_CALL_MODE.md)**

---

## Architecture

```mermaid
flowchart LR
  Mic["Mic + Wake Word (hey_jarvis / .onnx)"] --> VAD["Silero VAD + Barge-In"]
  VAD -->|"Online"| Groq["Groq Whisper Turbo + GPT-OSS 120B"]
  VAD -->|"Offline Fallback"| Local["faster-whisper + Ollama qwen2.5:3b"]
  Groq --> Brain["ai-brain (Python WS :8765) · MODE_PROMPTS"]
  Local --> Brain
  Brain --> TTS["Kokoro-FastAPI / Windows SAPI (Whisper Mode)"]
  TTS --> Avatar["Real-Human Video Avatar Overlay (Dual Canvas Chroma-Key)"]
  Brain <-->|"UIA / DOM / Lazy 960×540 Vision"| Rust["Tauri 2 + Rust pc_robot (:9420)"]
  Rust --> Win["Windows 10/11 Apps"]
  Brain <-->|"BT HFP / ADB / Optional scrcpy"| Phone["android-bridge (Call Handler)"]
  Brain <-->|"Lazy On-Demand"| Tools["tools_fs.py + tools_web.py (Firecrawl)"]
  Brain <--> Mem["SQLite FTS5 Memory + logs/voice_prefs.json"]
  KS["Kill Switch (Ctrl+Shift+X)"] -.->|"Immediate Halt"| Rust
```

---

## Documentation

- **[Architecture Deep Dive](docs/ARCHITECTURE.md)** — Tauri 2 + Rust IPC, Python WebSocket service, `MODE_PROMPTS`, dual-canvas chroma-key pipeline, and SQLite FTS5 memory.
- **[Windows Installation Guide](docs/INSTALLATION.md)** — Prerequisites, `.env` setup, offline Ollama/Kokoro setup, custom `.onnx` wake words, and troubleshooting.
- **[Android Call Mode Guide](docs/ANDROID_CALL_MODE.md)** — Bluetooth HFP, VB-Cable, Wireless ADB (`mCallState`), optional `scrcpy`, and echo prevention.
- **[Tools & Runtime Modes](docs/TOOLS_AND_MODES.md)** — `tools_fs.py`, `tools_web.py` (Firecrawl), lazy `capture_screen` vision, and `MODE_PROMPTS` rules.
- **[Security Policy](SECURITY.md)** · **[Contributing](CONTRIBUTING.md)** · **[Changelog](CHANGELOG.md)**

---

## Roadmap

- [x] Real-human dual-canvas chroma-key video avatar overlay (male & female idle/talking loops)
- [x] Wake Word (`hey_jarvis` + custom `.onnx`), Silero VAD, Midnight Whisper Mode & true barge-in
- [x] On-demand `capture_screen` (`960×540`) vision + UIA/Browser DOM priority
- [x] Automatic Android Incoming Call Handler (Bluetooth HFP + USB/ADB + call summaries)
- [x] Zero-overhead `MODE_PROMPTS` + lazy `tools_fs.py` & `tools_web.py` (Firecrawl)
- [x] Automated GitHub Actions CI & Windows NSIS/MSI release pipeline
- [ ] Optional signed Windows installer builds & automatic delta updates
- [ ] Community custom avatar loop pack & lip-sync smoothing presets
- [ ] Multi-language quick voice profile switching (English / Hindi / Gujarati)

---

## Contributing

Contributions, bug reports, and feature ideas are warmly welcomed! Check **[CONTRIBUTING.md](CONTRIBUTING.md)** to get started and run the automated checks before opening a PR.

## License

Released under the **[MIT License](LICENSE)** — Copyright (c) 2026 Jignesh Kariya / `rajkotpodman`.

Upstream component attributions:
- `SpeakoFlow` desktop shell: MIT License — Copyright (c) 2026 Abhishek Barali, Copyright (c) 2025 CJ Pais
- `Pipecat`: BSD-2-Clause License — Copyright (c) 2024–2026 Daily
- `VoxPilot`: MIT License — Copyright (c) 2026 codeninjavik

---

<div align="center">

**If SpeakoFlow saves you RAM, speeds up your workflow, or answers your calls — please consider giving it a ⭐ on GitHub!**

[![Star SpeakoFlow](https://img.shields.io/github/stars/rajkotpodman/ai-voice-assistant?style=for-the-badge&logo=github&label=Star%20this%20repo)](https://github.com/rajkotpodman/ai-voice-assistant)

</div>
