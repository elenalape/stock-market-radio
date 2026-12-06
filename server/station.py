"""The transmitter as an always-reachable service: it renders when listeners ask and publishes to the same
broadcast files everyone plays from.

    uvicorn server.station:app --port 8080

It never serves audio. Listeners fetch audio from the CDN; they talk to this only to ask for something
that has not been written yet:

    GET /api/session?symbol&date&speed      a session's plan and the clips published so far
    GET /api/clip?symbol&date&speed&i       make sure clips 0..i exist (they are written in order, once, for everyone)
    GET /api/live?symbol                    "someone is listening": keeps that live station on air

A session is one chain of clips, each continuing the last, so it is rendered front to back exactly once and
every later listener gets the same files. Live stations go off air a few minutes after the last listener leaves.
Run locally it also serves the player, so http://localhost:8080 behaves like the deployed site.
"""
from __future__ import annotations

import asyncio
import json
import math
import os
import time
from datetime import datetime, timezone

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from . import broadcast

broadcast.load_env()

from . import app as studio  # noqa: E402  (reads the environment at import)

store = broadcast.Store()
store.local = store.s3 is None
ENGINE = studio.engine.dit_name
L = studio.LIVE_SECONDS                           # length of a live clip
LIVE_DELAY = float(os.environ.get("LIVE_DELAY") or max(broadcast.LIVE_DELAY, studio.engine.live_delay + 4))
LIVE_IDLE = 150                                   # seconds without a listener before a live station goes off air
MAX_CLIPS_PER_DAY = int(os.environ.get("MAX_CLIPS_PER_DAY") or 3000)      # generation budget (8 API credits a clip)
MEDIA_URL = (os.environ.get("MEDIA_URL") or "").rstrip("/")
PARTIAL = "public, max-age=5"

app = FastAPI(title="Stonks FM transmitter")


# ------------------------------------------------------------------ budget
class Budget:
    """Caps how many new clips are generated per UTC day. The count lives in the bucket, so restarts don't reset it."""
    day, used = "", 0

    async def check(self):
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        if today != self.day:
            saved = await asyncio.to_thread(store.get_json, f"usage/{today}.json")
            self.day, self.used = today, (saved or {}).get("clips", 0)
        if self.used >= MAX_CLIPS_PER_DAY:
            raise HTTPException(429, "The station has written all the new music it is allowed to today. Sessions that already exist still play.")

    async def spend(self):
        self.used += 1
        await asyncio.to_thread(store.put, f"usage/{self.day}.json", json.dumps({"clips": self.used}).encode(), "no-store")


budget = Budget()


