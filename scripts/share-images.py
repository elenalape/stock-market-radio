"""Draws the pictures a shared link shows (1200x630 PNG), from the stations and storied sessions in server/mood.py:

    web/og.png                          the front door: the player, tuned to NVDA
    web/og/live-{sym}.png               a station, live
    web/og/replay-{sym}.png             a station's replay of an ordinary day
    web/og/replay-{sym}-{date}.png      a storied session

worker/previews.js picks one for each address. The pictures are committed, because drawing them needs a Mac:
they use the system fonts and Chrome draws them. Run this again after adding a station or a session:

    python scripts/share-images.py          (pngquant, if installed, makes the files about a third the size)

The charts are decoration, not data: each is a made-up day in the moods the label names.
"""
import math, random, shutil, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from server.mood import STATIONS, SESSIONS      # noqa: E402

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
W, H = 1200, 630
C = dict(bg="#100e0c", panel="#181512", line="#2f2922", text="#f0e7d8", muted="#a3978a", dim="#6d6358", amber="#ffb23e", up="#5fcf9a", down="#ff6b5e")
MOOD = dict(breakout="#ffb23e", climb="#7ed9a4", drift="#93a5b8", chop="#b693ff", bleed="#6aa6e8", selloff="#ff5a4d")
LAB = dict(breakout="BREAKOUT", climb="STEADY CLIMB", drift="DRIFT", chop="CHOP", bleed="SLOW BLEED", selloff="SELL-OFF")
MOVE = dict(breakout=(.9, .4), climb=(.4, .3), drift=(0, .3), chop=(0, .95), bleed=(-.35, .3), selloff=(-1.35, .6))      # drift and noise per candle
MONO = '"SF Mono", ui-monospace, Menlo, Consolas, monospace'
SERIF = '"Iowan Old Style", Palatino, Georgia, serif'
SANS = '-apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif'
DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

# How a storied day went, and the colour of its name. A session that isn't listed gets an invented day in amber.
STORY = {
    ("BTC", "2022-11-08"): ("selloff", [("drift", 10), ("bleed", 9), ("selloff", 16), ("chop", 9), ("selloff", 11), ("bleed", 13)]),
    ("NVDA", "2026-11-20"): ("selloff", [("drift", 9), ("selloff", 17), ("chop", 8), ("bleed", 12), ("selloff", 10), ("climb", 12)]),
    ("ETH", "2022-09-15"): ("breakout", [("climb", 11), ("chop", 12), ("drift", 8), ("bleed", 14), ("selloff", 12), ("chop", 11)]),
}


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;")


def text(x, y, s, font, size, fill, weight=None, italic=False, spacing=None, anchor=None):
    a = f' font-weight="{weight}"' if weight else ""
    a += ' font-style="italic"' if italic else ""
    a += f' letter-spacing="{spacing}"' if spacing else ""
    a += f' text-anchor="{anchor}"' if anchor else ""
    return f"<text x=\"{x}\" y=\"{y}\" font-family='{font}' font-size=\"{size}\" fill=\"{fill}\"{a}>{esc(s)}</text>"


def dial_order(sym=None):
    """The dial as the page lays it out (dialOrder in web/app.js): while the market is open, unless the station is Solana."""
    coins = [t for t in STATIONS if STATIONS[t]["kind"] == "crypto"]
    stocks = ["QQQ", "SPY"] + [t for t in STATIONS if STATIONS[t]["kind"] != "crypto" and t not in ("QQQ", "SPY")]
    keys = coins + stocks if sym == "SOL" else stocks[:2] + ["BTC"] + stocks[2:] + [t for t in coins if t not in ("BTC", "SOL")]
    return [(t, f"{88.1 + round(i * 19.8 / (len(keys) - 1) / .2) * .2:.1f}") for i, t in enumerate(keys)]


