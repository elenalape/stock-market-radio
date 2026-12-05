"""Minute candles from free, key-less public endpoints.

Crypto  -> Binance public market-data API (real-time, history back to 2017).
Stocks  -> Yahoo Finance chart endpoint (unofficial; 1-minute bars for roughly the last 30 days).

A candle is a list: [t_ms, open, high, low, close, volume].
"""
from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

CACHE = Path(__file__).resolve().parent.parent / "cache" / "candles"
CACHE.mkdir(parents=True, exist_ok=True)
KEPT = CACHE.parent.parent / "data" / "candles"      # sessions saved for good (not in git): the free stock source forgets after ~30 days

BINANCE = "https://data-api.binance.vision/api/v3/klines"
YAHOO = "https://query1.finance.yahoo.com/v8/finance/chart/"
UA = {"User-Agent": "Mozilla/5.0 (market-radio)"}
NY = ZoneInfo("America/New_York")

_client: httpx.AsyncClient | None = None
_live_cache: dict[str, tuple[float, list]] = {}
_live_lock = asyncio.Lock()


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=15, headers=UA)
    return _client


class MarketError(Exception):
    pass


# ------------------------------------------------------------------ crypto
async def _binance(pair: str, start_ms: int, end_ms: int) -> list:
    out, cur = [], start_ms
    while cur < end_ms:
        r = await client().get(BINANCE, params={"symbol": pair, "interval": "1m", "startTime": cur,
                                                "endTime": end_ms - 1, "limit": 1000})
        if r.status_code != 200:
            raise MarketError(f"Binance returned {r.status_code} for {pair}")
        rows = r.json()
        if not rows:
            break
        out += [[k[0], float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5])] for k in rows]
        cur = rows[-1][0] + 60_000
        if len(rows) < 1000:
            break
    return out


async def crypto_day(pair: str, date: str) -> list:
    """All 1-minute candles of one UTC day (up to 'now' if the day is today)."""
    day = datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    start, end = int(day.timestamp() * 1000), int((day + timedelta(days=1)).timestamp() * 1000)
    now = int(time.time() * 1000)
    complete = end <= now - 120_000
    f = CACHE / f"{pair}_{date}.json"
    if complete and f.exists():
        return json.loads(f.read_text())
    rows = await _binance(pair, start, min(end, now))
    if rows and rows[-1][0] + 60_000 > now:      # drop the still-forming candle from replays
        rows = rows[:-1]
    if not rows:
        raise MarketError(f"No {pair} candles for {date}")
    if complete:
        f.write_text(json.dumps(rows))
    return rows


async def crypto_live(pair: str, minutes: int = 360) -> list:
    """The last `minutes` candles including the one still forming. Upstream is polled at most every 2 s."""
    async with _live_lock:
        hit = _live_cache.get(pair)
        if hit and time.time() - hit[0] < 2:
            return hit[1]
        now = int(time.time() * 1000)
        rows = await _binance(pair, now - minutes * 60_000, now + 60_000)
        if not rows:
            raise MarketError(f"No live candles for {pair}")
        _live_cache[pair] = (time.time(), rows)
        return rows


# ------------------------------------------------------------------ stocks
async def stock_day(ticker: str, date: str) -> list:
    """Regular-session 1-minute candles (09:30-16:00 New York) for one date."""
    f = CACHE / f"{ticker}_{date}.json"
    for g in (KEPT / f.name, f):
        if g.exists():
            return json.loads(g.read_text())
    day = datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=NY)
    open_, close = day.replace(hour=9, minute=30), day.replace(hour=16, minute=0)
    r = await client().get(YAHOO + ticker, params={"interval": "1m", "period1": int(open_.timestamp()),
                                                   "period2": int(close.timestamp()), "includePrePost": "false"})
    if r.status_code != 200:
        raise MarketError(f"No minute data for {ticker} on {date} (the free source only keeps about the last 30 days)")
    try:
        res = r.json()["chart"]["result"][0]
        ts, q = res["timestamp"], res["indicators"]["quote"][0]
    except (KeyError, TypeError, IndexError):
        raise MarketError(f"{ticker} did not trade on {date}, or the date is outside the free source's range")
    rows, last = [], None
    for i, t in enumerate(ts):
        o, h, l, c, v = (q[k][i] for k in ("open", "high", "low", "close", "volume"))
        if c is None:                       # Yahoo leaves gaps as nulls; carry the last price forward
            if last is None:
                continue
            o = h = l = c = last
            v = 0
        if not (open_.timestamp() <= t < close.timestamp()):
            continue
        rows.append([t * 1000, o, h, l, c, float(v or 0)])
        last = c
    if len(rows) < 30:
        raise MarketError(f"{ticker} has no regular session on {date}")
    if close.timestamp() < time.time() - 600:
        f.write_text(json.dumps(rows))
    return rows
