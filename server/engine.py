"""Stable Audio 3 (MLX, Apple Silicon) kept warm in memory, with latent-space continuation.

Every clip is generated in one fixed-size latent window so the DiT is loaded once:

    [ context (kept) | main (what goes on air) | post-roll / discarded tail ]

- "fresh":    no context. The clip starts a new piece.
- "continue": the last ~8 s of the previous clip's latents are pinned as context and the
              model writes what comes next. Same track, no audible seam.
- "bridge":   only ~3 s of context, used when the mood changes: the prompt gets room to
              steer while the hand-over stays musical.

The tail after `main` is never broadcast as-is. Generating it stops the model from writing an
ending into every clip, and it doubles as fade-out material when the next clip is a hard cut.

The model, its sampler and its decoder are Stability AI's, imported from their repository
(https://github.com/Stability-AI/stable-audio-3, MIT licence, Copyright (c) 2026 Stability AI).
The generation loop in `_generate`, including the guidance step, is adapted from that repository's
MLX reference scripts (optimized/mlx/scripts).
"""
from __future__ import annotations

import io
import os
import sys
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
SA3 = ROOT / "vendor" / "stable-audio-3" / "optimized" / "mlx"
sys.path.insert(0, str(SA3))
sys.path.insert(0, str(SA3 / "scripts"))

SAMPLE_RATE = 44100
SPL = 4096                      # audio samples per latent frame
LAT = SPL / SAMPLE_RATE         # seconds per latent frame (~93 ms)

T_TOTAL = 387                   # latent frames generated per call (~35.9 s)
MAIN = 258                      # frames that go on air per clip (~23.96 s)
PRE = 5                         # frames of context re-sent before `main` for the crossfade (~0.46 s)
POST = 43                       # frames after `main` kept as fade-out material (~4 s)
CTX = {"fresh": 0, "bridge": 32, "continue": 86}

CLIP_SECONDS = MAIN * LAT
PRE_SECONDS = PRE * LAT
POST_SECONDS = POST * LAT


