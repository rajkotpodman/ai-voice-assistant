# Security Policy

SpeakoFlow interacts with your microphone, desktop UI, local files, and optionally live web APIs and Android calls. Security and local privacy are core design requirements.

## Built-In Safeguards

1. **Global Hardware Kill Switch (`Ctrl+Shift+X`)**
   - Immediately halts all `L0`–`L4` desktop automation (mouse, keyboard, and CLI actions) and prevents queued actions or auto-answer timers from executing until explicitly resumed.
2. **User Takeover Guard (`USER_CONTROL`)**
   - Moving the mouse or pressing a key during AI control pauses automation and hands control straight back to you.
3. **Verbal Confirmation & Destructive Command Blocklist**
   - Destructive CLI commands (`format`, `rmdir`, `del`, `shutdown`, `diskpart`, `bcdedit`, etc.), message sending, and `fs_move` file overwrites require explicit verbal confirmation before executing.
4. **Local Filesystem Confinement (`tools_fs.py`)**
   - All file searches, reads, and moves are strictly resolved and confined to `Desktop`, `Documents`, `Downloads`, and any user-configured `allowedRoots` in `logs/voice_prefs.json`.
   - System paths (`C:\Windows`, `C:\Program Files`, `C:\ProgramData`, `/etc`, `/proc`, `/sys`, etc.), binary files (null-byte sniff), and files exceeding 2 MB are blocked.
5. **Server-Side-Only API Keys & Credentials**
   - `GROQ_API_KEY`, `FIRECRAWL_API_KEY`, and optional `GEMINI_API_KEY` are read exclusively from environment variables (`.env`) or Windows Credential Manager inside the desktop app.
   - API keys are never hardcoded, never bundled into frontend JavaScript, never logged, and never returned over HTTP status endpoints (only boolean flags like `firecrawlConfigured`).
6. **Outbound Web Fetch Protection (`tools_web.py`)**
   - `web_scrape` allows only `http://` and `https://` schemes, enforces a 1 MB response cap and 15-second timeout, and blocks `localhost`, `*.local`, `*.internal`, loopback, private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), and link-local/metadata (`169.254.169.254`) addresses.
   - Both `tools_fs.py` and `tools_web.py` are automatically blocked during active phone calls (`call_mode`).
7. **Local-Only Preference & Log Storage**
   - `logs/voice_prefs.json`, `logs/actions.jsonl`, `logs/skills.json`, and SQLite memory stay on your machine and are excluded from Git via `.gitignore`.

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `1.0.x` (latest `main`) | ✅ |
| `< 1.0.0` | ❌ |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report responsibly via **GitHub Security Advisories**:
1. Go to `https://github.com/rajkotpodman/ai-voice-assistant/security/advisories/new`.
2. Include a clear description, affected file(s), impact, and minimal reproduction steps.
3. We aim to acknowledge reports within **72 hours** and ship a fix as quickly as possible.
