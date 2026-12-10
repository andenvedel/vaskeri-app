#!/usr/bin/env bash
# Lægger appen på serveren: https://vasketid.duckdns.org
#
#     ./deploy.sh [bruger@server]
set -euo pipefail
target="${1:-ubuntu@79.72.18.53}"
cd "$(dirname "$0")"
rsync -a --delete --chmod=D755,F644 index.html app.js style.css sw.js manifest.webmanifest \
  icon-192.png icon-512.png icon-maskable-512.png badge-96.png "$target:/var/www/vasketid/"
echo "Appen er opdateret: https://vasketid.duckdns.org"