def head(tag):
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}">',
         '<defs><linearGradient id="dial" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#261d12"/><stop offset="1" stop-color="#17130f"/></linearGradient>'
         '<radialGradient id="glow" cx="50%" cy="0%" r="70%"><stop offset="0" stop-color="#ffb23e" stop-opacity=".16"/><stop offset="1" stop-color="#ffb23e" stop-opacity="0"/></radialGradient>'
         '<filter id="blur"><feGaussianBlur stdDeviation="5"/></filter></defs>',
         f'<rect width="{W}" height="{H}" fill="{C["bg"]}"/>']
    bx, by = 44, 58
    for i, h in enumerate([20, 38, 14, 32, 18]):
        o.append(f'<rect x="{bx + i * 9}" y="{by - h / 2}" width="4" height="{h}" rx="2" fill="{C["amber"]}"/>')
    o.append(text(bx + 62, by + 12, "STONKS FM", SANS, 36, C["text"], weight=800, spacing=7))
    o.append(text(bx + 368, by + 11, "Radio that plays the market.", SERIF, 25, C["muted"], italic=True))
    if tag == "LIVE":
        o.append(f'<circle cx="{W - 136}" cy="{by}" r="7" fill="{C["down"]}"/>' + text(W - 120, by + 8, "LIVE", SANS, 21, C["text"], weight=700, spacing=3))
    else:
        o.append(text(W - 44, by + 8, tag, SANS, 21, C["muted"], weight=700, spacing=3, anchor="end"))
    return o


def dial(o, on, keys, dy=96, dh=92):
    dx, dw = 40, W - 80
    o.append(f'<rect x="{dx}" y="{dy}" width="{dw}" height="{dh}" rx="14" fill="url(#dial)" stroke="{C["line"]}"/><rect x="{dx}" y="{dy}" width="{dw}" height="{dh}" rx="14" fill="url(#glow)"/>')
    for i in range(0, dw - 20, 10):
        big = i % 50 == 0
        o.append(f'<rect x="{dx + 10 + i}" y="{dy + 1}" width="1" height="{16 if big else 9}" fill="{C["text"]}" opacity="{.45 if big else .26}"/>')
    for i, (t, f) in enumerate(keys):
        x, a = dx + (i + .5) / len(keys) * dw, t == on
        o.append(text(x, dy + 38, f, MONO, 13, C["amber"] if a else C["dim"], anchor="middle"))
        o.append(text(x, dy + 70, t, MONO, 26, C["amber"] if a else C["muted"], weight=700, spacing=1.5, anchor="middle"))
        if a:
            o.append(f'<rect x="{x - 3}" y="{dy}" width="6" height="{dh}" fill="{C["amber"]}" opacity=".5" filter="url(#blur)"/><rect x="{x - 1}" y="{dy}" width="2.5" height="{dh}" fill="{C["amber"]}"/><path d="M{x - 6} {dy} h12 l-6 7z" fill="{C["amber"]}"/>')


def invented(seed, n):
    """A day nobody had: n stretches of mood, no two alike in a row."""
    r, out = random.Random(seed), []
    for _ in range(n):
        out.append((r.choice([m for m in MOOD if not out or m != out[-1][0]]), r.randint(8, 16)))
    return out


def chart(o, segs, x0, y0, x1, y1, seed, play=None, labels=True, grid=False):
    """Candles under bands that name the mood. With `play`, the candles after it are still to come. Returns the playhead's x and the price's y."""
    r, p, cs = random.Random(seed), 100, []
    for m, n in segs:
        dr, vol = MOVE[m]
        for _ in range(n):
            op = p
            cl = op + dr + r.gauss(0, vol)
            cs.append((op, max(op, cl) + abs(r.gauss(0, vol * .5)), min(op, cl) - abs(r.gauss(0, vol * .5)), cl))
            p = cl
    N = len(cs)
    cw, lo, hi, top = (x1 - x0) / N, min(c[2] for c in cs), max(c[1] for c in cs), y0 + (40 if labels else 14)
    Y = lambda v: y1 - (v - lo) / (hi - lo) * (y1 - top)      # noqa: E731
    last = N - 1 if play is None else play
    px, i = x0 + (last + 1) * cw, 0
    for m, n in segs:
        a = x0 + i * cw
        b = min(a + n * cw - 3, px) if play is not None else a + n * cw - 3
        if b > a:
            o.append(f'<rect x="{a:.1f}" y="{y0}" width="{b - a:.1f}" height="4" rx="2" fill="{MOOD[m]}"/><rect x="{a:.1f}" y="{y0 + 8}" width="{b - a:.1f}" height="{y1 - y0 - 8}" fill="{MOOD[m]}" opacity=".075"/>')
            if labels and b - a > len(LAB[m]) * 10 + 12:
                o.append(text(f"{a + 8:.1f}", y0 + 27, LAB[m], MONO, 13.5, MOOD[m], weight=700, spacing=1))
        i += n
    if grid:
        for k in range(4):
            o.append(f'<rect x="{x0}" y="{top + k * (y1 - top) / 3:.1f}" width="{x1 - x0}" height="1" fill="{C["line"]}" opacity=".7"/>')
    for i, (op, h, l, cl) in enumerate(cs):
        x, col = x0 + i * cw + cw / 2, C["up"] if cl >= op else C["down"]
        o.append(f'<g opacity="{.28 if i > last else 1}"><rect x="{x - .8:.1f}" y="{Y(h):.1f}" width="1.6" height="{Y(l) - Y(h):.1f}" fill="{col}"/>'
                 f'<rect x="{x - cw * .33:.1f}" y="{min(Y(op), Y(cl)):.1f}" width="{cw * .66:.1f}" height="{max(2.5, abs(Y(op) - Y(cl))):.1f}" rx="1.5" fill="{col}"/></g>')
    return px, Y(cs[last][3])


