#!/bin/sh
# Builds the static website into dist/site. Needs nothing but a shell, so it runs on Cloudflare Pages.
#   MEDIA_URL = public address of the R2 bucket that holds the broadcast, e.g. https://media.example.com
set -e
cd "$(dirname "$0")/.."
MEDIA_URL="${MEDIA_URL%/}"
case "$MEDIA_URL" in
  https://*[\"\'\\\ ]*) echo "MEDIA_URL has characters that don't belong in an address" >&2; exit 1 ;;
  https://*) ;;
  *) echo "Set MEDIA_URL to the public https address of the R2 bucket" >&2; exit 1 ;;
esac
rm -rf dist/site
mkdir -p dist/site/web
cp web/index.html dist/site/index.html
cp web/app.js dist/site/web/app.js
printf 'window.RADIO_MEDIA = "%s";\n' "$MEDIA_URL" > dist/site/web/config.js
echo "[site] dist/site is ready. It reads the broadcast from $MEDIA_URL"
