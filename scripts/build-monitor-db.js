/* node scripts/build-monitor-db.js : makes crates/ml-monitors/data/db.json (ships with Buffer) from monitors-db/ (CC0), and
   docs/monitors.json, the list of confirmed settings that running copies fetch once a week.
   Only what Buffer can use is taken: codes over the video cable, with a name, that are a plain number or a choice. Left out for
   good: factory resets, read-only values, codes with sub-functions (their value is a packed command, not a setting). */
const fs = require("fs"), path = require("path");
const from = path.join(__dirname, "../monitors-db"), json = (...p) => JSON.parse(fs.readFileSync(path.join(from, ...p), "utf8"));

// the standard codes worth showing; the rest of the standard is housekeeping (counters, firmware, resets, colour matrices)
const STANDARD = ["10", "12", "14", "16", "18", "1A", "60", "62", "6C", "6E", "70", "72", "86", "87", "8A", "8D", "D6", "DC"];
// MCCS 2.2 names for the picture modes; the database lists the code without them
const MODES = { "00": "Standard", "01": "Productivity", "02": "Mixed", "03": "Movie", "04": "User", "05": "Game", "06": "Sports", "07": "Professional", "08": "Standard, less power", "09": "Standard, low power", "0A": "Demo", F0: "Dynamic contrast" };
const GROUPS = [
  ["oled", /pixel|panel refresh|orbit|screen (saver|move)|logo|dimmer|\boled\b|thermal/i],
  ["lights", /ambiglow|light ?fx|lighting|moonhalo|\bled\b|power indicator|aura sync/i],
  ["usb", /kvm|usb|upstream|charg|power delivery/i],
  ["audio", /audio|speaker|volume|mute|microphone|\bmic\b/i],
  ["game", /\bgam(e|er|ing)\b|gameplus|crosshair|sharpshooter|scope|shadow|black (level$|boost|equali|stabili)|overdrive|over drive|response|sync\b|motion|\bmbr\b|elmb|input lag|smartframe|race|night ?(sight|view)|\bfps\b|timer|refresh rate|clear sight|spot light|counter/i],
  ["picture", /colou?r|bright|contrast|gamma|\bhdr\b|sharp|satur|\bhue|dimming|picture mode|blue|gain|temperature|uniform|\beco\b|dcr\b|vibrance|filter|clean vision|unibright|scaling/i],
];
// internal, one-way or packed: nothing a person sets
const SKIP = /\(read\)|serial|firmware|selector|feature (value|index)|\breset|factory|hours|\bcount$|\blist\b|remote control|joystick|theft|\block\b|status|\binfo|heartbeat|mutex|\bid$|identif|meter\b|sensor value|number|support bits|pointer|hotkeypuck|shortcut|model name|calibrat|\bstate\b|test\b|pattern (enable|disable)|usage time|enable key|quick switch|skip|f3h|language|\bindex\b|consumption|customized|register|scheduling|window mask|save current|osd control|dashboard|step/i;
const group = (code, name, prefix) => (!prefix && code === "DC" ? "picture" : !prefix && ["14", "16", "18", "1A", "6C", "6E", "70", "72", "86", "87", "8A", "12"].includes(code) ? "picture" : (GROUPS.find((g) => g[1].test(name)) || ["other"])[0]);

const sets = [];
for (const f of fs.readdirSync(path.join(from, "codesets")).sort()) {
  const c = json("codesets", f), items = {};
  if ((c.transport || "ddc-ci") !== "ddc-ci") continue;
  for (const [k, v] of Object.entries(c.items)) {
    if (c.id === "mccs" && !STANDARD.includes(k)) continue;
    if (!v.name || v.subfunctions || v.bits || v.value_format || (v.flags || []).includes("destructive")) continue;
    if (SKIP.test(v.name) || /^read[- ]only/i.test(v.notes || "")) continue;
    const it = { n: v.name.replace(/\s*\((?:picture preset|OLED care reminders)\)/, "") };
    const g = group(k, v.name, c.prefix); if (g !== "other") it.g = g;
    const values = c.id === "mccs" && k === "DC" ? MODES : v.value_names;
    if (values) it.v = values;
    if ((v.flags || []).includes("long-running")) it.long = true;
    if (v.confirmed_on) it.ok = v.confirmed_on;
    items[k] = it;
  }
  sets.push({ id: c.id, ...(c.prefix ? { prefix: c.prefix } : {}), ...(c.manufacturer_codes ? { makers: c.manufacturer_codes } : {}), items });
}
// what was seen working on one model, and names that differ there
const models = {};
for (const m of fs.readdirSync(path.join(from, "monitors"))) for (const f of fs.readdirSync(path.join(from, "monitors", m))) {
  const d = json("monitors", m, f), ok = [...new Set(d.variants.flatMap((v) => v.features.filter((x) => x.verification === "confirmed").map((x) => x.code)))];
  models[d.pnp_id] = { model: d.variants[0].model, maker: d.manufacturer, ok };
}
// what Buffer's users confirmed
const confirmed = json("confirmed.json"), all = {};
for (const [pnp, codes] of [...Object.entries(models).map(([k, m]) => [k, m.ok]), ...sets.flatMap((s) => Object.entries(s.items).flatMap(([k, i]) => (i.ok || []).map((p) => [p, [(s.prefix || "") + k]]))), ...Object.entries(confirmed)])
  all[pnp] = [...new Set([...(all[pnp] || []), ...codes])].sort();
fs.writeFileSync(path.join(__dirname, "../docs/monitors.json"), JSON.stringify({ v: 1, confirmed: Object.fromEntries(Object.entries(all).filter((x) => x[1].length).sort()) }).replace(/\],/g, "],\n") + "\n");
const out = path.join(__dirname, "../crates/ml-monitors/data/db.json");
fs.writeFileSync(out, JSON.stringify({ sets, models, confirmed }).replace(/\{"id":/g, '\n{"id":').replace(/,"models"/, ',\n"models"') + "\n");
console.log(sets.map((s) => `${s.id} ${Object.keys(s.items).length}`).join(", "), "|", fs.statSync(out).size, "bytes");
