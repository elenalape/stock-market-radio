"""Stonks FM studio server.

    .venv/bin/python -m uvicorn server.app:app --port 4173

Replay:  /api/session describes a day (candles, per-clip moods); /api/clip renders clip i.
Live:    /api/live returns the rolling tape; /api/live/clip renders wall-clock interval k.

Clips are chained: the client passes the id of the clip it played before (`prev`), and the
server continues from that clip's latents. Rendered clips are cached on disk, so a replayed
day is generated once and every later listener gets the same broadcast.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from . import market
from .engine import CLIP_SECONDS, POST_SECONDS, PRE_SECONDS, make_engine
from .mood import MOODS, SESSIONS, STATIONS, Series, custom_station, prompt_for, smooth

ROOT = Path(__file__).resolve().parent.parent
AUDIO = ROOT / "cache" / "audio"
SPEEDS = (1, 10, 30, 60)
WINDOW = 10                      # minutes of tape behind every mood reading
LIVE_MINUTES = 360

engine = make_engine()
LIVE_SECONDS = engine.live_clip_seconds          # live clips may be longer than replay clips (hosted transmitter)
_plans: dict[tuple, dict] = {}
_locks: dict[str, asyncio.Lock] = {}


@asynccontextmanager
async def lifespan(_: FastAPI):
    engine.warm()
    yield


app = FastAPI(title="Stonks FM", lifespan=lifespan)


def station(symbol: str) -> dict:
    symbol = symbol.upper()
    if not re.fullmatch(r"[A-Z.\-]{1,8}", symbol):
        raise HTTPException(400, "Bad symbol")
    return STATIONS.get(symbol) or custom_station(symbol)


def stats_of(ser: Series) -> dict:
    rows = [ser.window(i - WINDOW + 1, i) for i in range(ser.n)]
    return {k: [round(r[k], 4) for r in rows] for k in ("ret", "z", "rv", "valence", "tension", "energy")}


# ------------------------------------------------------------------ replay
async def plan_for(symbol: str, date: str, speed: int) -> dict:
    key = (symbol, date, speed)
    if key in _plans:
        return _plans[key]
    st = station(symbol)
    try:
        datetime.strptime(date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "Bad date")
    try:
        candles = await (market.crypto_day(st["pair"], date) if st["kind"] == "crypto" else market.stock_day(symbol, date))
    except market.MarketError as e:
        raise HTTPException(404, str(e))
    ser = Series(candles, WINDOW)
    per_clip = CLIP_SECONDS * speed / 60            # market minutes covered by one clip
    n = math.ceil(ser.n / per_clip)
    moods = []
    for i in range(n):
        s, e = i * per_clip, min((i + 1) * per_clip, ser.n)
        b = max(math.ceil(e) - 1, 0)
        moods.append(ser.window(min(math.floor(s), b - WINDOW + 1), b)["mood"])   # replay knows the clip's whole window
    moods = smooth(moods)
    plan = {"symbol": symbol, "date": date, "speed": speed, "kind": st["kind"], "candles": candles,
            "stats": stats_of(ser), "clips": moods, "clipMinutes": per_clip, "clipSeconds": CLIP_SECONDS,
            "complete": True}
    if len(_plans) > 24:
        _plans.pop(next(iter(_plans)))
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if date < today:                                  # today's tape is still growing: don't pin it
        _plans[key] = plan
    else:
        plan["complete"] = False
    return plan


@app.get("/api/stations")
async def stations():
    return {"stations": STATIONS, "moods": MOODS, "speeds": SPEEDS, "model": engine.dit_name, "label": engine.label, "liveDelay": engine.live_delay,
            "clipSeconds": CLIP_SECONDS, "liveClipSeconds": LIVE_SECONDS, "pre": PRE_SECONDS, "post": POST_SECONDS, "window": WINDOW, "sessions": SESSIONS}


@app.get("/api/session")
async def session(symbol: str, date: str, speed: int = 30):
    if speed not in SPEEDS:
        raise HTTPException(400, "Unsupported speed")
    return await plan_for(symbol.upper(), date, speed)


@app.get("/api/clip")
async def clip(symbol: str, date: str, i: int, speed: int = 30, prev: str = ""):
    if speed not in SPEEDS:
        raise HTTPException(400, "Unsupported speed")
    symbol = symbol.upper()
    plan = await plan_for(symbol, date, speed)
    if not 0 <= i < len(plan["clips"]):
        raise HTTPException(404, "No such clip")
    folder = AUDIO / f"{symbol}_{date}_{speed}x_{engine.dit_name}"
    return await produce(folder, i, plan["clips"][i], prev, station(symbol), {})


# ------------------------------------------------------------------ live
@app.get("/api/live")
async def live(symbol: str):
    symbol = symbol.upper()
    st = station(symbol)
    if st["kind"] != "crypto":
        raise HTTPException(400, "Live is only available for the 24/7 crypto stations")
    try:
        candles = await market.crypto_live(st["pair"], LIVE_MINUTES)
    except market.MarketError as e:
        raise HTTPException(502, str(e))
    return {"symbol": symbol, "candles": candles, "stats": stats_of(Series(candles, WINDOW)),
            "now": int(time.time() * 1000), "clipSeconds": LIVE_SECONDS}


@app.get("/api/live/clip")
async def live_clip(symbol: str, k: int, prev: str = ""):
    """Music for the wall-clock interval [k*L, (k+1)*L). It can only be written once that interval is over."""
    symbol = symbol.upper()
    st = station(symbol)
    if st["kind"] != "crypto":
        raise HTTPException(400, "Live is only available for the 24/7 crypto stations")
    end_ms, now = (k + 1) * LIVE_SECONDS * 1000, time.time() * 1000
    if end_ms > now + 500:
        raise HTTPException(425, "That interval hasn't finished yet")
    if end_ms < now - 10 * 60_000:
        raise HTTPException(410, "That interval is no longer on air")
    folder = AUDIO / f"live_{symbol}_{engine.dit_name}"
    candles = await market.crypto_live(st["pair"], LIVE_MINUTES)
    ser = Series(candles, WINDOW)
    idx = max((j for j, c in enumerate(candles) if c[0] <= end_ms), default=ser.n - 1)
    w = ser.window(idx - WINDOW + 1, idx)
    mood, pending = w["mood"], None
    pm = read_meta(folder, prev)
    if pm and pm["mood"] != mood and pm.get("pending") != mood:      # a new mood must show up twice before the station follows
        mood, pending = pm["mood"], w["mood"]
    prune(folder)
    return await produce(folder, k, mood, prev, st, {"pending": pending, "reading": {x: round(w[x], 4) for x in ("ret", "z", "rv", "valence", "tension", "energy")}}, LIVE_SECONDS)


# ------------------------------------------------------------------ rendering
def read_meta(folder: Path, cid: str) -> dict | None:
    if cid and re.fullmatch(r"\d+-[0-9a-f]{1,12}", cid) and (folder / f"{cid}.json").exists():
        return json.loads((folder / f"{cid}.json").read_text())
    return None


def prune(folder: Path, keep_s: int = 1800):
    if not folder.exists():
        return
    cutoff = time.time() - keep_s
    for f in folder.iterdir():
        if f.stat().st_mtime < cutoff:
            f.unlink(missing_ok=True)


async def produce(folder: Path, idx: int, mood: str, prev: str, st: dict, extra: dict, seconds: float | None = None) -> Response:
    pm = read_meta(folder, prev)
    mode, tail = "fresh", None
    if pm and pm["idx"] == idx - 1 and (folder / f"{prev}.npy").exists():
        mode = "continue" if pm["mood"] == mood else "bridge"
    digest = hashlib.sha1(f"{prev if mode != 'fresh' else ''}|{mode}|{mood}".encode()).hexdigest()
    cid = f"{idx}-{digest[:10]}"
    wav_f, meta_f = folder / f"{cid}.wav", folder / f"{cid}.json"

    async with _locks.setdefault(f"{folder.name}/{cid}", asyncio.Lock()):
        if wav_f.exists() and meta_f.exists():
            meta, wav = json.loads(meta_f.read_text()), wav_f.read_bytes()
            meta["cached"] = True
        else:
            folder.mkdir(parents=True, exist_ok=True)
            if mode != "fresh":
                tail = engine.context(np.load(folder / f"{prev}.npy"), mode)
            fixed, driven, bpm = prompt_for(st, mood)
            seed = int(hashlib.sha1(f"{folder.name}|{cid}".encode()).hexdigest()[:8], 16) % (2 ** 31)
            try:
                wav, new_tail, info = await asyncio.wrap_future(engine.submit(f"{fixed} {driven}", seed, tail, seconds))
            except Exception as e:                       # noqa: BLE001
                raise HTTPException(500, f"Generation failed: {e}")
            meta = {"id": cid, "idx": idx, "mood": mood, "mode": mode, "bpm": bpm, "fixed": fixed, "driven": driven, **info, **extra}
            np.save(folder / f"{cid}.npy", new_tail)
            wav_f.write_bytes(wav)
            meta_f.write_text(json.dumps(meta))
            meta["cached"] = False
    _locks.pop(f"{folder.name}/{cid}", None)
    return Response(wav, media_type="audio/wav", headers={"X-Clip": json.dumps(meta), "Cache-Control": "no-store"})


# ------------------------------------------------------------------ pages
app.mount("/web", StaticFiles(directory=ROOT / "web"), name="web")
(ROOT / "dist" / "media").mkdir(parents=True, exist_ok=True)
app.mount("/media", StaticFiles(directory=ROOT / "dist" / "media"), name="media")     # the transmitter's output; open /?media=/media to hear it


@app.get("/")
@app.get("/live/{rest:path}")            # station addresses are routes inside the page (web/app.js)
@app.get("/replay/{rest:path}")
async def index(rest: str = ""):
    return FileResponse(ROOT / "web" / "index.html", headers={"Cache-Control": "no-store"})

