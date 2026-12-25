# Architecture Deep Dive

SpeakoFlow is engineered to feel like a responsive, photorealistic desktop AI companion on an **8 GB RAM Windows 10/11 PC**—without heavy 3D WebGL rigs, local 7B+ GPU requirements, or permanent background child processes.

## System Overview

```mermaid
flowchart TB
  subgraph UI["Tauri 2 Desktop App (desktop-app/)"]
    Main["Main Dashboard (index.html)"]
    HUD["Floating HUD (hud.html)"]
    Avatar["Avatar Overlay (avatar.html · Dual-Canvas Chroma-Key)"]
  end

  subgraph Rust["Rust Backend (src-tauri/ & crates/pc-robot/)"]
    IPC["IPC Router (382 registered · 88 React invokes)"]
    Bridge["HTTP Bridge (127.0.0.1:9420)"]
    Guard["Kill Switch (Ctrl+Shift+X) + USER_CONTROL Halo"]
  end

  subgraph Brain["Python AI Brain (ai-brain/ · ws://127.0.0.1:8765)"]
    Voice["Wake Word (hey_jarvis/.onnx) + Silero VAD + Barge-In"]
    Modes["MODE_PROMPTS (chat | pc_control | call)"]
    Router["Instant Router (<50ms) + Groq Tool Loop"]
    Tools["Lazy Tools (tools_fs.py + tools_web.py)"]
    Mem["SQLite FTS5 Memory + logs/voice_prefs.json"]
  end

  subgraph Phone["Android Bridge (android-bridge/ · ws://127.0.0.1:9455)"]
    Link["phone_link.py (Bluetooth HFP -> USB/Cable)"]
    Call["call_handler.py (mCallState 1 -> 2 -> 0)"]
  end

  Main & HUD <-->|"Tauri invoke()"| IPC
  HUD <-->|"WebSocket"| Brain
  Avatar <-->|"State Events"| Brain
  Router <--> Bridge
  Guard --> Bridge
  Link --> Call <--> Brain
  Router --> Tools
  Router <--> Mem
```

---

## 1. Tauri 2 + Rust IPC Layer (`desktop-app/src-tauri/`)

The desktop shell runs a lightweight WebView2 frontend powered by Rust (`desktop-app/src-tauri/src/lib.rs`) and the dedicated `pc_robot` crate (`desktop-app/crates/pc-robot/`).

- **Composed IPC Routing:**
  - `specta_builder` (`collect_commands![...]`) registers typed core commands (dictation, meetings, reminders, models, memory, auto-learn, updates, feedback, window drag/resize).
  - `raw_body_handler` streams binary audio chunks (`assistant_play_local_tts_chunk`, `assistant_conversation_audio`) directly without JSON overhead.
  - `pc_robot_handler` routes all `pc_robot_*` commands (UIA snapshots, Browser DOM, audit replay, BYO-Key Windows Credential Manager storage, kill switch, takeover halo, skills, and avatar window controls).
  - **Verified parity:** `88` invoked commands across React match `382` registered Rust handlers (`0` missing).
- **Local HTTP Bridge (`127.0.0.1:9420`):** Exposes `/health`, `/uia`, `/dom`, `/screen`, `/action`, `/takeover`, and `/skills` to the Python `ai-brain` service.
- **Borderless Overlay Windows (`tauri.conf.json`):**
  - `floating-hud` (`hud.html`): Always-on-top compact status pill and expandable control panel.
  - `avatar` (`avatar.html`): `transparent: true`, `decorations: false`, `alwaysOnTop: true`, `skipTaskbar: true`, `resizable: true` (`280×480` default, `160×274` minimum aspect-ratio-locked).

---

## 2. Python `ai-brain` WebSocket Service (`ai-brain/ai_brain/`)

`server.py` runs an asyncio WebSocket hub on `ws://127.0.0.1:8765` paired with an optional hands-free daemon thread (`--voice-loop`):

