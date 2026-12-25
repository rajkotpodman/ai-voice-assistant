# Changelog

All notable changes to **SpeakoFlow** (`rajkotpodman/ai-voice-assistant`) are documented in this file.

## [1.0.0] - 2026-12-25

### Added
- **Real-Human Video Avatar Overlay:** Dual-layered HTML5 `<video>` → `<canvas>` real-time green-screen chroma-key renderer with spill suppression, 4 bundled loops (`female_idle.mp4`, `female_talking.mp4`, `male_idle.mp4`, `male_talking.mp4`), 280 ms smooth cross-fade, transparent always-on-top borderless Tauri 2 window, aspect-ratio-locked resize, and Minimize-to-Avatar.
- **Wake Word, Silero VAD & Midnight Whisper Mode:** Built-in `hey_jarvis` pretrained wake word (`openwakeword`) with drop-in custom `.onnx` model support (`models/hey_jignesh.onnx`), Silero VAD speech gating with RMS energy fallback, and automatic Midnight Whisper Mode (`00:00–06:00` local time, default 35% volume) across Kokoro, Windows SAPI, and browser speech fallback.
- **Mid-Sentence Voice Barge-In:** Asynchronous, interruptible TTS playback so speaking during an assistant response immediately stops playback and transitions back to `listening`.
- **Persisted HUD Preferences (`logs/voice_prefs.json`):** Saves and reloads Wake Word, Whisper Mode, Phone Link, File Search, and Web Search toggles automatically across restarts.
- **On-Demand Live Screenshot Vision (`capture_screen`):** Lazy `960×540` JPEG capture invoked only when UIA text or Browser DOM is insufficient (e.g., Paint, MP3/video editors, Blender, Word/Excel layouts), with automatic vision-model fallback.
- **Automatic Android Incoming Call Handler (`android-bridge/`):** Priority 1 Bluetooth HFP + Priority 2 USB/Cable fallback + optional `scrcpy`, ADB `mCallState` monitoring (`1` → `2` → `0`), auto-answer delay, customizable greeting, live barge-in, and automatic 2–3 line call summaries saved to SQLite FTS5 memory.
- **Zero-Overhead Runtime Modes (`MODE_PROMPTS`):** Lazy Python dictionary switching cleanly between `call`, `pc_control`, and `chat` modes—only one prompt sent per Groq turn.
- **Optional Zero-Background-Load Tools:** Native Python local filesystem tool (`ai-brain/ai_brain/tools_fs.py`) restricted to safe user folders and Firecrawl live web search/scrape (`ai-brain/ai_brain/tools_web.py`) gated by `FIRECRAWL_API_KEY`, disabled during Call Mode, with Floating HUD and Settings toggles.
- **Open-Source Documentation & CI/CD:** Complete `README.md` with dashboard screenshot, `docs/` technical guides, `SECURITY.md`, `CONTRIBUTING.md`, `LICENSE`, GitHub Actions CI (`ci.yml`), and automated Windows Tauri 2 release workflow (`release-windows.yml`).

### Verified
- `py_compile` across all Python modules in `ai-brain/` and `android-bridge/`.
- 100% Tauri 2 IPC command parity (`88` invoked React commands matched across `382` registered handlers in `lib.rs`).
- All 4 avatar `.mp4` assets verified (`200 OK`) in both `public/avatars/` and `desktop-app/public/avatars/`, and `/api/avatars/status` returns `true` for all four loops.
- Clean frontend production build (`npm run build`).
