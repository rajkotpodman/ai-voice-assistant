#!/data/data/com.termux/files/usr/bin/bash
set -euo pipefail

echo "=== Installing Termux + Root AI Call Bridge Dependencies ==="
pkg update -y
pkg install -y python termux-api
pip install --upgrade pip websockets

echo "Done. Start bridge with:"
echo "  python termux_root_call_hook.py --pc-ip 192.168.1.100"
