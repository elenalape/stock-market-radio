// The public site's only server code. Static files are served by Cloudflare directly; requests under /api/
// go to the transmitter, a Python service (server/station.py) running in a container that wakes on demand
// and stops ten minutes after the last request.
import { DurableObject } from "cloudflare:workers";
import { previewFor } from "./previews.js";
import PREVIEWS from "../dist/link-previews.json";      // built from server/mood.py by scripts/build-site.sh

const PORT = 8080;
const IDLE_MS = 10 * 60 * 1000;
const PASS = ["STABILITY_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "MAX_CLIPS_PER_DAY", "LIVE_DELAY", "ALPACA_KEY_ID", "ALPACA_SECRET_KEY"];

export class Transmitter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.okUntil = 0;
    if (ctx.container?.running) void ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE_MS));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/diag") {              // why the transmitter is or isn't up. Names and states only, never values
      const c = this.ctx.container;
      return Response.json({
        container: c ? { running: c.running, images: Object.keys(c.images ?? {}) } : null,
        settings: Object.fromEntries(PASS.map(n => [n, Boolean(this.env[n])])),
        lastExit: this.lastExit ?? null, lastError: this.lastError ?? null, build: this.env.CF_VERSION_METADATA?.id ?? null,
      });
    }
    if (Date.now() > this.okUntil) {
      try {
        await (this.starting ??= this.ready().finally(() => { this.starting = undefined; }));
      } catch (e) {
        this.lastError = String(e?.message ?? e);
        return Response.json({ detail: "The transmitter could not be started.", reason: this.lastError, exit: this.lastExit ?? null }, { status: 503 });
      }
    }
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    try {
      return await this.ctx.container.getTcpPort(PORT).fetch(forwarded);
    } catch (e) {
      this.okUntil = 0;
      return Response.json({ detail: "The transmitter is restarting. Try again in a moment." }, { status: 503 });
    }
  }

  async ready() {
    const container = this.ctx.container;
    const build = this.env.CF_VERSION_METADATA?.id ?? "";
    if (container.running && build) {                           // a deploy does not restart a running container: do it here
      try {
        const r = await container.getTcpPort(PORT).fetch("http://container/api/health", { signal: AbortSignal.timeout(3000) });
        const h = await r.json();
        if (r.ok && h.build !== build) {
          await container.destroy();
          for (let i = 0; i < 50 && container.running; i++) await scheduler.wait(100);
        }
      } catch (e) { /* not answering: the wait below deals with it */ }
    }
    if (!container.running) {
      const env = { SA3_ENGINE: "api", BUILD_ID: build };
      for (const name of PASS) if (this.env[name]) env[name] = String(this.env[name]);
      this.lastExit = null;
      container.start({ image: container.images.base, instance: "standard-3", enableInternet: true, env });
      container.monitor().then(() => { this.lastExit = "exited cleanly"; }, e => { this.lastExit = `${e?.message ?? e} (exit code ${e?.exitCode ?? "?"})`; });
    }
    await container.setInactivityTimeout(IDLE_MS);
    const port = container.getTcpPort(PORT);
    for (let attempt = 0; attempt < 150; attempt++) {           // "running" only means start was requested
      let why = "";
      try {
        const r = await port.fetch("http://container/api/health", { signal: AbortSignal.timeout(1000) });
        await r.body?.cancel();
        if (r.ok) { this.okUntil = Date.now() + 30000; return; }
        why = `health answered ${r.status}`;
      } catch (e) { why = String(e?.message ?? e); }
      if (this.lastExit) throw new Error(`The container stopped while starting: ${this.lastExit}`);
      this.lastTry = why;
      await scheduler.wait(200);
    }
    throw new Error(`The transmitter did not answer within 3 minutes (last attempt: ${this.lastTry})`);
  }
}

// Live stock radio: recent trades and minute bars for one ticker, the same answer for every listener.
// The player works out the mood itself (web/app.js); this only keeps the market-data key off the page
// and, through the edge cache, turns any number of listeners into one upstream request every two seconds.
const NY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", weekday: "short", hour: "numeric", minute: "numeric", second: "numeric" });

