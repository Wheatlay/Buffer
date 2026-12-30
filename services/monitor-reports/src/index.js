/* Collects "this setting works on this monitor" from Buffer (crates/ml-recorder/src/monitors.rs), only from people who said yes.
   It can be written to by anybody, so it is built to be worth nothing to an attacker:
   - no keys, no accounts, no links to anything else: the Buffer repository fetches the totals itself, and a person looks at them
   - a report is a few checked fields of fixed shape; anything else is refused, and nothing in it is ever shown as HTML
   - no IP address and no text about a person is stored. To count somebody once a day, a hash with a random salt is
     kept; both are thrown away after two days at the latest, and nobody can be followed from one day to the next
   - per address 30 reports a minute (Cloudflare counts, not us), 3000 a day from everybody, 20000 rows in all; then it says no */

const MAX_BODY = 8192, PER_DAY = 3000, MAX_ROWS = 20000;
const say = (status, text = "") => new Response(text || null, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });

/** The codes inside `vcp(...)`, values left out. */
export function codes(caps) {
  const at = caps.toLowerCase().indexOf("vcp("), out = new Set();
  if (at < 0) return out;
  let depth = 1, word = "";
  for (const c of caps.slice(at + 4) + ")") {
    if (/[0-9a-f]/i.test(c)) { word += c; continue; }
    if (depth === 1 && word) out.add(word.toUpperCase());
    word = "";
    if (c === "(") depth++; else if (c === ")" && --depth === 0) break;
  }
  return out;
}

/** A clean report, or null. */
export function check(b) {
  if (!b || typeof b !== "object" || Array.isArray(b) || b.v !== 1) return null;
  const text = (s, max, shape) => typeof s === "string" && s.length > 0 && s.length <= max && shape.test(s);
  if (!text(b.pnp, 7, /^[A-Z]{3}[0-9A-F]{4}$/) || !text(b.model, 48, /^[A-Za-z0-9 ._()+\/-]+$/)) return null;
  if (!text(b.capabilities, 4096, /^[\x20-\x7e]+$/) || !text(b.code, 8, /^([0-9A-F]{2}){1,4}$/) || !codes(b.capabilities).has(b.code)) return null;
  const extra = Object.keys(b).filter((k) => !["v", "pnp", "model", "capabilities", "code", "works", "value", "name"].includes(k));
  if (extra.length) return null;
  const base = { pnp: b.pnp, model: b.model, caps: b.capabilities, code: b.code };
  if (b.works === true && b.value === undefined && b.name === undefined) return { ...base, value: "", name: "" };
  // a name for a value: letters, digits and a little punctuation; no addresses
  if (b.works === undefined && text(b.value, 4, /^[0-9A-F]{2,4}$/) && text(b.name, 24, /^[\p{L}\p{N}][\p{L}\p{N} +\-/()&%.]*$/u) && !/www|http|\.\w{2,}/i.test(b.name)) return { ...base, value: b.value, name: b.name };
  return null;
}

/** Forgets who was counted before yesterday. */
const forget = (db, today) => { const y = new Date(Date.parse(today) - 864e5).toISOString().slice(0, 10); return ["seen", "salt"].map((t) => db.prepare(`DELETE FROM ${t} WHERE day < ?1`).bind(y)); };

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function report(req, env, today) {
  const ip = req.headers.get("cf-connecting-ip") || "";
  if (env.LIMIT && !(await env.LIMIT.limit({ key: ip })).success) return say(429);
  if (!/^application\/json/i.test(req.headers.get("content-type") || "")) return say(415);
  if (+(req.headers.get("content-length") || 0) > MAX_BODY) return say(413);
  // the length somebody claims is not the length that comes
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY) return say(413);
  let r;
  try { r = check(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))); } catch { r = null; }
  if (!r) return say(400);

  const db = env.DB;
  const used = await db.prepare("SELECT (SELECT count(*) FROM seen WHERE day = ?1) AS day, (SELECT count(*) FROM reports) AS rows").bind(today).first();
  if (used.day >= PER_DAY || used.rows >= MAX_ROWS) return say(503);
  await db.batch([
    ...forget(db, today),
    db.prepare("INSERT OR IGNORE INTO salt (day, value) VALUES (?1, ?2)").bind(today, hex(crypto.getRandomValues(new Uint8Array(32)))),
  ]);
  const { value: salt } = await db.prepare("SELECT value FROM salt WHERE day = ?1").bind(today).first();
  const who = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode([salt, ip, r.pnp, r.code, r.value, r.name].join("|"))));
  const fresh = await db.prepare("INSERT OR IGNORE INTO seen (day, who) VALUES (?1, ?2)").bind(today, who).run();
  if (!fresh.meta.changes) return say(204);            // the same person said so today already
  await db.batch([
    db.prepare("INSERT INTO reports (pnp, code, value, name, model, n, days, first, last) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1, ?6, ?6) ON CONFLICT (pnp, code, value, name) DO UPDATE SET n = n + 1, days = days + (last <> ?6), last = ?6")
      .bind(r.pnp, r.code, r.value, r.name, r.model, today),
    // the first list of codes of a model is enough to learn from
    db.prepare("INSERT OR IGNORE INTO caps (pnp, caps) VALUES (?1, ?2)").bind(r.pnp, r.caps),
  ]);
  return say(204);
}

export default {
  /** once a day, so it is forgotten also when nobody writes */
  async scheduled(_event, env) { await env.DB.batch(forget(env.DB, new Date().toISOString().slice(0, 10))); },
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    try {
      if (path === "/v1/report" && req.method === "POST") return await report(req, env, new Date().toISOString().slice(0, 10));
      if (path === "/v1/export" && req.method === "GET") {
        const [a, b] = await env.DB.batch([env.DB.prepare("SELECT pnp, code, value, name, model, n, days, first, last FROM reports ORDER BY pnp, code, value, n DESC"), env.DB.prepare("SELECT pnp, caps FROM caps ORDER BY pnp")]);
        return new Response(JSON.stringify({ v: 1, reports: a.results, caps: Object.fromEntries(b.results.map((x) => [x.pnp, x.caps])) }), { headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "public, max-age=3600" } });
      }
      return say(404);
    } catch { return say(500); }       // no details to strangers
  },
};
