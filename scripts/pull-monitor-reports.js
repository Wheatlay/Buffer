/* node scripts/pull-monitor-reports.js [file] : fetches what Buffer's users confirmed (services/monitor-reports) and adds it to
   monitors-db/confirmed.json. Anybody can write to that service, so a setting counts only when it was said at least twice, on
   two different days, about a code Buffer knows. Names for unnamed values are only printed: a person decides. */
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const at = (p) => path.join(__dirname, "..", p), read = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));

/** Adds the reports that count to `have`; returns the names to look at. */
function merge(data, have, sets) {
  const known = (pnp, code) => sets.some((s) => (!s.makers || s.makers.some((m) => pnp.startsWith(m))) && code.startsWith(s.prefix || "") && s.items[code.slice((s.prefix || "").length)]);
  const names = [];
  for (const r of data.reports) {
    if (!/^[A-Z]{3}[0-9A-F]{4}$/.test(r.pnp) || !/^([0-9A-F]{2}){1,4}$/.test(r.code) || !(r.n >= 2 && r.days >= 2) || !known(r.pnp, r.code)) continue;
    if (r.value) names.push(`${r.pnp} ${r.code} ${String(r.value).slice(0, 4)} = ${JSON.stringify(String(r.name).slice(0, 24))} (${r.n}x)`);
    else have[r.pnp] = [...new Set([...(have[r.pnp] || []), r.code])].sort();
  }
  return names;
}
module.exports = { merge };

if (require.main === module) (async () => {
  const base = fs.readFileSync(at("monitors-db/service.txt"), "utf8").trim();
  if (!base && !process.argv[2]) return console.log("no service yet (monitors-db/service.txt is empty)");
  const data = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], "utf8")) : await (async () => { const r = await fetch(base + "/v1/export"); if (!r.ok) throw new Error("the service answered " + r.status); return r.json(); })();
  const have = read("monitors-db/confirmed.json"), before = JSON.stringify(have), names = merge(data, have, read("crates/ml-monitors/data/db.json").sets);
  if (JSON.stringify(have) !== before) {
    fs.writeFileSync(at("monitors-db/confirmed.json"), JSON.stringify(Object.fromEntries(Object.entries(have).sort()), null, 1) + "\n");
    execFileSync(process.execPath, [at("scripts/build-monitor-db.js")], { stdio: "inherit" });
  } else console.log("nothing new");
  if (names.length) console.log("names people gave (add good ones to monitors-db/codesets by hand):\n  " + names.join("\n  "));
})().catch((e) => { console.error(e.message); process.exit(1); });
