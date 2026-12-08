// What a shared link says about itself. Link-preview crawlers don't run the page's JavaScript, so the Worker
// writes these into the HTML for /live/{sym} and /replay/{sym}/{yyyy-mm-dd} (see page() in worker/index.js).
// `data` is dist/link-previews.json, built from server/mood.py by scripts/link-previews.js.
// The tab title is also kept up to date in the page as the listener retunes: pageTitle() in web/app.js uses the same wording.
const SITE = "https://stonksfm.com";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MOVES = "Rallies soar, sell-offs pound, quiet stretches drift.";

// Returns { title, description, url }, or null when the address should keep the page's generic tags:
// the front door, unknown stations, dates that don't exist or haven't happened, weekends on stock stations.
export function previewFor(pathname, data, today) {
  const m = pathname.match(/^\/(live|replay)\/([A-Za-z]{1,6})(?:\/(\d{4})-(\d{2})-(\d{2}))?\/?$/);
  if (!m) return null;
  const [, kind, raw, y, mo, d] = m, sym = raw.toUpperCase(), st = data.stations[sym];
  if (!st || (kind === "live") !== (y === undefined)) return null;
  const flavor = st.flavor[0].toLowerCase() + st.flavor.slice(1);          // "Jazz & soul" -> "jazz & soul"; "UK garage" stays

  if (kind === "live") return {
    url: `${SITE}/live/${sym.toLowerCase()}`,
    title: `${sym} · Live · Stonks FM`,
    description: st.kind === "crypto"
      ? `${st.name} radio, live: ${keepCaps(st.flavor, flavor)} that follows the price of ${sym} as it moves right now. ${MOVES}`
      : `${st.name} radio, live while the US market is open: ${keepCaps(st.flavor, flavor)} that follows the price of ${sym} as it moves. ${MOVES}`,
  };

  const date = `${y}-${mo}-${d}`, at = new Date(`${date}T12:00:00Z`);
  if (isNaN(at) || at.toISOString().slice(0, 10) !== date || date > today) return null;      // 2026-02-30 is not a day
  const wd = at.getUTCDay();
  if (st.kind !== "crypto" && (wd === 0 || wd === 6)) return null;                             // no session to replay
  const day = `${+d} ${MONTHS[+mo - 1]} ${y}`, ses = data.sessions.find(s => s.t === sym && s.date === date);
  const what = `${st.name}'s ${day} as music`, how = `A replay of the day's price in ${keepCaps(st.flavor, flavor)}. ${MOVES}`;
  return {
    url: `${SITE}/replay/${sym.toLowerCase()}/${date}`,
    title: `${sym}${ses ? ` · ${ses.label}` : " replay"} · ${DAYS[wd]} ${day} · Stonks FM`,
    description: ses ? `${ses.label}: hear ${what}. ${how}` : `Hear ${what}. ${how}`,
  };
}

const keepCaps = (flavor, lowered) => /^[A-Z]{2}/.test(flavor) ? flavor : lowered;
