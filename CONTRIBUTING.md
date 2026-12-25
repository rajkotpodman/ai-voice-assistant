# Contributing to SpeakoFlow

Thank you for helping improve **SpeakoFlow** (`rajkotpodman/ai-voice-assistant`)! This project is focused on staying fast, lightweight (8GB RAM friendly), and safe on Windows 10/11.

## Ways to Contribute

- **Bug reports:** Open a GitHub Issue with your Windows version, Python/Node versions, and clear steps to reproduce.
- **Feature ideas:** Share proposals before adding heavy dependencies or background processes—lightweight stdlib/native solutions are strongly preferred.
- **Documentation & translations:** Improvements to setup guides, troubleshooting tips, and English/Hindi/Gujarati prompts are always appreciated.
- **Pull requests:** Keep changes focused, tested, and easy to review.

## Branch & Commit Conventions

- Fork the repo and create a descriptive branch from `main`:
  - `feat/<short-name>` for new features
  - `fix/<short-name>` for bug fixes
  - `docs/<short-name>` for documentation updates
  - `chore/<short-name>` for CI, build, or maintenance tasks
- Write concise, imperative commit messages (e.g., `fix: preserve allowedRoots when saving HUD prefs`).

## Local Verification Checklist

Before opening a pull request, run the same lightweight checks our CI workflow runs:

### 1. Python syntax & tests
```bash
python -m py_compile ai-brain/ai_brain/*.py android-bridge/*.py
```
If you have the Python dependencies installed:
```bash
cd ai-brain && pytest -v
cd ../android-bridge && PYTHONPATH=. pytest -v tests/test_android_bridge.py
```

### 2. Frontend production build
```bash
npm install
npm run build
```

### 3. Rust `pc_robot` crate (Windows / Rust toolchain)
```powershell
cd desktop-app\crates\pc-robot
cargo test
```

## Security & Scope Guidelines

- Never commit `.env` files, API keys, `logs/`, or personal `.onnx` models.
- Do not introduce permanent Node.js/MCP child processes or heavy GPU-only dependencies into default startup.
- Any filesystem, network, or desktop-control feature must respect safe path boundaries, the `Ctrl+Shift+X` kill switch, and verbal confirmation rules for destructive actions.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.