# ------------------------------------------------------------------ replay
class Session:
    def __init__(self, symbol: str, date: str, speed: int, plan: dict):
        self.symbol, self.date, self.speed, self.plan = symbol, date, speed, plan
        self.folder = f"replay/{symbol}_{date}_{speed}x"
        self.cache = studio.AUDIO / f"{symbol}_{date}_{speed}x_{ENGINE}"
        self.n = len(plan["clips"])
        self.audio: list[dict] = []
        self.target, self.task, self.error, self.used = -1, None, None, time.time()
        self.cond = asyncio.Condition()

    def view(self) -> dict:
        return {**self.plan, "audio": self.audio, "complete": len(self.audio) >= self.n}

    async def restore(self):
        """Pick up where an earlier run (or an earlier container) stopped."""
        saved = await asyncio.to_thread(store.get_json, f"{self.folder}/session.json")
        audio = (saved or {}).get("audio") or []
        if not audio or len(saved.get("clips", [])) != self.n:
            return
        if len(audio) >= self.n:
            self.audio = audio
            return
        last = audio[-1]
        if not last["file"].startswith(ENGINE + "-"):          # written by another model: its hand-over state is no use to this one
            return
        if not (self.cache / f"{last['id']}.npy").exists():
            tail = await asyncio.to_thread(store.get, f"{self.folder}/_tail.npy")
            if tail is None:
                return
            self.cache.mkdir(parents=True, exist_ok=True)
            (self.cache / f"{last['id']}.npy").write_bytes(tail)
            (self.cache / f"{last['id']}.json").write_text(json.dumps(last))
        self.audio = audio

    async def publish_next(self):
        j = len(self.audio)
        resp = await studio.clip(self.symbol, self.date, j, self.speed, self.audio[-1]["id"] if j else "")
        meta = json.loads(resp.headers["x-clip"])
        if not meta.pop("cached", False):
            await budget.spend()
        name = f"{ENGINE}-{meta['id']}.mp3"
        mp3 = await asyncio.to_thread(broadcast.to_mp3, resp.body)
        await asyncio.to_thread(store.put, f"{self.folder}/{name}", mp3, broadcast.IMMUTABLE)
        tail = (self.cache / f"{meta['id']}.npy").read_bytes()
        await asyncio.to_thread(store.put, f"{self.folder}/_tail.npy", tail, "no-store")
        self.audio.append({**meta, "file": name})
        done = len(self.audio) >= self.n
        await asyncio.to_thread(store.put, f"{self.folder}/session.json", json.dumps(self.view()).encode(), broadcast.SHORT if done else PARTIAL)
        for f in self.cache.iterdir():                          # the disk only needs the newest clip's hand-over state
            if not f.name.startswith(meta["id"] + "."):
                f.unlink(missing_ok=True)
        print(f"[replay] {self.symbol} {self.date} {self.speed}x  clip {j + 1}/{self.n}  {meta['mood']}", flush=True)

    async def run(self):
        try:
            while len(self.audio) <= min(self.target, self.n - 1):
                await budget.check()
                await self.publish_next()
                async with self.cond:
                    self.cond.notify_all()
        except HTTPException as e:
            self.error = e
        except Exception as e:                                   # noqa: BLE001
            self.error = HTTPException(500, f"Rendering stopped: {e}")
        finally:
            self.task = None
            async with self.cond:
                self.cond.notify_all()

    async def want(self, i: int, patience: float = 20.0):
        """Ask for clips up to i (plus one ahead) and wait a little for them."""
        self.used = time.time()
        i = min(i, self.n - 1)
        self.target = max(self.target, min(i + 1, self.n - 1))
        if len(self.audio) <= self.target and not self.task:
            self.error = None
            self.task = asyncio.create_task(self.run())
        try:
            async with self.cond:
                await asyncio.wait_for(self.cond.wait_for(lambda: len(self.audio) > i or self.error), patience)
        except asyncio.TimeoutError:
            pass
        if self.error and len(self.audio) <= i:
            err, self.error = self.error, None
            raise err


_sessions: dict[tuple, Session] = {}
_opening = asyncio.Lock()


async def open_session(symbol: str, date: str, speed: int) -> Session:
    symbol = symbol.upper()
    if speed not in studio.SPEEDS:
        raise HTTPException(400, "Unsupported speed")
    key = (symbol, date, speed)
    async with _opening:
        if key not in _sessions:
            plan = await studio.plan_for(symbol, date, speed)
            if not plan["complete"]:
                raise HTTPException(400, f"{date} is still being traded. Tune to Live, or pick a day that has finished.")
            sess = Session(symbol, date, speed, plan)
            await sess.restore()
            for k in [k for k, s in _sessions.items() if not s.task and time.time() - s.used > 1800]:
                _sessions.pop(k)
            _sessions[key] = sess
    return _sessions[key]


@app.get("/api/session")
async def session(symbol: str, date: str, speed: int = 30):
    return (await open_session(symbol, date, speed)).view()


@app.get("/api/clip")
async def clip(symbol: str, date: str, i: int, speed: int = 30):
    sess = await open_session(symbol, date, speed)
    if not 0 <= i < sess.n:
        raise HTTPException(404, "No such clip")
    await sess.want(i)
    return {"audio": sess.audio, "complete": len(sess.audio) >= sess.n, "ready": len(sess.audio) > i}


