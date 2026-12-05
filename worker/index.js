// The public site's only server code. Static files are served by Cloudflare directly; requests under /api/
// go to the transmitter, a Python service (server/station.py) running in a container that wakes on demand
// and stops ten minutes after the last request.
import { DurableObject } from "cloudflare:workers";

const PORT = 8080;
const IDLE_MS = 10 * 60 * 1000;
const PASS = ["STABILITY_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "MAX_CLIPS_PER_DAY", "LIVE_DELAY"];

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
      container.start({ image: container.images.base, instance: "standard-1", enableInternet: true, env });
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

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/config") return Response.json({ api: true }, { headers: { "cache-control": "no-store" } });
    if (pathname === "/api/diag/names") {            // which settings the Worker itself can see (names only)
      return Response.json({ names: Object.keys(env).sort() }, { headers: { "cache-control": "no-store" } });
    }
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
