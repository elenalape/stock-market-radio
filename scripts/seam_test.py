"""Generates fresh -> continue -> continue -> bridge (mood change) and stitches them the way the
player does, so the joins can be auditioned in one file: cache/test/chain.wav

Run:  .venv/bin/python scripts/seam_test.py
"""
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from server import engine as E          # noqa: E402
from server.mood import STATIONS, prompt_for   # noqa: E402

eng = E.Engine()
st = STATIONS["BTC"]
plan = [("climb", "fresh"), ("climb", "continue"), ("climb", "continue"), ("selloff", "bridge"), ("selloff", "continue")]

out, tail, prev_main_end = None, None, None
for n, (mood, mode) in enumerate(plan):
    fixed, driven, _ = prompt_for(st, mood)
    ctx = None if mode == "fresh" else tail[:, -E.CTX[mode]:]
    t0 = time.time()
    wav, tail, info = eng.submit(f"{fixed} {driven}", 1000 + n, ctx).result()
    a = E.from_wav(wav)
    pre, main = round(info["pre"] * E.SAMPLE_RATE), E.MAIN * E.SPL
    print(f"{n} {mood:8s} {mode:9s} {time.time() - t0:5.2f}s  peak {np.abs(a).max():.2f}  rms {np.sqrt((a ** 2).mean()):.3f}", end="")
    if out is None:
        out = a[:, :main]
    else:
        # the overlap is the same latents decoded twice: how alike are the two renderings?
        old, new = out[:, -pre:], a[:, :pre]
        corr = float(np.corrcoef(old.ravel(), new.ravel())[0, 1])
        print(f"  overlap corr {corr:.4f}", end="")
        fade = np.sin(np.linspace(0, np.pi / 2, pre)) ** 2
        out[:, -pre:] = old * (1 - fade) + new * fade
        out = np.concatenate([out, a[:, pre:pre + main]], axis=1)
    print()

(ROOT / "cache" / "test").mkdir(parents=True, exist_ok=True)
(ROOT / "cache" / "test" / "chain.wav").write_bytes(E.to_wav(out))
print("wrote cache/test/chain.wav", round(out.shape[1] / E.SAMPLE_RATE, 1), "s")