- **Voice Loop & Mid-Sentence Barge-In:**
  1. `WakeWordDetector` (`openwakeword`, ONNX CPU, ~50–100 MB RAM) listens locally for `hey_jarvis` (or a custom `.onnx` model) before sending any audio to Groq Whisper.
  2. `SileroVadDetector` (~10–20 MB RAM, RMS energy fallback) detects exact speech start/end while ignoring fans and typing.
  3. TTS playback (`Kokoro-FastAPI` or Windows SAPI) runs on a cancellable background thread (`speak_text_async`). If Silero VAD hears sustained speech (~240 ms) during playback, `cancel_current_speech()` immediately terminates audio, switches the avatar back to `listening`, and captures the new utterance.
- **Midnight Whisper Mode (`wake_word.py`):** Computes volume & rate dynamically (`auto` activates between `00:00` and `06:00` local time, defaulting to 35% volume and softened speech rate across Kokoro, SAPI, and browser fallback).
- **Online → Offline Automatic Fallback:** Probes `api.groq.com:443` with a fast TCP check. Online mode uses Groq (`whisper-large-v3-turbo` + `openai/gpt-oss-120b` → `llama-3.3-70b-versatile`). Offline mode switches automatically to `faster-whisper` + Ollama (`qwen2.5:3b`) + Kokoro TTS.
- **Dual-Brain Instant Router (`instant_router.py`):** Handles simple single-step commands (open apps, volume, mute, tabs, saved voice skills) in under ~50 ms without a cloud round-trip.

---

## 3. Single-Mode Runtime Prompts (`MODE_PROMPTS`)

Instead of stuffing every instruction into every LLM request, `server.py` maintains a tiny Python dictionary:

- **`call`** — Active only when `self.call_mode` is `True` (1–2 short, natural spoken sentences; zero markdown or emojis).
- **`pc_control`** — Active only when controlling Windows apps or editing software (inspect UIA/DOM first, call `capture_screen` vision only when needed).
- **`chat`** — Default fallback (`SYSTEM_INSTRUCTION`).

`select_mode_prompt()` returns **strictly one** prompt string per Groq turn (priority: `call` → `pc_control` → `chat`). Prompts are never concatenated.

---

## 4. Dual-Canvas Real-Human Video Avatar Pipeline

Located in `desktop-app/src/components/AvatarOverlay.tsx` and served via `avatar.html`:

- **Assets:** Four bundled green-screen MP4 loops mirrored in `public/avatars/` and `desktop-app/public/avatars/`:
  - `female_idle.mp4` & `female_talking.mp4`
  - `male_idle.mp4` & `male_talking.mp4`
- **Auto-Detection:** Probes `/api/avatars/status` (`{ femaleIdle, maleIdle, femaleTalking, maleTalking }`) with zero 404 console errors.
- **Chroma-Key Compositing:** Each hidden `<video>` (`muted`, `loop`, `playsInline`, `autoPlay`) feeds an HTML5 `<canvas>` pixel pass with configurable green-screen threshold and spill suppression, outputting transparent alpha pixels directly over the desktop.
- **Smooth Cross-Fade:** Transitions between `idle` and `talking` canvases over ~280 ms whenever the assistant enters or leaves `speaking` state—no flicker, no green box, and no 3D GPU overhead.

---

## 5. Persistent Memory & Preferences

- **`logs/memory.json` / SQLite FTS5 (`memory_store.py`):** Full-text searchable long-term memory for user preferences, habits, and automatic 2–3 line Android call summaries.
- **`logs/skills.json` (`skills_store.py`):** Reusable multi-step `L0`–`L3` voice skills compiled from repeated actions in `logs/actions.jsonl`.
- **`logs/voice_prefs.json` (`wake_word.py` / `server.ts`):** Atomic JSON persistence for Wake Word, Whisper Mode, Phone Link, File Search, Web Search, and optional `allowedRoots`.
