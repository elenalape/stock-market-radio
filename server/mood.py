"""Turns candles into mood: three numbers, a label, and a Stable Audio prompt.

Everything is normalised against the instrument's own typical behaviour in the loaded
series, so a sleepy index and a wild coin both use the full range of moods.
"""
from __future__ import annotations

import math
from statistics import median

MOODS = {
    "breakout": {"name": "Breakout",     "off": 8,   "desc": "euphoric and triumphant, soaring lead melody, full arrangement, driving drums, bright major key"},
    "climb":    {"name": "Steady climb", "off": 0,   "desc": "confident and warm, steady rolling groove, optimistic chords, major key"},
    "drift":    {"name": "Drift",        "off": -12, "desc": "calm and sparse, spacious pads, minimal drums, nothing in a hurry"},
    "chop":     {"name": "Chop",         "off": 6,   "desc": "nervous and restless, stuttering syncopated rhythm, unresolved harmony, indecisive"},
    "bleed":    {"name": "Slow bleed",   "off": -8,  "desc": "melancholic and subdued, descending melody, stripped-back arrangement, minor key"},
    "selloff":  {"name": "Sell-off",     "off": 10,  "desc": "tense and dark, pounding drums, dissonant stabs, relentless, minor key"},
}

STATIONS = {
    # crypto: 24/7, live + any day since 2017
    # "moods" replaces a mood's description for one station. "dir" names its files in the live library:
    # change it whenever the description changes, because library files are cached for good.
    "BTC":  {"name": "Bitcoin",    "kind": "crypto", "pair": "BTCUSDT", "freq": "88.1",  "bpm": 124, "flavor": "House & techno", "genre": "Genre: House, Genre: Techno",
             "moods": {"breakout": {"dir": "breakout-2", "desc": "uplifting piano house, big bright piano chords, soulful and jubilant, bouncing bassline, crisp claps and shakers, classic club energy, rich full mix, major key"}}},
    "ETH":  {"name": "Ethereum",   "kind": "crypto", "pair": "ETHUSDT", "freq": "91.5",  "bpm": 108, "flavor": "Synthwave",      "genre": "Genre: Synthwave, Genre: Electro"},
    "SOL":  {"name": "Solana",     "kind": "crypto", "pair": "SOLUSDT", "freq": "94.9",  "bpm": 132, "flavor": "UK garage",      "genre": "Genre: UK Garage, Genre: Breakbeat"},
    # stocks: regular session; live during market hours
    "SPY":  {"name": "S&P 500",    "kind": "stock", "freq": "98.3",  "bpm": 96,  "flavor": "Jazz & soul",  "genre": "Genre: Jazz, Genre: Soul"},
    "QQQ":  {"name": "Nasdaq 100", "kind": "stock", "freq": "101.7", "bpm": 112, "flavor": "Electro funk", "genre": "Genre: Funk, Genre: Electro"},
    "NVDA": {"name": "Nvidia",     "kind": "stock", "freq": "105.1", "bpm": 128, "flavor": "Trance",       "genre": "Genre: Trance, Genre: Progressive House"},
    "TSLA": {"name": "Tesla",      "kind": "stock", "freq": "107.9", "bpm": 168, "flavor": "Drum & bass",  "genre": "Genre: Drum and Bass"},
    "AAPL": {"name": "Apple",      "kind": "stock", "freq": "89.7",  "bpm": 116, "flavor": "Nu-disco",     "genre": "Genre: Nu-Disco, Genre: Disco House"},
    "META": {"name": "Meta",       "kind": "stock", "freq": "92.9",  "bpm": 150, "flavor": "Future bass",  "genre": "Genre: Future Bass, Genre: Electronic"},
    "AMD":  {"name": "AMD",        "kind": "stock", "freq": "96.1",  "bpm": 140, "flavor": "Electronic rock", "genre": "Genre: Electronic Rock, Genre: Synth Rock"},
    "PLTR": {"name": "Palantir",   "kind": "stock", "freq": "99.5",  "bpm": 100, "flavor": "Cinematic",    "genre": "Genre: Cinematic, Genre: Orchestral, Genre: Film Score"},
    "GME":  {"name": "GameStop",   "kind": "stock", "freq": "106.5", "bpm": 150, "flavor": "Chiptune",     "genre": "Genre: Chiptune, Genre: 8-bit"},
}


