// Writes dist/link-previews.json: the station names and storied sessions the Worker needs to describe a shared
// link (worker/previews.js). They are read out of server/mood.py, the one place they are defined, so nothing is
// typed twice. Run by scripts/build-site.sh; needs only Node.
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "server/mood.py"), "utf8");

const block = (open, close) => {
  const a = src.indexOf(open), b = src.indexOf(close, a);
  if (a < 0 || b < 0) throw new Error(`server/mood.py: could not find ${open.trim()}`);
  return src.slice(a + open.length, b);
};
const field = (line, key) => {                                   // "key": "value" in a Python dict literal written on one line
  const m = line.match(new RegExp(`"${key}":\\s*("(?:[^"\\\\]|\\\\.)*")`));
  if (!m) throw new Error(`server/mood.py: no "${key}" in: ${line.trim()}`);
  return JSON.parse(m[1]);                                        // these literals use only escapes JSON shares (−)
};

const stations = {};
for (const m of block("\nSTATIONS = {", "\n}").matchAll(/^\s+"([A-Z]{1,6})":\s*\{.*$/gm))
  stations[m[1]] = { name: field(m[0], "name"), kind: field(m[0], "kind"), flavor: field(m[0], "flavor") };
const sessions = [];
for (const m of block("\nSESSIONS = [", "\n]").matchAll(/^\s+\{.*$/gm))                // commented-out sessions start with #
  sessions.push({ t: field(m[0], "t"), date: field(m[0], "date"), label: field(m[0], "label") });

if (!Object.keys(stations).length || !sessions.length) throw new Error("server/mood.py: found no stations or no sessions");
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist/link-previews.json"), JSON.stringify({ stations, sessions }, null, 1) + "\n");
console.log(`[site] link previews: ${Object.keys(stations).join(", ")}; ${sessions.length} storied sessions`);
