/* node services/monitor-reports/test.js : the service against a real SQLite, no network */
const { DatabaseSync } = require("node:sqlite"), fs = require("fs"), path = require("path"), assert = require("assert"), { pathToFileURL } = require("url");
const d1 = (db) => {
  const stmt = (sql, args = []) => { const a = sql.match(/\?\d/) ? args : []; return {
    bind: (...x) => stmt(sql, x), first: async () => db.prepare(sql).get(...num(sql, a)) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...num(sql, a)).changes) } }), all: async () => ({ results: db.prepare(sql).all(...num(sql, a)) }), sql }; };
  const num = (sql, a) => (a.length ? [Object.fromEntries(a.map((v, i) => ["?" + (i + 1), v]).filter(([k]) => sql.includes(k)))] : []);
  return { prepare: (s) => stmt(s), batch: async (l) => { const out = []; for (const s of l) out.push(/^SELECT/.test(s.sql) ? await s.all() : await s.run()); return out; } };
};
(async () => {
  const src = path.join(__dirname, "src/index.js"), tmp = path.join(require("os").tmpdir(), "bmr-" + process.pid + ".mjs"); fs.copyFileSync(src, tmp);
  const { default: app, check, codes } = await import(pathToFileURL(tmp)); fs.rmSync(tmp);
  const db = new DatabaseSync(":memory:"); db.exec(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
  let ok = true; const env = { DB: d1(db), LIMIT: { limit: async () => ({ success: ok }) } };
  const good = { v: 1, pnp: "PHLC29F", model: "Philips 34M2C8600", capabilities: "(prot(monitor)vcp(10 12 60(11 0F) E2A035(00 02))mccs_ver(2.2))", code: "E2A035", works: true };
  const send = async (b, ip = "1.1.1.1", type = "application/json") => (await app.fetch(new Request("https://x/v1/report", { method: "POST", headers: { "content-type": type, "cf-connecting-ip": ip }, body: typeof b === "string" ? b : JSON.stringify(b) }), env)).status;
  const out = async () => (await app.fetch(new Request("https://x/v1/export"), env)).json();

  assert.deepEqual([...codes(good.capabilities)], ["10", "12", "60", "E2A035"]);
  assert.equal(await send(good), 204); assert.equal(await send(good), 204); assert.equal((await out()).reports[0].n, 1, "one person counts once a day");
  assert.equal(await send(good, "2.2.2.2"), 204); assert.equal((await out()).reports[0].n, 2); assert.equal((await out()).reports[0].days, 1);
  const { works, ...rest } = good; assert.equal(await send({ ...rest, value: "02", name: "Gry i film" }), 204);
  const bad = [{ ...good, pnp: "phl" }, { ...good, code: "36" }, { ...good, code: "11" }, { ...good, works: false }, { ...good, serial: "123" }, { ...good, model: "<script>" }, { ...good, capabilities: "x".repeat(5000) }, { ...good, v: 2 },
    { ...rest, value: "02", name: "see evil.com" }, { ...rest, value: "02", name: "http://x" }, { ...rest, value: "02", name: "a".repeat(25) }, { ...rest, value: "02", name: "<b>" }, { ...good, name: "x" }, [], null, "'; DROP TABLE reports;--", "{"];
  for (const b of bad) assert.equal(await send(b), 400, JSON.stringify(b));
  assert.equal(await send("x".repeat(9000)), 413); assert.equal(await send(good, "3", "text/plain"), 415);
  ok = false; assert.equal(await send(good, "4"), 429); ok = true;
  for (const [u, m] of [["/", "GET"], ["/v1/report", "GET"], ["/v1/export", "POST"], ["/v1/report/../x", "POST"]]) assert.equal((await app.fetch(new Request("https://x" + u, { method: m }), env)).status, 404);
  const all = JSON.stringify(["reports", "caps", "seen", "salt"].map((t) => db.prepare("SELECT * FROM " + t).all()));
  assert.ok(!all.includes("1.1.1.1") && !all.includes("2.2.2.2"), "no address is stored");
  db.prepare("UPDATE seen SET day = '2020-01-01'").run(); db.prepare("INSERT INTO salt VALUES ('2020-01-01', 'x')").run(); db.prepare("UPDATE reports SET last = '2020-01-01'").run();
  assert.equal(await send(good), 204); assert.equal(db.prepare("SELECT count(*) c FROM seen").get().c, 1, "old hashes are gone"); assert.equal(db.prepare("SELECT count(*) c FROM salt").get().c, 1);
  assert.equal((await out()).reports.find((r) => r.name === "").days, 2, "another day");
  db.prepare("INSERT INTO seen VALUES ('2020-01-01', 'old')").run(); await app.scheduled({}, env); assert.equal(db.prepare("SELECT count(*) c FROM seen WHERE day < '2021'").get().c, 0, "forgotten without a visitor");
  // the lists of real monitors get through, with every code Buffer offers for them
  const real = path.join(__dirname, "../../monitors-db/monitors");
  for (const m of fs.readdirSync(real)) for (const f of fs.readdirSync(path.join(real, m))) for (const v of JSON.parse(fs.readFileSync(path.join(real, m, f), "utf8")).variants) {
    if (!v.capabilities) continue;
    for (const x of v.features.filter((x) => codes(v.capabilities).has(x.code))) assert.ok(check({ ...good, pnp: f.slice(0, 7), capabilities: v.capabilities, code: x.code }), f + " " + x.code);
  }
  const put = db.prepare("INSERT INTO seen VALUES (?, ?)"), day = new Date().toISOString().slice(0, 10); for (let i = 0; i < 3000; i++) put.run(day, "x" + i);
  assert.equal(await send(good, "9.9.9.9"), 503, "the day is full");

  // parts of a PC
  const pc = { v: 1, items: [{ kind: "cpu", name: "AMD Ryzen 7 5800X3D", what: "limits", ok: true }, { kind: "chip", name: "Nuvoton NCT6797D", what: "control", ok: false }] };
  const tell = async (b, ip = "1.1.1.1") => (await app.fetch(new Request("https://x/v1/hardware", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(b) }), env)).status;
  const parts = async () => (await (await app.fetch(new Request("https://x/v1/hardware"), env)).json()).hardware;
  assert.equal(await tell(pc), 204); assert.equal(await tell(pc), 409, "once a day"); assert.equal(await tell(pc, "2.2.2.2"), 204);
  assert.deepEqual((await parts()).map((r) => [r.kind, r.ok, r.n, r.days]), [["chip", 0, 2, 1], ["cpu", 1, 2, 1]]);
  const it = pc.items[0], one = (o) => ({ v: 1, items: [{ ...it, ...o }] });
  for (const b of [one({ name: "<b>x" }), one({ name: "see evil.com" }), one({ name: "x".repeat(65) }), one({ kind: "person" }), one({ kind: "__proto__" }), one({ what: "chips" }), one({ ok: 1 }), one({ serial: "1" }), { v: 1, items: [] }, { v: 1, items: [it, it] }, { v: 1, items: Array(61).fill(it) }, { ...pc, who: "me" }, null, []]) assert.equal(await tell(b, "5.5.5.5"), 400, JSON.stringify(b).slice(0, 90));
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM hardware").all()).includes("2.2.2.2"));
  for (let i = 0; i < 1000; i++) put.run(day, "h" + i); assert.equal(await tell(pc, "6.6.6.6"), 503, "the day is full");
  const { count, table } = require("../../scripts/pull-hardware-reports.js"), k = (o) => ({ kind: "cpu", name: "A 1", what: "limits", ok: 1, n: 2, days: 2, ...o });
  const known = count([k(), k({ what: "power", n: 1 }), k({ what: "timings", ok: 0 }), k({ what: "fabric", ok: 0, n: 2 }), k({ what: "fabric", n: 5 }), k({ name: "[x](y)" }), k({ kind: "constructor" })], {});
  assert.deepEqual(known, { cpu: { "A 1": { limits: true, timings: false, fabric: true } } }, "twice on two days; the many win"); assert.ok(table(known).includes("| A 1 |"));

  // what the repository takes over from it
  const { merge } = require("../../scripts/pull-monitor-reports.js"), sets = JSON.parse(fs.readFileSync(path.join(__dirname, "../../crates/ml-monitors/data/db.json"), "utf8")).sets, have = { PHLC29F: ["10"] };
  const r = (o) => ({ pnp: "PHLC29F", code: "E2A015", value: "", name: "", n: 2, days: 2, ...o });
  const names = merge({ reports: [r(), r({ code: "12", n: 1 }), r({ code: "14", days: 1 }), r({ code: "04" }), r({ pnp: "__proto__" }), r({ code: "DC", value: "21", name: "Racing" })] }, have, sets);
  assert.deepEqual(have, { PHLC29F: ["10", "E2A015"] }, "twice, on two days, and never a factory reset"); assert.equal(names.length, 1);
  console.log("OK, monitor-reports");
})().catch((e) => { console.error(e); process.exit(1); });