# days worth hearing
SESSIONS = [
    {"t": "BTC", "date": "2022-11-08", "label": "FTX collapse"},
    {"t": "NVDA", "date": "2026-11-20", "label": "The \u221214% Friday"},
    {"t": "ETH", "date": "2022-09-15", "label": "The Merge"},
    # rendered and still in the bucket, just off the front page for now:
    # {"t": "BTC", "date": "2020-03-12", "label": "Black Thursday"},
    # {"t": "BTC", "date": "2025-10-10", "label": "Liquidation cascade"},
    # {"t": "NVDA", "date": "2026-11-12", "label": "The +10% Thursday"},
    # {"t": "NVDA", "date": "2026-11-23", "label": "Whipsaw Monday"},
]


def custom_station(ticker: str) -> dict:
    return {"name": ticker, "kind": "stock", "freq": "—", "bpm": 118, "flavor": "Electronic", "genre": "Genre: Electronic", "custom": True}


def classify(rn: float, z: float) -> str:
    hi = z > 1.35
    if rn > 0.75:
        return "breakout" if hi else "climb"
    if rn < -0.75:
        return "selloff" if hi else "bleed"
    return "chop" if hi else "drift"


class Series:
    """Per-minute returns plus the reference levels used for normalisation."""

    def __init__(self, candles: list, ref_window: int = 10):
        self.k = candles
        self.n = len(candles)
        self.r = [(c[4] / c[1] - 1) * 100 if c[1] else 0.0 for c in candles]
        sds = [self._sd(max(0, i - ref_window + 1), i) for i in range(self.n)]
        self.ref_sd = max(median(sds), 1e-6)
        vols = [c[5] for c in candles if c[5] > 0]
        self.ref_vol = max(median(vols), 1e-9) if vols else 1.0

    def _sd(self, a: int, b: int) -> float:
        xs = self.r[a:b + 1]
        m = sum(xs) / len(xs)
        return math.sqrt(max(1e-12, sum((x - m) ** 2 for x in xs) / len(xs)))

    def window(self, a: int, b: int) -> dict:
        """Mood of the candles a..b inclusive (indices are clamped)."""
        a, b = max(0, a), min(self.n - 1, b)
        a = min(a, b)
        n = b - a + 1
        ret = (self.k[b][4] / self.k[a][1] - 1) * 100
        z = self._sd(a, b) / self.ref_sd if n > 1 else abs(self.r[b]) / self.ref_sd
        rn = ret / (self.ref_sd * math.sqrt(n))
        rv = (sum(c[5] for c in self.k[a:b + 1]) / n) / self.ref_vol
        return {
            "ret": ret, "z": z, "rn": rn, "rv": rv,
            "valence": 2 / (1 + math.exp(-rn * 0.9)) - 1,           # -1 .. +1
            "tension": min(1.0, max(0.0, (z - 0.4) / 2.2)),          # 0 .. 1
            "energy": min(1.0, max(0.0, rv / 2.2)),                   # 0 .. 1
            "mood": classify(rn, z),
        }


def smooth(moods: list[str]) -> list[str]:
    """Drop one-clip blips so the station doesn't flip-flop."""
    out = list(moods)
    for i in range(1, len(out) - 1):
        if out[i - 1] == out[i + 1] != out[i]:
            out[i] = out[i - 1]
    # a quiet mood has to last two clips to earn its own track; breakouts and sell-offs cut in at once
    for i in range(1, len(out)):
        alone = out[i] != out[i - 1] and (i == len(out) - 1 or out[i + 1] != out[i])
        if alone and out[i] not in ("breakout", "selloff"):
            out[i] = out[i - 1]
    return out


def bpm_for(station: dict, mood: str) -> int:
    return station["bpm"] + MOODS[mood]["off"]


def prompt_for(station: dict, mood: str) -> tuple[str, str, int]:
    """(fixed part, market-driven part, bpm). The full prompt is the two joined by a space."""
    bpm = bpm_for(station, mood)
    desc = station.get("moods", {}).get(mood, {}).get("desc") or MOODS[mood]["desc"]
    return (f"TrackType: Music, VocalType: Instrumental, {station['genre']}.", f"{desc}, {bpm} BPM", bpm)


def lib_dir(station: dict, mood: str) -> str:
    """Folder of a mood's files in a station's live library."""
    return station.get("moods", {}).get(mood, {}).get("dir") or mood