def bars(o, x, y, w, n, hmax, col):
    for i in range(n):
        h = 8 + hmax * abs(math.sin(i * .55) + .6 * math.sin(i * 1.7 + 1)) / 1.6 * (1 - .45 * i / n)
        o.append(f'<rect x="{x + i * w / n:.1f}" y="{y - h / 2:.1f}" width="{w / n * .55:.1f}" height="{h:.1f}" rx="{w / n * .27:.1f}" fill="{col}" opacity="{1 - .5 * i / n:.2f}"/>')


def panel(o, x, y, w, h):
    o.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="14" fill="{C["panel"]}" stroke="{C["line"]}"/>')


def home():
    """The player itself, tuned to NVDA on a day that sold off and then broke out."""
    o = head("LIVE")
    dial(o, "NVDA", dial_order())
    freq = dict(dial_order())["NVDA"]
    panel(o, 40, 208, 760, 382)
    o += [text(64, 252, "NVDA", MONO, 28, C["text"], weight=700), text(152, 253, "138.42", MONO, 32, C["text"]), text(290, 251, "+2.31%", MONO, 19, C["up"])]
    px, py = chart(o, [("drift", 13), ("selloff", 11), ("chop", 8), ("breakout", 24)], 60, 274, 780, 556, "home", play=47, grid=True)
    o.append(f'<rect x="{px - 2:.1f}" y="274" width="6" height="290" fill="{C["amber"]}" opacity=".45" filter="url(#blur)"/><rect x="{px:.1f}" y="274" width="2" height="290" fill="{C["amber"]}"/>')
    o.append(f'<rect x="60" y="{py:.1f}" width="676" height="1" fill="{C["amber"]}" opacity=".45"/>')
    o.append(f'<rect x="736" y="{py - 13:.1f}" width="62" height="26" rx="6" fill="{C["amber"]}"/>' + text(767, f"{py + 5:.1f}", "138.42", MONO, 14, "#1a1206", weight=700, anchor="middle"))
    o.append(f'<rect x="{px - 25:.1f}" y="562" width="52" height="22" rx="6" fill="{C["amber"]}"/>' + text(f"{px + 1:.1f}", 578, "14:07", MONO, 13, "#1a1206", weight=700, anchor="middle"))
    panel(o, 820, 208, 340, 382)
    o.append(f'<circle cx="850" cy="244" r="5" fill="{C["amber"]}"/>' + text(864, 249, "ON AIR", SANS, 14, C["text"], weight=700, spacing=2.5))
    o.append(text(1136, 249, f"NVDA {freq} · TRANCE", SANS, 13, C["dim"], spacing=1.8, anchor="end"))
    o.append(text(842, 326, "Breakout", SERIF, 70, C["amber"], italic=True))
    o.append(text(846, 358, "136 BPM · euphoric trance", SANS, 17, C["muted"]))
    bars(o, 846, 416, 288, 38, 44, C["amber"])
    o.append(f'<rect x="842" y="464" width="296" height="104" rx="10" fill="#0e0c0a" stroke="{C["line"]}"/>')
    for i, (line, col) in enumerate([("Genre: Trance, Progressive House.", C["muted"]), ("euphoric and triumphant, soaring", C["amber"]),
                                     ("lead melody, driving drums,", C["amber"]), ("bright major key, 136 BPM", C["amber"])]):
        o.append(text(858, 492 + i * 21, line, MONO, 14, col))
    return o


