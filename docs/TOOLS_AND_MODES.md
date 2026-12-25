# Tools, On-Demand Vision & Runtime Modes

SpeakoFlow keeps RAM usage low and Groq token costs minimal by **never spawning permanent Node.js/MCP child processes** and only sending the tools and prompt needed for the current turn.

---

## 1. Runtime Modes (`MODE_PROMPTS`)

Defined inside `ai-brain/ai_brain/server.py` as a lightweight Python dictionary. `select_mode_prompt()` picks **strictly one** string per Groq request (never concatenated):

| Mode | Activated When | Behavior |
| :--- | :--- | :--- |
| **`call`** *(Highest priority)* | An Android call is active (`call_mode == True`) | Answers on behalf of Jignesh in 1–2 short, natural, polite spoken sentences. No markdown, bullet points, asterisks, or emojis. |
| **`pc_control`** | Request targets Windows apps, desktop automation, shortcuts, editing software (Word, Excel, Paint, Blender, MP3/video editors, browsers), or a visual app is focused | Inspects **UIA text or Browser DOM first**. Calls `capture_screen` vision *only* when visual details are missing. Minimal, accurate actions. |
| **`chat`** *(Default fallback)* | Normal conversation and Q&A | Uses the existing concise `SYSTEM_INSTRUCTION` (English, Hindi, or Gujarati). |

---

## 2. Local Filesystem Tool (`ai-brain/ai_brain/tools_fs.py`)

Zero-background-load stdlib Python helpers (`pathlib`, `os.scandir`, `shutil`). Only attached to Groq tool declarations when:
- `enableFsTool` is `true` in `logs/voice_prefs.json` (default `true`)
- The request mentions local files/folders/extensions
- **Call Mode is inactive**

| Function | Description | Built-In Safety Limits |
| :--- | :--- | :--- |
| `fs_search(query, folder=None, max_results=10)` | Fast file search by name, substring, extension (`.pdf`), or glob (`*.md`). Supports shortcuts (`desktop`, `documents`, `downloads`). | Depth cap `6`, max `5,000` scanned entries, skips `node_modules` / `.git` / `__pycache__`, max `25` results. |
| `fs_read_text(path, max_chars=4000)` | Reads small text, code, log, or Markdown files safely. | Max file size `2 MB`, null-byte binary detection, output capped (`200–12,000` chars). |
| `fs_move(src, dst, overwrite=False)` | Moves or renames a regular file within allowed roots. | Returns `needs_confirmation` instead of overwriting unless explicitly confirmed verbally. |

### Allowed Folder Confinement
- Default roots: `Desktop`, `Documents`, `Downloads`.
- Optional extra roots: Add `"allowedRoots": ["D:\\Projects"]` in `logs/voice_prefs.json`.
- Blocked system directories: `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`, `/etc`, `/proc`, `/sys`, `/usr`, `/bin`, `/sbin`, `/dev`, `/boot`, `/root`.

---

## 3. Firecrawl Live Web Tool (`ai-brain/ai_brain/tools_web.py`)

Lightweight stdlib HTTP REST client (`urllib.request`)—no heavy Firecrawl SDK required. Only attached to Groq tool declarations when:
- `enableWebTool` is `true` in `logs/voice_prefs.json`
- `FIRECRAWL_API_KEY` is configured in `.env`
- The request asks for live web info, URLs, news, prices, weather, docs, etc.
- **Call Mode is inactive**

| Function | Description | Safeguards |
| :--- | :--- | :--- |
| `web_search(query, limit=3)` | Concise live web search returning `title`, `url`, and short `snippet`. | `limit` clamped to `1–5`; `15 s` timeout; `1 MB` response cap. |
| `web_scrape(url, max_chars=4000)` | Clean Markdown/text from a single public page. | Only `http://` and `https://`; blocks `localhost`, `*.local`, `*.internal`, loopback, private, and link-local (`169.254.169.254`) IPs. |

If `FIRECRAWL_API_KEY` is empty, calls gracefully return `"Firecrawl API key not configured"` without crashing or blocking normal chat.

---

## 4. On-Demand Live Screenshot Vision (`capture_screen`)

Normal text and voice chats **never** attach screenshots (`require_vision=False`), keeping replies fast and cheap.

When UIA text or Browser DOM cannot inspect a visual workspace (e.g., Paint canvas, MP3 waveform, video editor timeline, Blender 3D viewport, Word/Excel layout), the model calls `capture_screen`:
1. Fetches a resized JPEG frame (max **`960×540`**) from the Rust `pc_robot` bridge (`GET /screen`).
2. Attaches the image only on that single follow-up turn using Groq vision models (`meta-llama/llama-4-scout-17b-16e-instruct` → `meta-llama/llama-4-maverick-17b-128e-instruct` → `llama-3.2-11b-vision-preview`).
3. If the active Groq key/model doesn't support images, `server.py` automatically falls back cleanly to a text-only response using UIA context.

---

## 5. HUD & Settings Toggles

Both the **Floating HUD** (`Live HUD` tab) and **Assistant Settings** include live switches for:
- **File Search** (`enableFsTool`)
- **Web Search (Firecrawl)** (`enableWebTool`)

All changes sync over WebSocket (`set_tool_prefs`) and persist automatically in `logs/voice_prefs.json`.
