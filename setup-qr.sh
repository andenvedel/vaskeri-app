#!/usr/bin/env bash
# Viser opsætningslinket til beta-appen som QR-kode. Scan den med telefonens kamera.
# Kodeordet hentes direkte fra serveren og vises kun her i din egen terminal.
#
#     ./setup-qr.sh [bruger@server]
set -euo pipefail
target="${1:-ubuntu@79.72.18.53}"
python="$(dirname "$0")/../vaskeri-scraper2/.venv/bin/python"
ssh "$target" "grep '^APP_PASSWORD=' vaskeri/push.env | cut -d= -f2-" | "$python" -c '
import sys, segno
password = sys.stdin.read().strip()
if len(password) < 16:
    sys.exit("Fandt ikke kodeordet på serveren.")
segno.make(f"https://vasketid.duckdns.org/#server={password}", error="m").terminal(compact=True)
print("Scan koden med telefonens kamera og åbn linket i Chrome.")'
