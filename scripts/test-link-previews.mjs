// Checks the link-preview wording (worker/previews.js) against the stations and sessions in server/mood.py.
//   node scripts/link-previews.js && node scripts/test-link-previews.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { previewFor } from "../worker/previews.js";

const data = JSON.parse(readFileSync(new URL("../dist/link-previews.json", import.meta.url)));
const TODAY = "2026-12-08", at = p => previewFor(p, data, TODAY);

assert.deepEqual(Object.keys(data.stations), ["BTC", "ETH", "SOL", "SPY", "QQQ", "NVDA", "TSLA", "AAPL", "META", "AMD", "PLTR", "GME"]);
assert.equal(at("/live/eth").title, "ETH · Live · Stonks FM");
assert.equal(at("/live/eth").url, "https://stonksfm.com/live/eth");
assert.match(at("/live/eth").description, /^Ethereum radio, live: synthwave that follows the price of ETH/);
assert.equal(at("/live/BTC/").url, "https://stonksfm.com/live/btc");
assert.match(at("/live/nvda").description, /while the US market is open/);
assert.match(at("/live/sol").description, /UK garage/);
assert.equal(at("/replay/nvda/2026-11-20").title, "NVDA · The −14% Friday · Fri 20 November 2026 · Stonks FM");
assert.match(at("/replay/nvda/2026-11-20").description, /^The −14% Friday: hear Nvidia's 20 November 2026 as music\./);
assert.equal(at("/replay/btc/2022-11-08").title, "BTC · FTX collapse · Tue 8 November 2022 · Stonks FM");
assert.equal(at("/replay/eth/2022-09-15").title, "ETH · The Merge · Thu 15 September 2022 · Stonks FM");
assert.equal(at("/replay/spy/2026-12-03").title, "SPY replay · Thu 3 December 2026 · Stonks FM");
assert.match(at("/replay/spy/2026-12-03").description, /^Hear S&P 500's 3 December 2026 as music\./);
assert.equal(at("/replay/btc/2026-12-08").title, "BTC replay · Tue 8 December 2026 · Stonks FM");      // today is allowed
assert.ok(at("/replay/btc/2026-12-05"));                                                               // crypto plays at weekends

for (const p of ["/", "/live", "/live/", "/live/doge", "/live/eth/2026-11-20", "/live/eth/extra", "/replay/nvda", "/replay/nvda/",
  "/replay/nvda/2026-12-09", "/replay/nvda/2026-02-30", "/replay/nvda/2026-13-01", "/replay/nvda/20261120", "/replay/nvda/2026-12-05",
  "/replay/doge/2026-11-20", "/replay/nvda/2026-11-20/x", "/about", "/web/app.js"])
  assert.equal(at(p), null, p);
console.log("link previews: ok");
