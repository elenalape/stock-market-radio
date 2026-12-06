"""The transmitter: renders the broadcast as plain files that any CDN can serve to any number of listeners.

    python -m server.broadcast sessions                 every storied session (at 30x)
    python -m server.broadcast session BTC 2020-03-12   one replay session   [--speed 30]
    python -m server.broadcast live BTC ETH SOL         live radio, until stopped
    python -m server.broadcast library BTC ETH SOL      the clip library live radio plays from   [--clips 20]
    python -m server.broadcast bridges BTC ETH SOL      transitions between moods for the library (render the library first)
    python -m server.broadcast site                     the static website -> dist/site
    python -m server.broadcast cors                     allow browsers to read the R2 bucket (once)

Files go to dist/media, and also to Cloudflare R2 when R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
R2_SECRET_ACCESS_KEY and R2_BUCKET are set (environment or .env).

    index.json                         stations, moods, which sessions and live stations exist
    replay/BTC_2020-03-12_30x/session.json + one .mp3 per clip
    live/BTC/now.json                  the rolling tape, mood readings and the last few clips
    live/BTC/<k>-<id>.mp3
    lib/v1/BTC/index.json              the library: for each mood, one long piece of music cut into short segments
    lib/v1/BTC/<mood>/<n>.mp3

Every listener fetches the same files, so everyone hears the same broadcast, and the audio never
passes through a server of ours: listener count changes the CDN's load, not ours.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import os
import sys
import time
from collections import deque
from pathlib import Path

import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
MEDIA = DIST / "media"

IMMUTABLE = "public, max-age=31536000, immutable"     # clips never change once written
SHORT = "public, max-age=60"                          # session descriptions, the index
LIVE = "public, max-age=2"                            # the live manifest
LIVE_DELAY = 15.0                                     # seconds from an interval closing to its music going on air
LIVE_KEEP = 8                                         # clips listed in the live manifest
LIVE_STORE = 24                                       # live clips kept in storage before the oldest is deleted
TYPES = {".mp3": "audio/mpeg", ".json": "application/json", ".npy": "application/octet-stream"}


def load_env():
    env = ROOT / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            name, sep, value = line.partition("=")
            if sep and name.strip() and not name.strip().startswith("#"):
                os.environ.setdefault(name.strip(), value.strip().strip("\"'"))


def to_mp3(wav: bytes) -> bytes:
    data, sr = sf.read(io.BytesIO(wav), dtype="float32", always_2d=True)
    out = io.BytesIO()
    sf.write(out, data, sr, format="MP3", subtype="MPEG_LAYER_III", compression_level=0.4, bitrate_mode="CONSTANT")   # 192 kbps
    return out.getvalue()


class Store:
    """Writes to dist/media and mirrors to R2 when it is configured."""

    def __init__(self):
        self.s3 = self.bucket = None
        need = ("R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET")
        if all(os.environ.get(n) for n in need):
            import boto3
            self.bucket = os.environ["R2_BUCKET"]
            self.s3 = boto3.client("s3", endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
                                   aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
                                   aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto")
        print(f"[store] dist/media{' + R2 bucket ' + self.bucket if self.s3 else ' only (R2 is not configured)'}", flush=True)

    local = True          # keep a copy in dist/media (a hosted transmitter with R2 turns this off: its disk is small)

    def put(self, key: str, body: bytes, cache: str):
        f = MEDIA / key
        if self.local or not self.s3:
            f.parent.mkdir(parents=True, exist_ok=True)
            tmp = f.with_name(f.name + ".tmp")
            tmp.write_bytes(body)
            tmp.replace(f)
        if self.s3:
            self.s3.put_object(Bucket=self.bucket, Key=key, Body=body, ContentType=TYPES[f.suffix], CacheControl=cache)

    def get(self, key: str) -> bytes | None:
        f = MEDIA / key
        if f.exists():
            return f.read_bytes()
        if self.s3:
            try:
                return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
            except self.s3.exceptions.NoSuchKey:
                return None
        return None

    def get_json(self, key: str):
        body = self.get(key)
        return json.loads(body) if body else None

    def delete(self, keys: list[str]):
        for k in keys:
            (MEDIA / k).unlink(missing_ok=True)
        if self.s3 and keys:
            for i in range(0, len(keys), 1000):
                self.s3.delete_objects(Bucket=self.bucket, Delete={"Objects": [{"Key": k} for k in keys[i:i + 1000]]})

    def list(self, prefix: str, published: bool = False) -> list[str]:
        """Everything under a prefix, here and on R2. `published` = only what listeners can reach."""
        keys = {str(f.relative_to(MEDIA)) for f in (MEDIA / prefix).rglob("*") if f.is_file()} if (MEDIA / prefix).exists() else set()
        if self.s3 and published:
            keys = set()
        if self.s3:
            for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix):
                keys |= {o["Key"] for o in page.get("Contents", [])}
        return sorted(keys)

    def cors(self):
        if not self.s3:
            sys.exit("R2 is not configured: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET in .env")
        self.s3.put_bucket_cors(Bucket=self.bucket, CORSConfiguration={"CORSRules": [
            {"AllowedOrigins": ["*"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 86400}]})
        print(f"[store] {self.bucket}: any website may now read (GET) the broadcast files")


def clip_meta(resp) -> dict:
    meta = json.loads(resp.headers["x-clip"])
    meta.pop("cached", None)
    return meta


def write_index(store: Store, app, live: list[str] | None = None):
    """index.json lists what the archive holds. Kept sessions and live stations survive between runs."""
    from .mood import MOODS, SESSIONS, STATIONS
    old = store.get_json("index.json") or {}
    have = {p.split("/")[1] for p in store.list("replay/", published=True) if p.endswith("/session.json")}
    sessions = []
    for s in SESSIONS:
        speeds = sorted(sp for sp in app.SPEEDS if f"{s['t']}_{s['date']}_{sp}x" in have)
        if speeds:
            sessions.append({**s, "speeds": speeds})
    index = {"stations": STATIONS, "moods": MOODS, "speeds": app.SPEEDS, "model": app.engine.dit_name, "label": "Stable Audio 3",
             "liveDelay": LIVE_DELAY, "clipSeconds": app.CLIP_SECONDS, "pre": app.PRE_SECONDS, "post": app.POST_SECONDS,
             "window": app.WINDOW, "sessions": sessions, "live": old.get("live", []) if live is None else live}
    store.put("index.json", json.dumps(index).encode(), SHORT)
    return index


# ------------------------------------------------------------------ replay
async def render_session(store: Store, app, symbol: str, date: str, speed: int):
    plan = await app.plan_for(symbol, date, speed)
    if not plan["complete"]:
        sys.exit(f"{symbol} {date} is still trading: only finished days go in the archive")
    folder, n, prev, clips, t0 = f"replay/{symbol}_{date}_{speed}x", len(plan["clips"]), "", [], time.time()
    for i in range(n):
        resp = await app.clip(symbol, date, i, speed, prev)
        meta = clip_meta(resp)
        prev = meta["id"]
        name = f"{app.engine.dit_name}-{meta['id']}.mp3"               # a clip's name pins its content: files are cached for good
        store.put(f"{folder}/{name}", to_mp3(resp.body), IMMUTABLE)
        clips.append({**meta, "file": name})
        print(f"\r[replay] {symbol} {date} {speed}x  clip {i + 1}/{n}  {meta['mood']:<9}", end="", flush=True)
    store.put(f"{folder}/session.json", json.dumps({**plan, "audio": clips}).encode(), SHORT)
    print(f"\r[replay] {symbol} {date} {speed}x  {n} clips in {time.time() - t0:.0f}s" + " " * 20, flush=True)


# ------------------------------------------------------------------ live
def live_state() -> dict:
    return {"prev": "", "recent": deque(maxlen=LIVE_KEEP), "stored": deque()}


async def live_step(store: Store, app, s: str, k: int, state: dict, delay: float = LIVE_DELAY, patience: float | None = None) -> bool:
    """Writes the music for wall-clock interval k of station s and publishes it. True if a new clip was generated."""
    from fastapi import HTTPException
    from . import market
    from .mood import Series
    L = app.LIVE_SECONDS
    from .api_engine import PRIORITY
    token = PRIORITY.set(0)                                              # live goes to the front of the generation queue
    try:
        resp = await asyncio.wait_for(app.live_clip(s, k, state["prev"]), patience)
    except (HTTPException, asyncio.TimeoutError) as e:
        PRIORITY.reset(token)
        print(f"[live] {s} interval {k}: {getattr(e, 'detail', 'took too long to write; skipped')}", flush=True)
        state["prev"] = ""
        return False
    PRIORITY.reset(token)
    meta = json.loads(resp.headers["x-clip"])
    fresh = not meta.pop("cached", False)
    state["prev"] = meta["id"]
    key = f"live/{s}/{meta['id']}.mp3"
    await asyncio.to_thread(store.put, key, await asyncio.to_thread(to_mp3, resp.body), IMMUTABLE)
    state["recent"].append({**meta, "k": k, "file": f"{meta['id']}.mp3"})
    state["stored"].append(key)
    while len(state["stored"]) > LIVE_STORE:
        await asyncio.to_thread(store.delete, [state["stored"].popleft()])
    candles = await market.crypto_live(app.station(s)["pair"], app.LIVE_MINUTES)
    now = {"symbol": s, "now": int(time.time() * 1000), "clipSeconds": L, "liveDelay": delay, "clips": list(state["recent"]),
           "candles": candles, "stats": app.stats_of(Series(candles, app.WINDOW))}
    await asyncio.to_thread(store.put, f"live/{s}/now.json", json.dumps(now).encode(), LIVE)
    late = time.time() - (k + 1) * L
    print(f"[live] {s} {k} {meta['mode']:<8} {meta['mood']:<9} published {late:.1f}s after the interval closed", flush=True)
    return fresh


async def run_live(store: Store, app, symbols: list[str]):
    L = app.LIVE_SECONDS
    for s in symbols:
        if app.station(s)["kind"] != "crypto":
            sys.exit(f"{s}: live radio is only for the 24/7 crypto stations")
        store.delete(store.list(f"live/{s}/"))                           # last broadcast's leftovers
    write_index(store, app, live=symbols)
    states = {s: live_state() for s in symbols}
    print(f"[live] on air: {', '.join(symbols)} (ctrl-c to stop)", flush=True)
    k = int(time.time() // L) - 1
    try:
        while True:
            wait = (k + 1) * L + 0.6 - time.time()
            if wait > 0:
                await asyncio.sleep(wait)
            await asyncio.gather(*(live_step(store, app, s, k, states[s]) for s in symbols))
            k += 1
            if time.time() > (k + 2) * L:                               # fell behind (sleep, network): rejoin the present
                k = int(time.time() // L) - 1
    finally:
        write_index(store, app, live=[])
        print("\n[live] off air", flush=True)


# ------------------------------------------------------------------ library
LIB = "lib/v1"                                        # bump the version when segments change: the files are cached forever


async def render_library(store: Store, app, symbol: str, clips: int, only: list[str] | None = None):
    """For each mood, one continuous piece (a chain of clips, each continuing the last) cut into half-clip segments.

    Segment n+1 picks up exactly where segment n stops, so live radio can stay in a mood seamlessly and
    change mood at any segment boundary. Each file is [pre-roll | segment | post-roll], like a clip."""
    import numpy as np
    from .engine import MAIN, POST, PRE, SAMPLE_RATE, SPL, from_wav, to_wav
    from .mood import MOODS, lib_dir
    st = app.station(symbol)
    seg, pre_n, post_n = (MAIN // 2) * SPL, PRE * SPL, POST * SPL
    index = {"symbol": symbol, "seconds": seg / SAMPLE_RATE, "pre": pre_n / SAMPLE_RATE, "post": post_n / SAMPLE_RATE, "moods": {}}
    if only:                                                      # re-rendering some moods: keep the rest of the index (and its bridges) as it is
        index = store.get_json(f"{LIB}/{symbol}/index.json") or index
    for mood in only or MOODS:
        name = lib_dir(st, mood)
        folder = app.AUDIO / f"lib_{symbol}_{name}_{app.engine.dit_name}"
        prev, piece, t0 = "", None, time.time()
        for i in range(clips):
            resp = await app.produce(folder, i, mood, prev, st, {})
            meta = clip_meta(resp)
            prev = meta["id"]
            a = from_wav(resp.body)
            p, m = round(meta["pre"] * SAMPLE_RATE), round(meta["main"] * SAMPLE_RATE)
            if piece is None:
                piece = a[:, :m]
            else:
                if p:                                             # the clip re-renders the end of the last one: blend across it
                    up = np.linspace(0, 1, p, dtype=np.float32)
                    piece[:, -p:] = piece[:, -p:] * (1 - up) + a[:, :p] * up
                piece = np.concatenate([piece, a[:, p:p + m]], axis=1)
            if i == clips - 1:
                piece = np.concatenate([piece, a[:, p + m:p + m + post_n]], axis=1)
        count = (piece.shape[1] - post_n) // seg
        padded = np.concatenate([np.zeros((2, pre_n), np.float32), piece], axis=1)
        for j in range(count):
            mp3 = await asyncio.to_thread(to_mp3, to_wav(padded[:, j * seg:j * seg + pre_n + seg + post_n]))
            await asyncio.to_thread(store.put, f"{LIB}/{symbol}/{name}/{j:03d}.mp3", mp3, IMMUTABLE)
        index["moods"][mood] = {"count": count, "bpm": meta["bpm"], "fixed": meta["fixed"], "driven": meta["driven"], **({"dir": name} if name != mood else {})}
        print(f"[library] {symbol} {mood}: {count} segments, {count * seg / SAMPLE_RATE / 60:.1f} min  ({time.time() - t0:.0f}s)", flush=True)
    store.put(f"{LIB}/{symbol}/index.json", json.dumps(index).encode(), SHORT)


async def render_bridges(store: Store, app, symbol: str, only: list[str] | None = None):
    """One bridge for every pair of moods at every clip boundary of the library.

    A bridge starts from the end of mood A's music at that point, is written to mood B's prompt, and ends on
    mood B's own music one clip later, so live radio can change mood without a cut: the model composes the way across."""
    import hashlib
    import numpy as np
    from .engine import CTX, MAIN, POST, PRE, SAMPLE_RATE, SPL
    from .mood import MOODS, lib_dir, prompt_for
    st, eng, edge = app.station(symbol), app.engine, CTX["bridge"]
    index = store.get_json(f"{LIB}/{symbol}/index.json")
    if not index:
        sys.exit(f"Render the library for {symbol} first")

    def tails(mood):
        folder = app.AUDIO / f"lib_{symbol}_{lib_dir(st, mood)}_{eng.dit_name}"
        clips = index["moods"][mood]["count"] // 2
        out = []
        for i in range(clips):
            hit = sorted(folder.glob(f"{i}-*.npy"))
            if len(hit) != 1:
                sys.exit(f"{folder.name}: expected one saved ending for clip {i}, found {len(hit)}. Render the library again.")
            out.append(np.load(hit[0])[:, -edge:])
        return out
    ends = {m: tails(m) for m in MOODS}
    done, t0 = 0, time.time()
    for a in MOODS:
        for b in MOODS:
            if a == b or (only and a not in only and b not in only):
                continue
            n = min(len(ends[a]), len(ends[b]))
            prompt = " ".join(prompt_for(st, b)[:2])
            for c in range(n):                                    # the boundary before clip c, i.e. before segment 2c
                key = f"{LIB}/{symbol}/bridge/{lib_dir(st, a)}-{lib_dir(st, b)}/{2 * c:03d}.mp3"
                f = MEDIA / key
                if not f.exists():
                    seed = int(hashlib.sha1(key.encode()).hexdigest()[:8], 16) % (2 ** 31)
                    wav, _, _ = await asyncio.wrap_future(eng.submit(prompt, seed, ends[a][c - 1], land=ends[b][c]))
                    mp3 = await asyncio.to_thread(to_mp3, wav)
                    await asyncio.to_thread(store.put, key, mp3, IMMUTABLE)
                done += 1
            print(f"[bridges] {symbol} {a} -> {b}: {n}  ({done} so far, {time.time() - t0:.0f}s)", flush=True)
    index = store.get_json(f"{LIB}/{symbol}/index.json") or index
    index["bridges"] = {"seconds": MAIN * SPL / SAMPLE_RATE, "pre": PRE * SPL / SAMPLE_RATE, "post": POST * SPL / SAMPLE_RATE}
    store.put(f"{LIB}/{symbol}/index.json", json.dumps(index).encode(), SHORT)


