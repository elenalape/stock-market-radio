"""Stable Audio 3 through Stability's hosted API: same clip contract as the local engine, no GPU or Mac needed.

Continuation works in the audio domain here: the tail of the previous clip is uploaded to the
inpaint endpoint with everything after it masked, so the model writes what comes next.

Every call costs a flat 8 credits whatever the length, so each clip rendered is 8 credits.
The key is read from STABILITY_API_KEY (environment or the project's .env) and never leaves the server.
"""
from __future__ import annotations

import io
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

from .engine import CLIP_SECONDS, POST_SECONDS, PRE_SECONDS, SAMPLE_RATE, to_wav

ROOT = Path(__file__).resolve().parent.parent
BASE = "https://api.stability.ai/v2beta/audio"
CTX_SECONDS = {"continue": 8.0, "bridge": 6.0}       # the API wants at least 6 s of source audio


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
    live_delay = 20.0            # seconds allowed for a live clip to come back before it is due on air

    def __init__(self):
        self.key = api_key()
        if not self.key:
            raise RuntimeError("STABILITY_API_KEY is not set")
        self._pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="sa3-api")
        self._http = httpx.Client(timeout=60, headers={"authorization": f"Bearer {self.key}", "accept": "application/json"})
        self.last_ms = 0.0

    def warm(self):
        return None

    def context(self, tail: np.ndarray, mode: str) -> np.ndarray:
        return tail[:, -round(CTX_SECONDS[mode] * SAMPLE_RATE):]

    def submit(self, prompt: str, seed: int, ctx: np.ndarray | None = None):
        return self._pool.submit(self._generate, prompt, seed, ctx)

    def _generate(self, prompt: str, seed: int, ctx: np.ndarray | None):
        t0 = time.time()
        k = 0.0 if ctx is None else ctx.shape[1] / SAMPLE_RATE
        total = round(k + CLIP_SECONDS + POST_SECONDS, 2)
        fields = {"prompt": prompt, "model": "stable-audio-3", "duration": str(total), "seed": str(seed % 4_000_000_000),
                  "output_format": "wav"}
        if ctx is None:
            r = self._http.post(f"{BASE}/stable-audio/text-to-audio", files={n: (None, v) for n, v in fields.items()})
        else:
            fields |= {"mask_start": f"{k:.2f}", "mask_end": str(total)}
            r = self._http.post(f"{BASE}/stable-audio/inpaint", data=fields, files={"audio": ("context.wav", to_wav(ctx), "audio/wav")})
        if r.status_code not in (200, 202):
            raise RuntimeError(f"Stability API {r.status_code}: {r.text[:300]}")
        gen_id = r.json()["id"]

        deadline = time.time() + 180
        while True:
            res = self._http.get(f"{BASE}/results/{gen_id}", headers={"accept": "audio/*"})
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
        cut = audio[:, s(k - pre):s(k + CLIP_SECONDS + POST_SECONDS)]
        tail = audio[:, s(k + CLIP_SECONDS - CTX_SECONDS["continue"]):s(k + CLIP_SECONDS)].copy()
        self.last_ms = (time.time() - t0) * 1000
        return to_wav(cut), tail, {"pre": pre, "main": CLIP_SECONDS, "post": POST_SECONDS, "ms": round(self.last_ms)}