def lower(flavor):
    return flavor if flavor[:2].isupper() else flavor[0].lower() + flavor[1:]      # "UK garage" stays; "Jazz & soul" -> "jazz & soul"


def live(sym):
    st = STATIONS[sym]
    o = head("LIVE")
    dial(o, sym, dial_order(sym))
    size = 170 if len(sym) <= 3 else 150
    x = 44 + len(sym) * size * .62 + 40
    o.append(text(44, 372, sym, MONO, size, C["amber"], weight=700, spacing=4))
    o.append(text(x, 300, f"{st['name']} radio", SANS, 34, C["text"]))
    o.append(text(x, 350, f"{st['flavor']} that follows the price,", SERIF, 34, C["muted"], italic=True))
    o.append(text(x, 392, "live, right now." if st["kind"] == "crypto" else "live while the market is open.", SERIF, 34, C["muted"], italic=True))
    panel(o, 40, 430, W - 80, 160)
    segs = invented(f"{sym}-live", 3) + [("breakout", 17)]
    chart(o, segs, 60, 448, W - 60, 576, f"{sym}-live")
    return o


def replay(sym, ses=None):
    st = STATIONS[sym]
    o = head("REPLAY")
    x = 44 + len(sym) * 120 * .62 + 36
    o.append(text(44, 232, sym, MONO, 120, C["text"], weight=700, spacing=3))
    if ses:
        y, m, d = map(int, ses["date"].split("-"))
        import datetime
        mood, segs = STORY.get((sym, ses["date"]), ("breakout", invented(f"{sym}-{ses['date']}", 6)))
        o.append(text(x, 188, ses["label"], SERIF, 62, MOOD[mood], italic=True))
        o.append(text(x + 4, 234, f"{DAYS[datetime.date(y, m, d).weekday()]} {d} {MONTHS[m - 1]} {y} · hear the day as music", SANS, 26, C["muted"]))
        seed = f"{sym}-{ses['date']}"
    else:
        segs, seed = invented(f"{sym}-replay", 6), f"{sym}-replay"
        o.append(text(x, 188, "Hear the day as music", SERIF, 62, C["amber"], italic=True))
        o.append(text(x + 4, 234, f"{st['name']}'s price, replayed in {lower(st['flavor'])}", SANS, 26, C["muted"]))
    panel(o, 40, 270, W - 80, 320)
    chart(o, segs, 60, 290, W - 60, 572, seed)
    return o


def main():
    if not Path(CHROME).exists():
        sys.exit("Drawing the share images needs Google Chrome on a Mac (the pictures use the system fonts).")
    cards = {"og.png": home()}
    for sym in STATIONS:
        cards[f"og/live-{sym.lower()}.png"] = live(sym)
        cards[f"og/replay-{sym.lower()}.png"] = replay(sym)
    for s in SESSIONS:
        cards[f"og/replay-{s['t'].lower()}-{s['date']}.png"] = replay(s["t"], s)
    shutil.rmtree(ROOT / "web/og", ignore_errors=True)      # a station or session that is gone takes its picture with it
    (ROOT / "web/og").mkdir()
    with tempfile.TemporaryDirectory() as tmp:
        for name, o in cards.items():
            svg, png = Path(tmp) / "card.svg", ROOT / "web" / name
            svg.write_text("\n".join(o + ["</svg>"]), encoding="utf-8")
            subprocess.run([CHROME, "--headless", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=1", f"--window-size={W},{H}",
                            f"--screenshot={png}", svg.as_uri()], check=True, capture_output=True)
            if shutil.which("pngquant"):
                subprocess.run(["pngquant", "--force", "--skip-if-larger", "--strip", "--output", str(png), "256", str(png)])
            print(f"{name}  {png.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