# ------------------------------------------------------------------ site
def build_site():
    import subprocess
    media = os.environ.get("MEDIA_URL") or os.environ.get("R2_BUCKET_URL") or ""
    sys.exit(subprocess.run(["sh", str(ROOT / "scripts" / "build-site.sh")], env={**os.environ, "MEDIA_URL": media}).returncode)


def main():
    ap = argparse.ArgumentParser(description="Stonks FM transmitter")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sessions").add_argument("--speed", type=int, default=30)
    p = sub.add_parser("session")
    p.add_argument("symbol"), p.add_argument("date"), p.add_argument("--speed", type=int, default=30)
    sub.add_parser("live").add_argument("symbols", nargs="+")
    p = sub.add_parser("library")
    p.add_argument("symbols", nargs="+"), p.add_argument("--clips", type=int, default=20), p.add_argument("--moods", nargs="+")
    p = sub.add_parser("bridges")
    p.add_argument("symbols", nargs="+"), p.add_argument("--moods", nargs="+")
    sub.add_parser("site")
    sub.add_parser("cors")
    a = ap.parse_args()
    load_env()
    if a.cmd == "site":
        return build_site()
    store = Store()
    if a.cmd == "cors":
        return store.cors()
    from . import app                                                     # loads the audio engine

    async def run():
        if a.cmd == "sessions":
            from .mood import SESSIONS
            for s in SESSIONS:
                await render_session(store, app, s["t"], s["date"], a.speed)
                write_index(store, app)                                   # each session goes on the dial as soon as it is done
        elif a.cmd == "session":
            await render_session(store, app, a.symbol.upper(), a.date, a.speed)
            write_index(store, app)
        elif a.cmd == "library":
            for s in a.symbols:
                await render_library(store, app, s.upper(), a.clips, a.moods)
        elif a.cmd == "bridges":
            for s in a.symbols:
                await render_bridges(store, app, s.upper(), a.moods)
        else:
            await run_live(store, app, [s.upper() for s in a.symbols])

    import signal

    def stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)             # a plain `kill` takes the station off air cleanly, like ctrl-c
    signal.signal(signal.SIGINT, stop)
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
