/* node scripts/pull-hardware-reports.js [file] : fetches which parts work with Buffer (services/monitor-reports, /v1/hardware), adds it to
   hardware-db/known.json and writes HARDWARE.md. Anybody can write to that service, so a line counts only when it was said at least
   twice, on two different days; a person merges the result. Without an open service it only writes HARDWARE.md again. */
const fs = require("fs"), path = require("path"), at = (p) => path.join(__dirname, "..", p), read = (p) => JSON.parse(fs.readFileSync(at(p), "utf8"));
const KINDS = {
  cpu: ["Processors", { load: "Load", temperature: "Temperature", power: "Power", limits: "Limits", timings: "Memory timings", fabric: "Infinity Fabric", tuning: "OC" }],
  gpu: ["Graphics cards", { load: "Load", temperature: "Temperature", power: "Power", tuning: "OC" }],
  board: ["Motherboards", { fans: "Fan speeds", control: "Fan control" }], chip: ["Fan chips", { fans: "Fan speeds", control: "Fan control" }],
  stick: ["Memory sticks", { chips: "Memory chips" }], drive: ["Drives", { health: "Health" }], light: ["Lights", { colors: "Colours" }],
};
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Adds the lines that count to `known`; where people disagree, the many win. */
function count(rows, known) {
  const best = new Map();
  for (const r of rows) {
    if (!has(KINDS, r.kind) || !has(KINDS[r.kind][1], r.what) || !/^[A-Za-z0-9][A-Za-z0-9 ._()+\/#-]{1,63}$/.test(r.name) || !(r.n >= 2 && r.days >= 2)) continue;
    const k = [r.kind, r.name, r.what].join("|"), b = best.get(k);
    if (!b || r.n > b.n) best.set(k, r);
  }
  for (const r of best.values()) ((known[r.kind] ??= {})[r.name] ??= {})[r.what] = !!r.ok;
  return known;
}

function table(known) {
  let s = "# Known hardware\n\nWhat Buffer can read and set, by part. From people who shared it (Settings, About) and from our own PCs. A part that is not here may\nwork just as well: nobody has told us yet. ✓ works, – does not, empty = not known.\n";
  for (const [kind, [title, whats]] of Object.entries(KINDS)) {
    const list = Object.entries(known[kind] || {}).sort((a, b) => a[0].localeCompare(b[0])); if (!list.length) continue;
    s += `\n## ${title}\n\n| Model | ${Object.values(whats).join(" | ")} |\n|---|${Object.keys(whats).map(() => ":-:").join("|")}|\n`;
    for (const [name, w] of list) s += `| ${name} | ${Object.keys(whats).map((k) => (k in w ? (w[k] ? "✓" : "–") : "")).join(" | ")} |\n`;
  }
  return s;
}
module.exports = { count, table };

if (require.main === module) (async () => {
  const known = read("hardware-db/known.json"), base = fs.readFileSync(at("monitors-db/service.txt"), "utf8").trim();
  if (process.argv[2]) count(JSON.parse(fs.readFileSync(process.argv[2], "utf8")).hardware, known);
  else if (base && read("docs/hardware.json").open) { const r = await fetch(base + "/v1/hardware"); if (!r.ok) throw new Error("the service answered " + r.status); count((await r.json()).hardware, known); }
  else console.log("sharing is not open yet (docs/hardware.json)");
  fs.writeFileSync(at("hardware-db/known.json"), JSON.stringify(known, null, 1) + "\n");
  fs.writeFileSync(at("HARDWARE.md"), table(known));
})().catch((e) => { console.error(e.message); process.exit(1); });
