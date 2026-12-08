# Stonks FM

**Radio that plays the market.** Tune to a ticker and hear it: rallies soar, sell-offs pound, quiet
stretches drift. Live at **[stonksfm.com](https://stonksfm.com)**.

- **Live** stations for Bitcoin, Ethereum and Solana around the clock, and for QQQ, SPY, NVDA, TSLA, AAPL, META, AMD,
  PLTR and GME while the US market is open. The music runs about 20 seconds behind the tape.
- **Replays** of days worth hearing, such as the FTX collapse, at up to 60 times real speed.
- Every station has an address: `/` is the front door (live QQQ while the US market is open, live Bitcoin otherwise), `/live/eth` is a live station, and
  `/replay/btc/2022-11-08` is a replayed day.

All of the music is generated with [Stable Audio 3](https://github.com/Stability-AI/stable-audio-3).
Built at the Music Hackspace hackathon in London, December 2026.

## How it works

```
minute candles ─> mood engine ─> prompt ─> Stable Audio 3 ─> clips that continue one another
```

**Mood.** `server/mood.py` turns a window of candles into three numbers, each measured against the
instrument's own typical behaviour: *valence* (which way and how far it moved), *tension* (how violently)
and *energy* (how much traded). Those pick one of six moods: breakout, steady climb, drift, chop, slow
bleed, sell-off. Each station has a genre and a tempo, and each mood adds a description and shifts the
tempo, which together make the prompt.

**Replays** are one chain of 24-second clips. Each clip is generated as a continuation of the last few
seconds of the one before it, so the model writes the transitions itself, including the changes of mood.

**Live radio generates nothing while you listen.** For every station and mood there is one long piece of
music, rendered once and cut into 12-second segments that continue one another. The player reads trades
as they happen, works out the mood of each 12-second interval from the five minutes before it, and plays
that mood's next segment. The mood depends only on trades that have already happened, so every listener
works out the same answer and hears the same broadcast. Changes of mood go through pre-rendered bridges:
24-second clips that start on the old mood's music and are pinned to land on the new mood's.

**Serving.** The audio is plain files in a Cloudflare R2 bucket behind a cache, and the site is static,
so the cost of serving does not depend on how many people tune in. A small Worker serves the site and
stock market data; a container behind it renders replays nobody has asked for before.

## Running it locally

You need Python 3.11 or 3.12 and [uv](https://docs.astral.sh/uv/).

```bash
uv sync
git clone https://github.com/Stability-AI/stable-audio-3 vendor/stable-audio-3   # the local model, Apple Silicon only
.venv/bin/python -m uvicorn server.app:app --port 4173
```

Open `http://localhost:4173`. This is the studio server: it renders clips on demand and plays them to you.

- `SA3_DIT=medium` uses the larger local model.
- `SA3_ENGINE=api` uses the Stability API instead, with `STABILITY_API_KEY` set. Machines that cannot run
  the local model do this by default.
- Settings go in `.env`; see `.env.example`.

## Publishing a broadcast

The public site plays files written ahead of time by the transmitter, `server/broadcast.py`. Rendering
with the local model on an M-series Mac costs nothing.

```bash
SA3_DIT=medium .venv/bin/python -m server.broadcast sessions                 # the storied replays
SA3_DIT=medium .venv/bin/python -m server.broadcast library BTC ETH SOL      # live radio: ~10 min of music per mood
SA3_DIT=medium .venv/bin/python -m server.broadcast bridges BTC ETH SOL      # live radio: transitions between moods
```

Files are written to `dist/media`, and uploaded to R2 when the `R2_*` settings are present. To hear them
before uploading anything, run the studio server and open `http://localhost:4173/?media=/media`.

### Deploying to Cloudflare

You need a Cloudflare account on the Workers Paid plan (the on-demand renderer runs in a Cloudflare
Container) and a domain on Cloudflare.

1. **Bucket.** Create an R2 bucket and connect a custom domain to it, such as `media.example.com`.
   The bucket's `r2.dev` address is rate-limited and not cached, so it will not do for an audience.
2. **Access key.** Create an R2 API token with *Object Read & Write* on the bucket, and fill in `.env`.
3. **Let browsers read the bucket**, once: `.venv/bin/python -m server.broadcast cors`
4. **Cache rule.** For the media hostname, add a Cache Rule: *Eligible for cache*, edge TTL *use
   cache-control header*. Without it Cloudflare caches the `.mp3` files but not the `.json` ones.
5. **Render and upload** with the commands above.
6. **Deploy** with Workers Builds connected to the repository:
   - build command: `sh scripts/build-site.sh`
   - deploy command: `npx wrangler deploy --secrets-file .secrets.json`
   - build variable: `MEDIA_URL`, the bucket's public address
   - build secrets: `STABILITY_API_KEY`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
     `R2_BUCKET`, and `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY` for stock stations

   The build passes the secrets to the deploy, which attaches them to the Worker. Every push to the
   production branch redeploys.

`wrangler.jsonc` deploys the static site, the Worker (`worker/index.js`) and a container running
`server/station.py`. The container starts on the first request that needs it and stops ten minutes after
the last. It renders a replay the first time someone asks for that ticker and day, publishes it to the
bucket as it goes, and every later listener gets the same files. `MAX_CLIPS_PER_DAY` (default 3000) caps
what it may generate through the Stability API in a day.

## Market data

- **Crypto:** Binance public market data, read by the browser directly. No key.
- **Stocks:** [Alpaca](https://alpaca.markets) market data with a free key. Replays use historical minute
  bars. Live stations read the IEX feed through the Worker's `/api/market`, which keeps the key off the
  page and caches each answer for two seconds, so all listeners share one upstream request.
  Without a key, stock replays fall back to an unofficial source that only covers about 30 days, and
  stock stations have no live radio.

Showing market data to the public can need a licence that a free key does not include. Check each
provider's terms before running this for an audience.

## Layout

| Path | What |
|---|---|
| `web/` | The player: chart, mood engine for live radio, audio scheduling |
| `server/mood.py` | Candles → valence, tension, energy → mood → prompt; stations and storied sessions |
| `server/engine.py`, `server/api_engine.py` | Stable Audio 3, locally (MLX) or through the Stability API |
| `server/market.py` | Minute candles for a day |
| `server/app.py` | Studio server for development: plans, clips on demand |
| `server/broadcast.py` | Transmitter: renders sessions, the live library and bridges to files, uploads to R2 |
| `server/station.py` | The on-demand renderer that runs in the container |
| `worker/index.js`, `wrangler.jsonc`, `Dockerfile` | The Cloudflare Worker, its configuration and the container image |
| `scripts/build-site.sh` | Builds the static site into `dist/site` |
| `worker/previews.js`, `scripts/link-previews.js` | What a shared station or replay link says in its preview; checked by `scripts/test-link-previews.mjs` |
| `scripts/seam_test.py` | Renders a short chain to one file, for listening to the joins |

## Licence

The code is MIT licensed; see `LICENSE`.

`server/engine.py` runs Stability AI's [Stable Audio 3](https://github.com/Stability-AI/stable-audio-3)
code (MIT licence, Copyright (c) 2026 Stability AI), and its generation loop is adapted from that
repository's MLX reference scripts. The model weights come under the
[Stability AI Community License](https://stability.ai/license), which applies to anyone running the
model and to how the generated audio may be used.
