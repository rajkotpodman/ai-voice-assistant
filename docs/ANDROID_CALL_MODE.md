# Android Call Mode Guide

SpeakoFlow includes a lightweight, automatic Android Incoming Call Handler in `android-bridge/` that lets your PC answer live SIM calls hands-free—**no root required** for standard Bluetooth HFP + optional ADB mode.

## Connection Priority & Auto-Detection (`phone_link.py`)

| Priority | Transport | Requirements | How It Works |
| :---: | :--- | :--- | :--- |
| **1 (Default)** | **Bluetooth HFP** | Windows Bluetooth + paired Android phone | Monitors Windows *Hands-Free AG Audio* endpoints. Automatically selects your phone when paired and restores normal PC audio on disconnect. |
| **2 (Fallback)** | **USB / Cable** | USB data cable + optional ADB | Used automatically if Bluetooth is unavailable. Detects USB Android devices via `adb devices` or USB/VB-Cable audio endpoints. |
| **Optional** | **`scrcpy` Mirror** | `scrcpy` installed (`useScrcpy: false` default) | Off by default. Never blocks call answering if `scrcpy` is missing or closed. |

When a phone connects, SpeakoFlow configures audio routing (using `CABLE Input` / `CABLE Output` when VB-Cable is installed, or the active Hands-Free device) and prompts you via voice + subtle HUD toast:
> *"Your phone is connected via [Bluetooth/Cable]. Should I enable auto-answer Call Mode?"*

---

## Step-by-Step Setup

### 1. Pair Android via Bluetooth (Audio Routing)

1. Open **Windows Settings → Bluetooth & devices → Add device → Bluetooth**.
2. Pair your Android phone.
3. Confirm **Call audio** is enabled in the phone's Bluetooth settings for your PC.

### 2. Install Optional VB-Cable (Cleaner Audio Separation)

For crystal-clear two-way AI voice without feedback:
1. Download and install **VB-CABLE Virtual Audio Device** on Windows.
2. Reboot once so `CABLE Input` and `CABLE Output` appear in Windows Sound settings.
3. `phone_link.py` automatically prefers VB-Cable routes when detected and restores your normal mic/speakers when the phone disconnects.

### 3. Enable ADB for Exact Call Detection (`mCallState`)

ADB lets `call_handler.py` read exact telephony transitions (`mCallState=1` Ringing → `2` Offhook/In Call → `0` Idle) and trigger auto-answer/reject via keyevents (`5` / `6`):

1. On Android: **Settings → About phone → tap Build number 7× → Developer options → enable USB debugging** (and **Wireless debugging** if preferred).
2. Connect via USB once and verify:
   ```powershell
   adb devices
   ```
3. *(Optional Wireless ADB over same Wi-Fi):*
   ```powershell
   adb tcpip 5555
   adb connect <PHONE_IP>:5555
   ```
*(If ADB isn't connected, `call_handler.py` includes a graceful HFP audio-activity fallback so calls don't crash.)*

### 4. Configure HUD Controls & Preferences

Open the **Floating HUD** to adjust:
- **Mode:** `Bluetooth` (default) / `Cable` / `Ask`
- **Auto-Answer:** `On` / `Off`
- **scrcpy:** `On` / `Off` (optional)
- **Reject Call / End Call:** Appears live while ringing or in call

All settings persist in `logs/voice_prefs.json`:
```json
{
  "autoConnectPhone": true,
  "preferredPhoneMode": "bluetooth",
  "autoAnswerDelaySec": 2,
  "useScrcpy": false
}
```

---

## What Happens During a Call

1. **Ringing (`mCallState=1`):** HUD displays the caller number and starts the `autoAnswerDelaySec` countdown (default `2s`). Click **Reject Call** or trigger `Ctrl+Shift+X` to cancel anytime.
2. **Answered (`mCallState=2`):**
   - `ai-brain` switches strictly to **`MODE_PROMPTS["call"]`** (1–2 short, polite spoken sentences; no markdown or emojis).
   - Plays your customizable greeting (default: *"Hello, this is Jignesh's AI assistant. How can I help you?"*).
   - Wake Word gating is paused during the call so the caller can speak naturally with full mid-sentence **barge-in**.
   - Local file and web tools (`tools_fs.py`, `tools_web.py`) are disabled automatically during Call Mode for privacy and speed.
3. **Ended (`mCallState=0`):**
   - Exits Call Mode and restores normal Wake Word + PC audio.
   - Generates a crisp **2–3 line call summary** (caller, duration, reason, and action item if mentioned) and saves it to local SQLite FTS5 memory + displays a toast notification.

---

## Echo-Prevention Tips

- Use **VB-Cable** or headphones on the PC so TTS output does not loop back into the microphone and trigger false barge-in.
- Keep Windows Bluetooth Hands-Free volume around `70–85%` to avoid clipping on caller audio.
- If using `scrcpy`, pass `--no-audio` when Bluetooth HFP is already carrying call audio to avoid double audio paths.