async function market(request, env, ctx) {
  const url = new URL(request.url);
  const symbol = (url.searchParams.get("symbol") || "").toUpperCase();
  if (!/^[A-Z]{1,5}$/.test(symbol)) return Response.json({ detail: "Unknown ticker" }, { status: 400 });
  if (!env.ALPACA_KEY_ID || !env.ALPACA_SECRET_KEY) return Response.json({ detail: "Stock stations are not connected to a market data feed yet." }, { status: 503 });
  const asof = Number(url.searchParams.get("asof")) || 0;          // testing: answer as if it were this moment (ms)
  const cacheKey = new Request(`https://market.invalid/${symbol}/${asof ? Math.floor(asof / 2000) : "now"}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const now = asof || Date.now();
  const p = Object.fromEntries(NY.formatToParts(now).map(x => [x.type, x.value]));
  const sinceMidnight = (+p.hour * 60 + +p.minute) * 60 + +p.second;
  const sessionStart = Math.floor((now - (sinceMidnight - 570 * 60) * 1000) / 60000) * 60000;      // 09:30 New York today
  let open = !["Sat", "Sun"].includes(p.weekday) && sinceMidnight >= 570 * 60 && sinceMidnight < 960 * 60, nextOpen = null;
  const head = { "APCA-API-KEY-ID": env.ALPACA_KEY_ID, "APCA-API-SECRET-KEY": env.ALPACA_SECRET_KEY };
  const get = async (u, q) => {
    const r = await fetch(`${u}?${new URLSearchParams(q)}`, { headers: head });
    if (!r.ok) throw new Error(`the market data feed answered ${r.status}`);
    return r.json();
  };
  const iso = ms => new Date(ms).toISOString(), base = `https://data.alpaca.markets/v2/stocks/${symbol}`;
  try {
    if (!asof) {                                                   // the exchange calendar knows about holidays and half days
      const c = await get("https://paper-api.alpaca.markets/v2/clock", {});
      open = c.is_open; nextOpen = Date.parse(c.next_open);
    }
    let minutes = [], seconds = [];
    if (open) {
      const [mb, tr] = await Promise.all([
        get(`${base}/bars`, { feed: "iex", timeframe: "1Min", start: iso(now - 6 * 864e5), end: iso(now), sort: "desc", limit: "420" }),
        get(`${base}/trades`, { feed: "iex", start: iso(now - 9 * 60000), end: iso(now), sort: "asc", limit: "10000" }),
      ]);
      minutes = (mb.bars || []).reverse().map(b => [Date.parse(b.t), b.o, b.h, b.l, b.c, b.v]).filter(b => b[0] + 60000 <= now);      // closed minutes only
      for (const t of tr.trades || []) {                           // trades -> one-second candles
        const at = Math.floor(Date.parse(t.t) / 1000) * 1000, last = seconds[seconds.length - 1];
        if (last && last[0] === at) { last[2] = Math.max(last[2], t.p); last[3] = Math.min(last[3], t.p); last[4] = t.p; last[5] += t.s; }
        else seconds.push([at, t.p, t.p, t.p, t.p, t.s]);
      }
    }
    const res = Response.json({ symbol, now, open, nextOpen, sessionStart, minutes, seconds }, { headers: { "cache-control": "public, max-age=2" } });
    ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
    return res;
  } catch (e) {
    return Response.json({ detail: `Stock stations are off air: ${e.message}.` }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}

// A station or replay address is the same page as the front door, but a shared link to it should say what it is.
// Crawlers that draw link previews don't run JavaScript, so the title, description and picture are written into the HTML here.
async function page(request, env, pathname) {
  const res = await env.ASSETS.fetch(request);
  const p = previewFor(pathname, PREVIEWS, new Date().toISOString().slice(0, 10));
  if (!p || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  const content = v => ({ element(e) { e.setAttribute("content", v.replace(/&/g, "&amp;")); } });      // setAttribute escapes quotes but not "&" (S&P 500)
  return new HTMLRewriter()
    .on("title", { element(e) { e.setInnerContent(p.title); } })
    .on('meta[property="og:title"], meta[name="twitter:title"]', content(p.title))
    .on('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]', content(p.description))
    .on('meta[property="og:url"]', content(p.url))
    .on('meta[property="og:image"], meta[name="twitter:image"]', content(p.image))
    .on('meta[property="og:image:alt"]', content(p.alt))
    .on('link[rel="canonical"]', { element(e) { e.setAttribute("href", p.url); } })
    .transform(res);
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/live/") || pathname.startsWith("/replay/")) return page(request, env, pathname);
    if (pathname === "/api/market" && request.method === "GET") return market(request, env, ctx);
    if (pathname === "/api/config") return Response.json({ api: true }, { headers: { "cache-control": "no-store" } });
    if (pathname.startsWith("/api/")) {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      try {
        return await env.TRANSMITTER.getByName("main").fetch(request);
      } catch (e) {
        return Response.json({ detail: "The transmitter could not be started.", reason: String(e?.message ?? e) }, { status: 503 });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
