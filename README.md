# Stonks FM

Live at [stonksfm.com](https://stonksfm.com). (The repository and the Cloudflare Worker keep the working name, `stock-market-radio`.)

Pick a market and a day, and hear it. The music follows the tape minute by minute: rallies sound
triumphant, sell-offs sound tense, quiet stretches drift. Audio is written by Stable Audio 3.

- **Replay** a storied session (Black Thursday, the FTX collapse, Nvidia's November).
- **Live** radio for BTC, ETH and SOL, which never close.

Every station has an address: `/` is live Bitcoin, `/live/eth` is a live station, and
`/replay/btc/2022-11-08` is a replayed day (add `?speed=10` for a speed other than 30x).

## How it is put together

```
candles ──> mood engine ──> prompts ──> Stable Audio 3 ──> 24 s clips, each continuing the last
            (server/mood.py)             (server/engine.py, local MLX · server/api_engine.py, Stability API)
```

There are two ways to run it.

**1. Studio (development).** One local server renders clips on demand and plays them to you.

```bash
uv sync
git clone https://github.com/Stability-AI/stable-audio-3 vendor/stable-audio-3   # local model, Apple Silicon only
.venv/bin/python -m uvicorn server.app:app --port 4173
```

`SA3_DIT=medium` picks the larger local model. `SA3_ENGINE=api` uses the Stability API instead
(needs `STABILITY_API_KEY`; this is also the default on machines that cannot run the local model).

**2. Broadcast (public).** A transmitter renders the music once and writes plain files. The website
is static and every listener fetches the same files from a CDN, so everyone hears the same audio
and the cost of serving it does not depend on how many people tune in.

```
transmitter (your Mac, or any machine with an API key)
   └─> Cloudflare R2 bucket  ──(custom domain, cached)──>  listeners
static site on Cloudflare Workers ─────────────────────────────┘
```

## Deploying the broadcast

You need a Cloudflare account and a domain that is on Cloudflare (the cache only works on a custom
domain; the bucket's `r2.dev` address is rate-limited and uncached).

1. **Bucket.** Cloudflare dashboard → R2 → create a bucket (for example `market-radio`).
   In the bucket's Settings → Public access → Custom domains, connect a subdomain such as `media.yourdomain.com`.
2. **Access key.** R2 → Manage API tokens → create a token with *Object Read & Write* on that bucket.
3. **Fill in `.env`** (see `.env.example`): the account id, the key pair, the bucket name, and
   `MEDIA_URL=https://media.yourdomain.com`.
4. **Let browsers read the bucket** (once):
   ```bash
   .venv/bin/python -m server.broadcast cors
   ```
5. **Cache everything on the media domain.** Dashboard → your domain → Caching → Cache Rules → new rule:
   *hostname equals `media.yourdomain.com`* → *Eligible for cache*, edge TTL *use cache-control header*.
   Without this rule Cloudflare caches the `.mp3` files but not the `.json` ones, and every listener's
   poll of the live manifest would be a billed read of the bucket.
6. **Render the storied sessions** (about half an hour on an M-series Mac with the local model, no API credits):
   ```bash
   SA3_DIT=medium .venv/bin/python -m server.broadcast sessions
   ```
   Renders are cached in `cache/audio`, so running it again only uploads.
7. **Deploy the site and the hosted transmitter** with Cloudflare Workers Builds, connected to this
   repository (Workers & Pages → Create → Import a repository). In the project's Settings → Build:
   build command `sh scripts/build-site.sh`, deploy command
   `npx wrangler deploy --secrets-file .secrets.json`, and under
   *Build variables and secrets* add `MEDIA_URL` (the bucket's public address).
   In the same *Build variables and secrets* list add, as secrets: `STABILITY_API_KEY`, `R2_ACCOUNT_ID`,
   `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. The build hands them to the deploy, which
   attaches them to the Worker. Every push to the production branch redeploys.
   This needs the Workers Paid plan, because the transmitter runs in a Cloudflare Container.

### The hosted transmitter

`wrangler.jsonc` deploys three things: the static site, a small Worker (`worker/index.js`), and a container
running `server/station.py` with the Stability API as its audio engine. The Worker sends `/api/*` to the
container, which starts on the first request and stops ten minutes after the last one.

- **Any ticker, any finished day.** A session that is not in the bucket yet is written the first time someone
  plays it, front to back, and published as it goes. Later listeners get the same files.
- **Live radio generates nothing.** It plays from a library rendered once (see below). A station without a
  library falls back to generating while someone listens.
- **A daily budget.** `MAX_CLIPS_PER_DAY` (default 3000, at 8 API credits a clip) caps new generation.

The same service runs locally as a stand-in for the deployed site:

```bash
SA3_ENGINE=api .venv/bin/python -m uvicorn server.station:app --port 8080
```

A Mac can still transmit with the local model (no credits), which is also the smoother option for live radio,
because the API's response time varies:

```bash
SA3_DIT=medium .venv/bin/python -m server.broadcast sessions      # the storied sessions
SA3_DIT=medium .venv/bin/python -m server.broadcast live BTC ETH SOL
```

### Live radio: the clip library

Live radio is live against the market, not live-generated. For every station and mood the library holds one
long piece of music cut into 12-second segments, where each segment picks up exactly where the last stopped:

```bash
SA3_DIT=medium .venv/bin/python -m server.broadcast library BTC ETH SOL     # ~10 min of music per mood
```

The player reads one-second candles straight from the exchange, works out the mood of each 12-second interval
from the five minutes before it, and plays that mood's next segment about 5 seconds after the interval closes.
The mood depends only on trades that have already happened, so every listener computes the same answer and
hears the same broadcast, with no server and no generation cost. While a mood holds the music runs on
seamlessly.

Mood changes are bridged rather than cut:

```bash
SA3_DIT=medium .venv/bin/python -m server.broadcast bridges BTC ETH SOL     # after the library; ~30 min a station
```

For every pair of moods and every other segment boundary this renders a 24-second bridge: it starts from the
end of the old mood's music at that point, is written to the new mood's prompt, and is pinned to end on the
new mood's own music, so both joins are seamless and the model composes the way across. A change that falls
between two bridge points cuts over at once for a breakout or a sell-off and waits one interval otherwise.

To hear the broadcast files before uploading anything, run the studio server and open
`http://localhost:4173/?media=/media`.

### What it costs

R2 does not charge for bandwidth. Storage is free up to 10 GB (the seven sessions are about 400 MB),
and the transmitter makes about 7,000 writes a day per live station against a free allowance of a
million a month. With the cache rule in place, listeners are served from Cloudflare's cache and do
not count as bucket reads. Check Cloudflare's current pricing before relying on these numbers.

## Data

- Crypto candles: Binance public market data (no key).
- Stock candles: Alpaca market data, with a free key in `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY` (`.env` locally,
  build secrets on Cloudflare). Replays use the consolidated tape. Live stock radio runs during market hours
  from the IEX feed, through the Worker's `/api/market`, which keeps the key off the page and caches each
  answer for two seconds so listeners share one upstream request. Without a key, replays fall back to
  Yahoo Finance's unofficial chart endpoint (about the last 30 days only).
- Check the data providers' terms before running this for a real audience: showing market data publicly
  can need a licence that a free key does not include.

## Layout

| Path | What |
|---|---|
| `server/app.py` | Studio server: session plans, on-demand clips, live endpoints |
| `server/broadcast.py` | Transmitter (command line): renders sessions and live radio to files, uploads to R2 |
| `server/station.py` | Transmitter (service): renders on request, for the hosted site |
| `worker/index.js`, `Dockerfile`, `wrangler.jsonc` | Cloudflare Worker and container that host the site and the service |
| `server/mood.py` | Candles → valence / tension / energy → mood → prompt; stations and storied sessions |
| `server/engine.py`, `server/api_engine.py` | Stable Audio 3, locally (MLX) or through the Stability API |
| `server/market.py` | Minute candles |
| `web/` | The player |
| `scripts/build-site.sh` | Builds the static site for Cloudflare Pages |

## Licence

The code is MIT licensed. Stable Audio 3 and its weights are Stability AI's and come under their own
licence, which applies to anyone running the model and to how the generated audio may be used.
