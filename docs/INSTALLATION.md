# Windows 10/11 Installation Guide

Complete setup guide for running **SpeakoFlow** on Windows 10/11 x64 (including 8 GB RAM laptops).

## Option 1: Install Pre-Built Release (Easiest)

1. Download the latest `.exe` (NSIS) or `.msi` installer from **[GitHub Releases](https://github.com/rajkotpodman/ai-voice-assistant/releases/latest)**.
2. Run the installer. (If SmartScreen shows a warning on an unsigned community release, click **More info → Run anyway**.)
3. Open **SpeakoFlow → Settings / Keys** and enter your `GROQ_API_KEY` (stored in Windows Credential Manager).

---

## Option 2: Build & Run from Source

### Prerequisites

| Tool | Recommended Version | Purpose |
| :--- | :--- | :--- |
| **Git** | Latest | Clone repository |
| **Python** | 3.11+ (64-bit) | `ai-brain` & `android-bridge` |
| **Node.js** | 20 LTS+ *(or Bun)* | Frontend build & Vite dev server |
| **Rust (MSVC)** | Stable (`rustup`) | Tauri 2 shell & `pc_robot` crate |
| **Visual Studio Build Tools** | 2022 (`Desktop development with C++`) | Compiling Rust/native dependencies |
| **WebView2 Runtime** | Pre-installed on Windows 11 (Evergreen) | Transparent overlay rendering |
| **VB-Cable** *(optional)* | Latest free driver | Clean audio routing for Android Call Mode |

### Step 1: Clone & Create `.env`

```powershell
git clone https://github.com/rajkotpodman/ai-voice-assistant.git
cd ai-voice-assistant
Copy-Item .env.example .env
notepad .env
```

Fill in at minimum:
```env
GROQ_API_KEY=gsk_your_key_here
WAKE_WORD_MODEL=hey_jarvis
WAKE_WORD_THRESHOLD=0.55
WHISPER_MODE=auto
WHISPER_VOLUME=0.35
# Optional live web search/scrape
FIRECRAWL_API_KEY=
```

### Step 2: Python Environment (`ai-brain`)

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r ai-brain\requirements.txt

# Optional lightweight Wake Word + Silero VAD (~60-120 MB RAM on CPU)
.\.venv\Scripts\python.exe -m pip install openwakeword silero-vad
```

### Step 3: Frontend Dependencies & Desktop Build

```powershell
npm install
cd desktop-app
npx tauri build --target x86_64-pc-windows-msvc
```

Installers will be generated inside:
- `desktop-app\src-tauri\target\x86_64-pc-windows-msvc\release\bundle\nsis\*.exe`
- `desktop-app\src-tauri\target\x86_64-pc-windows-msvc\release\bundle\msi\*.msi`

### Step 4: Quick Launch (Dev / Dual Service)

```powershell
.\start_assistant.ps1
```

---

## Optional Offline Mode (No Internet Needed)

When offline (or launched with `.\start_assistant.ps1 -Offline`), SpeakoFlow automatically falls back to local models:

1. **Ollama (LLM):** Install [Ollama](https://ollama.com/) and pull a compact model:
   ```powershell
   ollama pull qwen2.5:3b
   ```
2. **Kokoro-FastAPI (TTS):** Start locally on `http://localhost:8880` (or run `.\setup_kokoro.ps1`). If Kokoro isn't running, SpeakoFlow automatically falls back to Windows SAPI speech synthesis.
3. **faster-whisper (STT):** Configured automatically when offline.

---

## Using a Custom Wake Word (`.onnx`)

The default wake word is **`hey_jarvis`**, which works out of the box with `openwakeword` (no extra file required).

To use your own custom wake word (e.g., `hey_jignesh.onnx`):
1. Place the trained model inside `models/` (all `*.onnx` files are already gitignored):
   ```text
   models/hey_jignesh.onnx
   ```
2. Update `.env`:
   ```env
   WAKE_WORD_MODEL=models/hey_jignesh.onnx
   WAKE_WORD_THRESHOLD=0.55
   ```
   *(Or select/change it directly from the Floating HUD; it persists in `logs/voice_prefs.json`.)*
3. Restart `ai-brain` with `--voice-loop`.

---

## Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| `openwakeword` or `silero-vad` warning at startup | Run `.\.venv\Scripts\python.exe -m pip install openwakeword silero-vad`. Without them, `--voice-loop` gracefully falls back to RMS energy detection. |
| Avatar window looks invisible or won't show | Verify WebView2 Runtime is installed and all 4 videos exist in `desktop-app/public/avatars/`. Use **Minimize to Avatar** or check `/api/avatars/status`. |
| `FIRECRAWL_API_KEY` error on web search | Expected when blank—add your key to `.env` or toggle **Web Search (Firecrawl)** off in the HUD. |
| `cargo tauri build` fails with `MAX_PATH` on Windows | Set `$env:CARGO_TARGET_DIR = "C:\t"` and enable Windows Long Paths in Registry/Git (`git config --system core.longpaths true`). |
| Voice replies keep playing while talking | Make sure `silero-vad` is installed and your headset/mic isn't picking up speaker feedback (lower speaker volume or use headphones). |