# ------------------------------------------------------------------ live
_live: dict[str, dict] = {}


async def live_loop(symbol: str, ls: dict):
    try:
        await asyncio.to_thread(lambda: store.delete(store.list(f"live/{symbol}/")))
        print(f"[live] {symbol} on air", flush=True)
        # A listener hears the interval that closed about LIVE_DELAY ago, so a station coming on air writes
        # those first: music starts after one generation instead of after the whole delay.
        k = int(time.time() // L) - 1 - math.ceil(LIVE_DELAY / L)
        while time.time() - ls["last"] < LIVE_IDLE:
            wait = (k + 1) * L + 0.6 - time.time()
            if wait > 0:
                await asyncio.sleep(min(wait, 5))
                continue
            await budget.check()
            if await broadcast.live_step(store, studio, symbol, k, ls["state"], LIVE_DELAY, patience=L + LIVE_DELAY):          # listeners wait a little for a late clip, but not this long
                await budget.spend()
            k += 1
            if time.time() > (k + 1) * L + LIVE_DELAY + 3 * L:      # too far behind for listeners to wait: rejoin the present
                k = int(time.time() // L) - 1
    except HTTPException as e:
        ls["error"] = e
    except Exception as e:                                       # noqa: BLE001
        print(f"[live] {symbol} stopped: {e}", flush=True)
    finally:
        if _live.get(symbol) is ls and not ls.get("error"):
            _live.pop(symbol, None)
        print(f"[live] {symbol} off air", flush=True)


@app.get("/api/live")
async def live(symbol: str):
    symbol = symbol.upper()
    if studio.station(symbol)["kind"] != "crypto":
        raise HTTPException(400, "Live is only available for the 24/7 crypto stations")
    ls = _live.get(symbol)
    if ls and ls.get("error"):
        _live.pop(symbol, None)
        raise ls["error"]
    if not ls:
        await budget.check()
        ls = _live[symbol] = {"last": time.time(), "state": broadcast.live_state()}
        ls["task"] = asyncio.create_task(live_loop(symbol, ls))
    ls["last"] = time.time()
    return {"symbol": symbol, "onAir": bool(ls["state"]["recent"]), "liveDelay": LIVE_DELAY, "clipSeconds": L}


@app.get("/api/health")
async def health():
    from .api_engine import EVENTS
    now = time.time()
    recent = [f"-{now - e['at']:.0f}s {e['kind']} {e['s']}s {e['detail']}" for e in EVENTS]
    return {"recent": recent, "ok": True, "build": os.environ.get("BUILD_ID", ""), "liveDelay": LIVE_DELAY, "engine": ENGINE, "live": sorted(_live), "sessions": len(_sessions), "clipsToday": budget.used}


# ------------------------------------------------------------------ local stand-in for the deployed site
@app.get("/api/config")
async def config():
    return {"api": True}


@app.get("/web/config.js")
async def config_js():
    return Response(f"window.RADIO_MEDIA = {json.dumps(MEDIA_URL or '/media')};\n", media_type="text/javascript", headers={"Cache-Control": "no-store"})


@app.get("/")
@app.get("/live/{rest:path}")            # station addresses are routes inside the page (web/app.js)
@app.get("/replay/{rest:path}")
async def index(rest: str = ""):
    return FileResponse(studio.ROOT / "web" / "index.html", headers={"Cache-Control": "no-store"})


@app.exception_handler(HTTPException)
async def http_error(_, e: HTTPException):
    return JSONResponse({"detail": e.detail}, status_code=e.status_code, headers={"Cache-Control": "no-store"})


app.mount("/web", StaticFiles(directory=studio.ROOT / "web"), name="web")
broadcast.MEDIA.mkdir(parents=True, exist_ok=True)
app.mount("/media", StaticFiles(directory=broadcast.MEDIA), name="media")