class Engine:
    live_delay = 5.0             # seconds between a live interval closing and its music going on air
    live_clip_seconds = CLIP_SECONDS

    def __init__(self, dit: str | None = None, steps: int | None = None, cfg: float | None = None):
        self.dit_name = dit or os.environ.get("SA3_DIT", "sm-music")
        self.steps = steps or int(os.environ.get("SA3_STEPS", "8"))
        self.cfg = cfg if cfg is not None else float(os.environ.get("SA3_CFG", "1.0"))
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mlx")   # MLX wants one owner thread
        self._ready = False
        self._cond: dict[str, tuple] = {}
        self.last_ms = 0.0
        self.label = f"Stable Audio 3 · {self.dit_name} · running locally"

    def context(self, tail: np.ndarray, mode: str) -> np.ndarray:
        return tail[:, -CTX[mode]:]

    # -- public -----------------------------------------------------------------
    def submit(self, prompt: str, seed: int, ctx: np.ndarray | None = None, seconds: float | None = None, land: np.ndarray | None = None):
        """Returns a concurrent Future of (wav_bytes, tail_latents, info). The clip length is fixed by the latent window.

        `land` fixes the end of the clip as well as its start: those latents become the last frames of `main`,
        so the clip leads from one piece of music into another (a bridge)."""
        return self._pool.submit(self._generate, prompt, seed, ctx, land)

    def warm(self):
        return self._pool.submit(self._load)

    # -- MLX thread only --------------------------------------------------------
    def _load(self):
        if self._ready:
            return
        import mlx.core as mx
        from sa3_mlx import DIT_CHOICES, T5GEMMA_NPZ_REL, load_decoder, load_dit
        from models.defs.sa3_pipeline import load_conditioner_from_npz
        from models.defs.t5gemma_mlx import T5Gemma
        from weights import ensure_local

        t0 = time.time()
        self.mx = mx
        self.dtype = mx.float16
        self.decoder_name = DIT_CHOICES[self.dit_name]["default_decoder"]
        self.t5 = T5Gemma.from_npz(str(ensure_local(T5GEMMA_NPZ_REL)))
        self.pad_emb, self.secs = load_conditioner_from_npz(str(ensure_local(DIT_CHOICES[self.dit_name]["ckpt"])), prefix="cond.")
        self.dit, _ = load_dit(self.dit_name, T_lat=T_TOTAL, dtype=self.dtype)
        self.decoder, self.chunk_fn, (self.chunk, self.ovl) = load_decoder(self.decoder_name, mx.float32)
        self._ready = True
        print(f"[engine] {self.dit_name} + {self.decoder_name} loaded in {time.time() - t0:.1f}s", flush=True)

    def _conditioning(self, prompt: str):
        if prompt not in self._cond:
            from models.defs.sa3_pipeline import apply_prompt_padding
            mx = self.mx
            embeds, mask = self.t5.encode([prompt], max_len=256)
            padded = apply_prompt_padding(embeds.astype(self.dtype), mask, self.pad_emb.astype(self.dtype))
            secs = self.secs(T_TOTAL * LAT).astype(self.dtype)
            cross = mx.concatenate([padded, secs], axis=1)
            glob = secs[:, 0, :]
            mx.eval(cross, glob)
            if len(self._cond) > 64:
                self._cond.clear()
            self._cond[prompt] = (cross, glob)
        return self._cond[prompt]

    def _generate(self, prompt: str, seed: int, ctx: np.ndarray | None, land: np.ndarray | None = None):
        self._load()
        from models.defs.sa3_pipeline import build_pingpong_schedule, patched_decode, sample_flow_pingpong
        mx, dtype = self.mx, self.dtype
        t0 = time.time()
        cross, glob = self._conditioning(prompt)
        k = 0 if ctx is None else int(ctx.shape[-1])

        noise = mx.random.normal((1, 256, T_TOTAL), dtype=dtype, key=mx.random.key(seed))
        local, paste = None, None
        if k or land is not None:
            lat = np.zeros((1, 256, T_TOTAL), dtype=np.float32)
            keep_np = np.zeros((1, 1, T_TOTAL), dtype=np.float32)
            if k:
                lat[0, :, :k] = ctx
                keep_np[:, :, :k] = 1.0
            if land is not None:
                a = k + MAIN - land.shape[-1]
                lat[0, :, a:k + MAIN] = land
                keep_np[:, :, a:k + MAIN] = 1.0
            keep, ctx_lat = mx.array(keep_np), mx.array(lat)
            local = mx.concatenate([keep, ctx_lat * keep], axis=1).transpose(0, 2, 1).astype(dtype)
            paste = (ctx_lat.astype(dtype), keep)

        cfg, dit = self.cfg, self.dit
        null_cross = mx.zeros_like(cross) if cfg != 1.0 else None

        def model_fn(x, tt):
            if cfg == 1.0:
                return dit(x, tt, cross, glob, local_add_cond=local)
            x2, t2 = mx.concatenate([x, x], axis=0), mx.concatenate([tt, tt], axis=0)
            lac2 = None if local is None else mx.concatenate([local, local], axis=0)
            v = dit(x2, t2, mx.concatenate([cross, null_cross], axis=0), mx.concatenate([glob, glob], axis=0), local_add_cond=lac2)
            cond_v, uncond_v = mx.split(v, 2, axis=0)
            sigma = tt.reshape(-1, 1, 1).astype(mx.float32)
            xf = x.astype(mx.float32)
            cond_d, uncond_d = xf - cond_v.astype(mx.float32) * sigma, xf - uncond_v.astype(mx.float32) * sigma
            diff = cond_d - uncond_d
            norm = mx.sqrt((cond_d * cond_d).sum(axis=(-2, -1), keepdims=True))
            unit = cond_d / mx.maximum(norm, 1e-8)
            diff = diff - (diff * unit).sum(axis=(-2, -1), keepdims=True) * unit      # adaptive projected guidance
            return ((xf - (cond_d + (cfg - 1.0) * diff)) / sigma).astype(x.dtype)

        sigmas = build_pingpong_schedule(self.steps, sigma_max=1.0, use_logsnr_shift=True)
        latents = sample_flow_pingpong(model_fn, noise, sigmas, seed=seed + 1, paste_back=paste)
        mx.eval(latents)

        patches = self.chunk_fn(self.decoder, latents.astype(mx.float32), self.chunk, self.ovl)
        audio = patched_decode(patches, patch_size=256, channels=2)
        mx.eval(audio)
        audio_np = np.array(audio.astype(mx.float32))[0]                               # (2, T_TOTAL * SPL)
        lat_np = np.array(latents.astype(mx.float32))[0]                               # (256, T_TOTAL)

        pre = PRE if k else 0
        cut = audio_np[:, (k - pre) * SPL:(k + MAIN + POST) * SPL]
        if not np.isfinite(cut).all():
            raise RuntimeError("model produced non-finite audio")
        cut = np.tanh(cut * 0.8)                                                       # fixed gain + soft limiter: stateless, so seams stay level
        tail = lat_np[:, k + MAIN - CTX["continue"]:k + MAIN].copy()

        self.last_ms = (time.time() - t0) * 1000
        info = {"pre": pre * LAT, "main": CLIP_SECONDS, "post": POST_SECONDS, "ms": round(self.last_ms)}
        return to_wav(cut), tail, info


def make_engine():
    """SA3_ENGINE=local|api picks explicitly. Otherwise: local on Apple Silicon with the repo vendored, else the API."""
    import platform
    want = os.environ.get("SA3_ENGINE", "").lower()
    can_local = platform.machine() == "arm64" and sys.platform == "darwin" and SA3.exists()
    if want == "api" or (want != "local" and not can_local):
        from .api_engine import ApiEngine
        return ApiEngine()
    return Engine()


def to_wav(audio: np.ndarray) -> bytes:
    pcm = (np.clip(audio, -1, 1) * 32767.0).astype(np.int16).T
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm.tobytes())
    return buf.getvalue()


def from_wav(data: bytes) -> np.ndarray:
    with wave.open(io.BytesIO(data), "rb") as w:
        raw = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32767.0
    return raw.reshape(-1, 2).T
