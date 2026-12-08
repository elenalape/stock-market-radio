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
cp web/favicon.svg web/favicon.ico web/apple-touch-icon.png web/og.png dist/site/      # icons and the front door's link-preview image live at the site root
cp -R web/og dist/site/og                # the stations' and replays' link-preview images (scripts/share-images.py)
printf 'window.RADIO_MEDIA = "%s";\n' "$MEDIA_URL" > dist/site/web/config.js
node scripts/link-previews.js          # station names and storied sessions for the Worker's link previews, from server/mood.py
echo "[site] dist/site is ready. It reads the broadcast from $MEDIA_URL"

# Cloudflare's dashboard only offers build-time secrets for this kind of Worker, so hand the transmitter's
# settings from the build environment to the deploy step: `npx wrangler deploy --secrets-file .secrets.json`.
# The file exists only inside the build and is never committed.
node -e '
const names = ["STABILITY_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "MAX_CLIPS_PER_DAY", "LIVE_DELAY", "ALPACA_KEY_ID", "ALPACA_SECRET_KEY"];
const out = {};
for (const n of names) if (process.env[n]) out[n] = process.env[n];
require("fs").writeFileSync(".secrets.json", JSON.stringify(out));
console.log("[site] transmitter settings passed to the deploy: " + (Object.keys(out).join(", ") || "none"));
'
