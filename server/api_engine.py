"""Stable Audio 3 through Stability's hosted API: same clip contract as the local engine, no GPU or Mac needed.

Continuation works in the audio domain here: the tail of the previous clip is uploaded to the
inpaint endpoint with everything after it masked, so the model writes what comes next.

Every call costs a flat 8 credits whatever the length, so each clip rendered is 8 credits.
The key is read from STABILITY_API_KEY (environment or the project's .env) and never leaves the server.
"""
from __future__ import annotations

import contextvars
import io
import itertools
import os
import queue
import threading
import time
from concurrent.futures import Future
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

from .engine import CLIP_SECONDS, POST_SECONDS, PRE_SECONDS, SAMPLE_RATE, to_wav

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://api.stability.ai/v2beta/audio"
CTX_SECONDS = {"continue": 14.0, "bridge": 6.0}       # the API wants at least 6 s of source audio
EVENTS: list = []            # recent generations, for /api/health: [seconds ago is computed there]


def note(kind: str, seconds: float, detail: str = ""):
    EVENTS.append({"at": time.time(), "kind": kind, "s": round(seconds, 1), "detail": detail[:140]})
    del EVENTS[:-40]


PRIORITY = contextvars.ContextVar("sa3_priority", default=1)      # 0 = live radio, which cannot wait; 1 = everything else


def api_key() -> str | None:
    key = os.environ.get("STABILITY_API_KEY")
    env = ROOT / ".env"
    if not key and env.exists():
        for line in env.read_text().splitlines():
            name, _, value = line.partition("=")
            if name.strip() == "STABILITY_API_KEY":
                key = value.strip().strip("\"'")
    return key or None


class ApiEngine:
    dit_name = "api"
    label = "Stable Audio 3 · Stability API"
    live_delay = 116.0           # seconds allowed for a live clip to come back before it is due on air
    # Live clips are long: a generation costs and takes about the same whatever its length, and the API manages
    # roughly one every 12 s, so short clips cannot keep several stations on air.
    live_clip_seconds = float(os.environ.get("SA3_LIVE_CLIP_SECONDS") or 60)

    def __init__(self):
        self.key = api_key()
        if not self.key:
            raise RuntimeError("STABILITY_API_KEY is not set")
        # One request at a time. Measured: a single generation takes ~5 s, but two or three sent together
        # take 30-75 s each or fail, so anything concurrent is slower than a queue. Live clips jump the queue.
        self._queue: queue.PriorityQueue = queue.PriorityQueue()
        self._order = itertools.count()
        threading.Thread(target=self._work, name="sa3-api", daemon=True).start()
        self._http = httpx.Client(timeout=30, headers={"authorization": f"Bearer {self.key}", "accept": "application/json"})
        self.last_ms = 0.0

    def warm(self):
        return None

    def context(self, tail: np.ndarray, mode: str) -> np.ndarray:
        return tail[:, -round(CTX_SECONDS[mode] * SAMPLE_RATE):]

    def submit(self, prompt: str, seed: int, ctx: np.ndarray | None = None, seconds: float | None = None):
        fut: Future = Future()
        self._queue.put((PRIORITY.get(), next(self._order), fut, prompt, seed, ctx, seconds or CLIP_SECONDS))
        return fut

    def _work(self):
        while True:
            pr, _, fut, prompt, seed, ctx, main = self._queue.get()
            if not fut.set_running_or_notify_cancel():       # the caller gave up while it was queued
                note("dropped", 0, f"priority {pr}")
                continue
            note("start", 0, f"priority {pr}, {'continue' if ctx is not None else 'fresh'}, {self._queue.qsize()} waiting")
            try:
                fut.set_result(self._generate(prompt, seed, ctx, main))
            except BaseException as e:                       # noqa: BLE001
                fut.set_exception(e)

    def _generate(self, prompt: str, seed: int, ctx: np.ndarray | None, main: float = CLIP_SECONDS):
        last = None
        for attempt in range(3):                     # the service fails or stalls now and then; the same request usually works again
            t = time.time()
            try:
                out = self._once(prompt, seed, ctx, main)
                note("ok", time.time() - t, self._steps)
                return out
            except (RuntimeError, httpx.HTTPError) as e:
                last = e
                note("failed", time.time() - t, f"{type(e).__name__}: {e} | {self._steps}")
                if isinstance(e, RuntimeError) and " 4" in str(e)[:24]:       # a 4xx is our mistake: retrying won't help
                    break
                print(f"[api] attempt {attempt + 1} failed: {str(e)[:120]}", flush=True)
        raise RuntimeError(str(last))

    def _once(self, prompt: str, seed: int, ctx: np.ndarray | None, main: float = CLIP_SECONDS):
        t0 = time.time()
        k = 0.0 if ctx is None else ctx.shape[1] / SAMPLE_RATE
        total = round(k + main + POST_SECONDS, 2)
        fields = {"prompt": prompt, "model": "stable-audio-3", "duration": str(total), "seed": str(seed % 4_000_000_000),
                  "output_format": "wav"}
        self._steps = ""
        if ctx is None:
            r = self._http.post(f"{BASE}/stable-audio/text-to-audio", files={n: (None, v) for n, v in fields.items()})
        else:
            fields |= {"mask_start": f"{k:.2f}", "mask_end": str(total)}
            r = self._http.post(f"{BASE}/stable-audio/inpaint", data=fields, files={"audio": ("context.wav", to_wav(ctx), "audio/wav")})
        if r.status_code not in (200, 202):
            raise RuntimeError(f"Stability API {r.status_code}: {r.text[:300]}")
        gen_id = r.json()["id"]
        self._steps = f"post {time.time() - t0:.1f}s"
        polls = 0

        deadline = time.time() + 75
        while True:
            res = self._http.get(f"{BASE}/results/{gen_id}", headers={"accept": "audio/*"})
            polls += 1
            self._steps = f"post {self._steps.split()[1]}, {polls} polls, {time.time() - t0:.1f}s so far, last status {res.status_code}"
            if res.status_code == 200:
                break
            if res.status_code != 202 or time.time() > deadline:
                raise RuntimeError(f"Stability API result {res.status_code}: {res.text[:300]}")
            time.sleep(0.7)

        data, sr = sf.read(io.BytesIO(res.content), dtype="float32", always_2d=True)
        if sr != SAMPLE_RATE:
            raise RuntimeError(f"unexpected sample rate {sr}")
        audio = data.T if data.shape[1] > 1 else np.repeat(data.T, 2, axis=0)
        need = round(total * SAMPLE_RATE)
        if audio.shape[1] < need:
            audio = np.pad(audio, ((0, 0), (0, need - audio.shape[1])))

        s = lambda sec: round(sec * SAMPLE_RATE)                      # noqa: E731
        pre = PRE_SECONDS if ctx is not None else 0.0
        cut = audio[:, s(k - pre):s(k + main + POST_SECONDS)]
        tail = audio[:, s(k + main - CTX_SECONDS["continue"]):s(k + main)].copy()
        self.last_ms = (time.time() - t0) * 1000
        return to_wav(cut), tail, {"pre": pre, "main": main, "post": POST_SECONDS, "ms": round(self.last_ms)}
