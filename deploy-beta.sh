#!/usr/bin/env bash
# Lægger appen på serveren som beta: https://vasketid.duckdns.org (GitHub Pages røres ikke).
#
#     ./deploy-beta.sh [bruger@server]
set -euo pipefail
target="${1:-ubuntu@79.72.18.53}"
cd "$(dirname "$0")"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cp index.html app.js style.css sw.js manifest.webmanifest icon-192.png icon-512.png icon-maskable-512.png badge-96.png "$tmp/"
# Et andet navn på hjemmeskærmen, så beta og den rigtige app kan kendes fra hinanden.
sed -i 's/"name": "Vasketider"/"name": "Vasketider beta"/; s/"short_name": "Vasketider"/"short_name": "Vask beta"/' "$tmp/manifest.webmanifest"
grep -q '"Vask beta"' "$tmp/manifest.webmanifest"
rsync -a --delete --chmod=D755,F644 "$tmp/" "$target:/var/www/vasketid/"
echo "Beta opdateret: https://vasketid.duckdns.org"
