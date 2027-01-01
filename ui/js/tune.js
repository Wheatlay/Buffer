"use strict";
/* OC page: the state both views share, the page around them, and the graphics card's tab. The rest: tune-auto.js (Simple and the
   search), tune-view.js (live readings, the estimate), tune-more.js (processor, memory).
   What is changed here is a draft until "Apply": the recorder (ml-recorder/src/tune.rs) then sets it and takes it back after
   20 s unless it is kept. Saved profiles were kept before and are set at once. */

App.Tune = (function () {
  const { h, S, api } = App, V = App.TuneView, hist = V.hist;
  const STEP = 15, SVG = "http://www.w3.org/2000/svg", HOT = () => ((gpu() || {}).vendor === "amd" ? 108 : 100);     // °C at the hottest spot where the test ends by itself; AMD's cards are made for 110 there
  let page = null, st = {}, draft = null, timer = 0, repaint = () => {}, waiting = 0, asked = 0, sel = -1, range = null, load = null, said = "", goal = "", reading = 0, asking = false;

  const call = async (cmd, arg) => {
    const r = await api.invoke("recorder_cmd", { cmd: arg === undefined ? cmd : `${cmd} ${typeof arg === "string" ? arg : JSON.stringify(arg)}` });
    if (r && r.ok === false) throw new Error(r.error || cmd);
    return r;
  };
  const toast = (e) => { const m = String((e && e.message) || e); App.toast(App.t(m === "not_connected" ? "tune.wait" : "tune.refused", { err: m }), "err"); };
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const pref = () => (App.P.tune ||= { tab: "gpu" });
  const adv = () => pref().level === "adv";
  const gpu = () => (st.info || {}).gpu, cpu = () => (st.info || {}).cpu;
  const now = () => tidy(st.now || {});
  /** one way to write the same setting down, so two can be compared */
  function tidy(t) {
    const g = t.gpu || {}, c = t.cpu || {}, core = g.core || 0, points = {};
    Object.keys(g.points || {}).map(Number).sort((a, b) => a - b).forEach((i) => { if (g.points[i] !== core) points[i] = g.points[i]; });
    const set = (s) => Object.fromEntries(Object.entries(s || {}).filter(([, v]) => v != null).sort(([a], [b]) => (a < b ? -1 : 1)));
    return { gpu: { power: g.power ?? null, cap: g.cap ?? null, core, points, mem: g.mem || 0, set: set(g.set) }, cpu: { co: c.co || [], set: set(c.set) } };
  }
  const STOCK = tidy({});

  /* "Knobs": what a card or processor lists as settable ({k, lo, own, hi, step, unit}). The page knows no makers and models, only these. */
  const NAMES = { power: "tune.powerLimit", clock: "tune.cap", volt: "tune.volt", vram: "tune.mem", temp: "oc.k.temp", ppt: "tune.ppt", tdc: "tune.tdc", edc: "tune.edc", pl1: "oc.k.pl1", pl2: "oc.k.pl2", turbo: "oc.k.turbo", mhz: "tune.cap", boost: "oc.k.boost" };
  const TIPS = { power: "tune.powerLimitTip", clock: "tune.capTip", volt: "oc.k.voltTip", vram: "tune.memTip", temp: "oc.k.tempTip", ppt: "tune.pptTip", tdc: "tune.tdcTip", edc: "tune.edcTip", pl1: "oc.k.pl1Tip", pl2: "oc.k.pl2Tip", turbo: "oc.k.turboTip", mhz: "oc.k.mhzTip", boost: "oc.k.boostTip" };
  const knobs = (dev) => ((st.info || {})[dev] || {}).knobs || [], knob = (dev, k) => knobs(dev).find((x) => x.k === k);
  /** a scale around 0 is an offset */
  const isOffset = (k) => k.lo <= 0 && k.own === 0;
  const knobName = (dev, k) => App.t(k.k === "clock" && isOffset(k) ? "tune.core" : k.k === "vram" && !isOffset(k) ? "oc.k.vram" : NAMES[k.k] || k.k);
  const sayKnob = (k, v) => (k.k === "boost" ? App.t(v ? "oc.on" : "oc.off") : v >= k.hi && (k.own > k.hi || k.k === "mhz" && k.own === k.hi) ? App.t("tune.none") : isOffset(k) ? signed(v, k.unit) || "0 " + k.unit : v + " " + k.unit);
  const setKnob = (dev, k, v) => edit((t) => { if (v == null || v === k.own || (k.own > k.hi && v >= k.hi)) delete t[dev].set[k.k]; else t[dev].set[k.k] = v; });
  /** a control for it; the values it starts from may still change (the BIOS's), so they are asked for each time */
  function knobRow(dev, k) {
    const now = () => knob(dev, k.k) || k, own = () => Math.min(now().own, now().hi), get = () => d()[dev].set[k.k] ?? own();
    if (k.k !== "boost") return slider({ label: knobName(dev, k), tip: App.t(TIPS[k.k] || "oc.typeTip"), min: k.lo, max: k.hi, step: k.step, stock: own, get, set: (v) => setKnob(dev, now(), v), say: (v) => sayKnob(now(), v) });
    const b = h("button", { class: "toggle", role: "switch", "aria-label": knobName(dev, k), onClick: () => setKnob(dev, now(), get() ? 0 : 1) }), el = h("div", { class: "tset", title: App.t("oc.k.boostTip") }, h("div", { class: "hd" }, h("span", { class: "lb", text: knobName(dev, k) }), h("span", { class: "sp" }), b));
    el.paint = () => { b.classList.toggle("on", !!get()); b.setAttribute("aria-checked", !!get()); };
    return el;
  }
  /** a kind of hardware nobody has tried this on yet: said plainly */
  function fresh(dev) {
    const i = (st.info || {})[dev] || {}, known = dev === "gpu" ? i.vendor === "nvidia" && (i.curve || []).length : /Ryzen \d 5\d{3}/.test(i.name || "") || !knobs(dev).some((k) => k.k !== "mhz" && k.k !== "boost");
    return known || dev === "gpu" && !knobs("gpu").length && !(i.power || [])[2] ? null : h("button", { class: "chip", text: App.t("oc.fresh"), title: App.t("oc.freshTip"), onClick: () => App.Report.open("tuning") });
  }
  const dirty = () => !!draft && !same(tidy(draft), now());
  /** what the page shows: the draft, or what is set. Drawing must never make a draft: it would keep old values while the real ones change */
  const d = () => draft || now();
  /* undo: one step per press of the mouse or a key, however many values it went through */
  let past = [], ahead = [], press = 0, pressed = -1;
  document.addEventListener("pointerdown", () => { press++; }, true);
  document.addEventListener("keydown", (e) => { if (!e.repeat) press++; }, true);
  function remember() { if (pressed === press) return; pressed = press; past.push(copy(tidy(d()))); if (past.length > 100) past.shift(); ahead = []; }
  function undo(back) {
    const [from, to] = back ? [past, ahead] : [ahead, past];
    if (!from.length) return;
    to.push(copy(tidy(d()))); draft = from.pop(); range = null; pressed = -1; repaint();
  }
  document.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase(), t = e.target;
    if (S.view !== "tune" || !adv() || ["ram", "drives"].includes(pref().tab) || !(e.ctrlKey || e.metaKey) || e.altKey || (k !== "z" && k !== "y")) return;
    if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName) && t.type !== "range") return;       // a text field has its own
    e.preventDefault(); undo(k === "z" && !e.shiftKey);
  });
  const edit = (f) => { const was = copy(tidy(d())), n = past.length; remember(); draft = copy(d()); f(draft); draft = tidy(draft); if (past.length > n && same(was, draft)) { past.pop(); pressed = -1; } repaint(); };

  async function send(cmd, arg) {
    const mine = ++asked;
    waiting++;
    let ok = true;
    try { const r = await call(cmd, arg); if (mine === asked) st = r; } catch (e) { ok = false; toast(e); }
    waiting--;
    repaint();
    return ok;
  }
  /** Intel wants the user's word before its cards can be overclocked: asked once, in the bar where Apply is */
  let asking4 = null;
  const agreed = (tune) => !(gpu() || {}).waiver || pref().waiver || !Object.keys(tune.gpu.set || {}).length;
  const agree = () => new Promise((r) => { asking4 = (ok) => { asking4 = null; if (ok) { pref().waiver = true; App.persist(); } repaint(); r(ok); }; repaint(); });
  const apply = async (tune, profile) => { if (!agreed(tidy(tune)) && !(await agree())) return; range = null; const mine = draft; if (await send("tune-try", { tune, profile: profile || null }) && draft === mine) { draft = null; repaint(); } };      // a change made meanwhile stays

  const refresh = async () => { st = await call("tune-status"); };
  /** the readings alone, four times a second: also while a search runs */
  async function live() {
    if (S.view !== "tune" || asking || document.hidden) return;
    asking = true;
    try { const r = await call("tune-live"); if (S.view === "tune") { st.live = r.live; st.memory = r.memory; V.note(r.live, r.memory); repaint(); } } catch { /* the slower poll says what is wrong */ }
    asking = false;
  }

  /* ───── the curve ───── */

  const base = () => (gpu() || {}).curve || [];
  const delta = (g, i) => g.points[i] ?? g.core;
  const clock = (g, i) => base()[i][1] + delta(g, i);
  const shown = (g, i) => Math.min(g.cap || Infinity, clock(g, i)), firstPt = () => Math.max(0, base().findIndex((p) => p[0] >= 650));
  /** where the curve goes flat (its corner), -1 = it does not */
  function corner(g) {
    const n = base().length, top = shown(g, n - 1); let i = n - 1;
    while (i > 0 && shown(g, i - 1) >= top) i--;
    return n - i > 6 && (g.cap || Object.keys(g.points).length) ? i : -1;
  }
  const offset = (v) => { const [lo, hi] = gpu().core; return Math.max(lo, Math.min(hi, Math.round(v / STEP) * STEP)); };
  /** The undervolt has two parts, moved apart from each other: the rise (all of it up or down) and the flat top (its clock). `from` = how
      it was when the mouse went down */
  function twoParts(g, from, { rise = 0, level = null }) {
    const b = base(), f = from.corner, top = level ?? shown(from, f), at = delta(from, f) + rise;
    g.cap = null; g.core = offset(from.core + rise); g.points = {};
    b.forEach((p, k) => { const own = k < f ? delta(from, k) + rise : at; g.points[k] = offset(Math.min(top, p[1] + own) - p[1]); });
  }

  /* "Points": the curve as a few handles. Between two of them it bends the way the card's own curve does, so it stays smooth; between two of
     the same height it is flat. Handles are not saved: for a curve from anywhere else they are found again (as few as describe it). */
  let marks = [], marksOf = "";
  const sign = () => { const g = d().gpu; return base().map((_, k) => shown(g, k)).join(); };
  function between(a, ca, z, cz, k) {
    if (ca === cz || a === z) return ca;
    const b = base(), da = ca - b[a][1], dz = cz - b[z][1], x = b[k][1] + da + (dz - da) * (b[k][0] - b[a][0]) / (b[z][0] - b[a][0]);
    return Math.max(ca, Math.min(cz, x));
  }
  function handles() {
    const now = sign();
    if (marksOf === now) return marks;
    const g = d().gpu, out = new Set(), last = base().length - 1, split = (a, z) => {
      out.add(a); out.add(z);
      let worst = 0, at = -1;
      for (let k = a + 1; k < z; k++) { const off = Math.abs(shown(g, k) - between(a, shown(g, a), z, shown(g, z), k)); if (off > worst) { worst = off; at = k; } }
      if (worst > STEP * 1.6) { split(a, at); split(at, z); }
    };
    split(firstPt(), last);
    marksOf = now;
    return (marks = [...out].sort((x, y) => x - y));
  }
  /** draws the curve through `list` = [[point, MHz], ...]; one pulled above the next takes it along, so it never falls */
  function through(list, moved) {
    const at = list.findIndex((q) => q[0] === moved);
    if (at >= 0) list.forEach((q, i) => { if (i > at) q[1] = Math.max(q[1], list[at][1]); if (i < at) q[1] = Math.min(q[1], list[at][1]); });
    edit((t) => {
      const g = t.gpu, b = base(); g.cap = null; g.points = {};
      let j = 0, low = 0;
      b.forEach((p, k) => { while (j < list.length - 2 && k > list[j + 1][0]) j++; const [a, z] = [list[j], list[j + 1]], c = k <= a[0] ? p[1] + a[1] - b[a[0]][1] : between(a[0], a[1], z[0], z[1], k); g.points[k] = offset(Math.max(c, low) - p[1]); if (p[1] + g.points[k] < low) g.points[k] += STEP; low = p[1] + g.points[k]; });
      g.core = g.points[0];
    });
    marks = list.map((q) => q[0]); marksOf = sign();
  }
  const levels = () => handles().map((k) => [k, shown(d().gpu, k)]);
  const isEnd = (k) => k === firstPt() || k === base().length - 1;
  function addMark(k) { if (!handles().includes(k)) marks = [...marks, k].sort((a, b) => a - b); }
  /** takes handles away: the curve bends smoothly from the one before to the one after */
  function dropMarks(a, z) { const l = levels().filter(([k]) => isEnd(k) || k < a || k > z); remember(); through(l); sel = -1; repaint(); }
  /** one smooth bend from `a` to `z`, whatever was in between */
  function bend(a, z) { a = Math.max(a, firstPt()); const g = d().gpu, ends = [a, z].map((k) => [k, shown(g, k)]); remember(); through([...levels().filter(([k]) => k < a || k > z), ...ends].sort((x, y) => x[0] - y[0])); pref().tool = "pt"; App.persist(); range = null; sel = a; repaint(); }
  function setPoint(i, mhz, was = levels()) { through([...was.filter(([k]) => k !== i), [i, b0(i, mhz)]].sort((x, y) => x[0] - y[0]), i); }
  const b0 = (i, mhz) => base()[i][1] + offset(mhz - base()[i][1]);

  /** What dragging a point does. "uv": the undervolt every guide builds by hand: the curve moves up to that point and stays flat after it, so
      the card never takes more voltage. "all": the whole curve moves, its shape stays. "pt": handles to put down, move and take away. */
  const TOOLS = ["uv", "all", "pt"], tool = () => (TOOLS.includes(pref().tool) ? pref().tool : "uv");
  function undervolt(g, i, mhz) {
    const b = base(), [lo, hi] = gpu().core;
    g.core = Math.max(lo, Math.min(hi, Math.round((mhz - b[i][1]) / STEP) * STEP)); g.points = {}; g.cap = null;
    const at = b[i][1] + g.core; b.forEach((p, k) => { if (k > i) g.points[k] = Math.max(lo, at - p[1]); });
  }
  function shape(i, mhz) {
    const g = d().gpu;
    const f = corner(g), was = { ...copy(g), corner: f };
    if (tool() === "uv" && f >= 0 && i > f + 1) { edit((t) => twoParts(t.gpu, was, { level: mhz })); sel = corner(d().gpu); }
    else if (tool() === "uv" && f >= 0 && i < f - 1) edit((t) => twoParts(t.gpu, was, { rise: Math.round((mhz - shown(g, i)) / STEP) * STEP }));
    else if (tool() === "uv") edit((t) => undervolt(t.gpu, i, mhz));
    else if (tool() === "all") { const from = { core: g.core, points: { ...g.points } }, by = Math.round((mhz - clock(g, i)) / STEP) * STEP; edit((t) => moveAll(t.gpu, from, by)); }
    else setPoint(i, mhz);
  }

  function curve() {
    const el = (n, a) => { const e = document.createElementNS(SVG, n); Object.entries(a || {}).forEach(([k, v]) => e.setAttribute(k, v)); return e; };
    const text = (s, a) => { const e = el("text", a); e.textContent = s; return e; };
    /** a small label on a filled ground, so it reads on top of lines */
    const tag = (c) => { const g = el("g", { class: "tag " + c }), r = el("rect", { rx: 5, height: 20, y: -10 }), t = el("text", { y: 4, "text-anchor": "middle" }); g.append(r, t); g.put = (s, x, y, lo = 0, hi = W) => { if (t.textContent !== s) { t.textContent = s; const w = s.length * 6.7 + 14; g.w = w; r.setAttribute("width", w); r.setAttribute("x", -w / 2); } const half = g.w / 2; g.setAttribute("transform", `translate(${Math.max(lo + half, Math.min(hi - half, x)).toFixed(1)} ${y.toFixed(1)})`); g.style.display = ""; }; g.hide = () => { g.style.display = "none"; }; g.hide(); return g; };
    const W = 1000, H = 470, L = 54, R = 16, T = 16, B = 34;
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "tcurve", tabindex: 0, role: "application", "aria-label": App.t("tune.curve") });
    const b = base(), first = Math.max(0, b.findIndex((p) => p[0] >= 650)), v0 = b[first][0], v1 = b[b.length - 1][0];
    const y0 = Math.floor((b[first][1] - 150) / 100) * 100, y1 = Math.ceil((b[b.length - 1][1] + 250) / 100) * 100;
    const x = (mv) => L + (mv - v0) / (v1 - v0) * (W - L - R), yy = (mhz) => T + (y1 - mhz) / (y1 - y0) * (H - T - B), y = (mhz) => yy(Math.max(y0, Math.min(y1, mhz)));
    const grid = el("g", { class: "grid" }), over = el("path", { class: "over" }), band = el("rect", { class: "band", y: T, height: H - T - B }), own = el("path", { class: "own" }), mine = el("path", { class: "mine" }), nodes = el("g", { class: "nodes" }), trail = el("g", { class: "trail" });
    const watt = el("path", { class: "watt" }), wattGrab = el("path", { class: "grab" }), cap = el("path", { class: "cap" }), capGrab = el("path", { class: "grab ns" }), wattTag = tag("grabtag ew"), capTag = tag("grabtag ns");
    const cross = el("path", { class: "cross" }), snapLine = el("path", { class: "snap" }), snapTag = tag("landtag"), tx = tag("axis"), ty = tag("axis"), dot = el("circle", { class: "dot", r: 7 }), goal = el("g", { class: "land" }), goalTag = tag("landtag"), now = el("g", { class: "live" }), nowTag = tag("nowtag");
    goal.append(el("circle", { r: 9 })); now.append(el("circle", { r: 5.5 }));
    svg.append(grid, over, band, own, cap, watt, mine, nodes, trail, cross, snapLine, goal, dot, now, wattGrab, capGrab, goalTag, nowTag, wattTag, capTag, snapTag, tx, ty);
    for (let m = Math.ceil(y0 / 200) * 200; m <= y1; m += 200) grid.append(el("path", { d: `M${L} ${y(m)}H${W - R}` }), text(m, { x: L - 10, y: y(m) + 4, "text-anchor": "end" }));
    for (let v = Math.ceil(v0 / 50) * 50; v <= v1; v += 50) { grid.append(el("path", { d: `M${x(v)} ${T}V${H - B}` })); if (v % 100 === 0) grid.append(text(v + " mV", { x: x(v), y: H - 12, "text-anchor": "middle" })); }
    grid.append(text("MHz", { x: L - 10, y: T + 4, "text-anchor": "end" }));
    for (let i = first; i < b.length; i++) nodes.append(el("circle", { cx: x(b[i][0]).toFixed(1), r: 2.8 }));
    const line = (f) => b.slice(first).map((p, k) => (k ? "L" : "M") + x(p[0]).toFixed(1) + " " + y(f(first + k)).toFixed(1)).join("");
    own.setAttribute("d", line((i) => b[i][1]));
    const at = (e) => { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * H / r.height]; };
    const near = (px) => { let best = first; for (let i = first; i < b.length; i++) if (Math.abs(x(b[i][0]) - px) < Math.abs(x(b[best][0]) - px)) best = i; return best; };
    /** the point under the mouse; -1 = beside the curve */
    const hit = (px, py) => { const i = near(px); return Math.abs(y(shown(d().gpu, i)) - py) < 20 && Math.abs(x(b[i][0]) - px) < 20 ? i : -1; };
    const mhzAt = (py) => y1 - (py - T) / (H - T - B) * (y1 - y0), mvAt = (px) => v0 + (px - L) / (W - L - R) * (v1 - v0);
    let drag = null, over1 = -1, snapped = null, added = [];
    const gone = (e) => { const [px, py] = at(e), i = hit(px, py); if (tool() !== "pt" || i < 0 || !handles().includes(i) || isEnd(i) || (added[0] === i && performance.now() - added[1] < 700)) return; dropMarks(i, i); };
    svg.addEventListener("dblclick", gone); svg.addEventListener("contextmenu", (e) => { e.preventDefault(); gone(e); });
    /** Snapping: within 9 px a dragged value takes the nearest of what one usually wants: stock, what is set now, the most the power
        limit allows, the cap, a line of the grid. Alt lets go of it. */
    const NEAR = 9 / (H - T - B) * (y1 - y0);
    function snap(e, i, mhz) {
      snapped = null;
      if (e.altKey) return mhz;
      const f = V.fit(st), g = d().gpu, set = tidy(st.now || {}).gpu, limit = g.power || gpu().power[1], to = [[b[i][1], App.t("tune.stock")], [shown(set, i), App.t("oc.nothing")]];
      if (g.cap) to.push([g.cap, App.t("tune.cap")]);
      if (f) to.push([Math.floor((limit - f.own) / f.by / (b[i][0] / 1000) ** 2 / STEP) * STEP, limit + " W"]);
      to.push([Math.round(mhz / 100) * 100, ""]);
      const best = to.reduce((a, q) => (Math.abs(q[0] - mhz) < Math.abs(a[0] - mhz) - 1 ? q : a));
      if (Math.abs(best[0] - mhz) > NEAR) return mhz;
      snapped = { mhz: best[0], label: best[1] };
      return best[0];
    }
    /** the point an undervolt goes to when the mouse also moves sideways: it holds on to 25 mV steps */
    const across = (e, px) => { const i = near(px); if (e.altKey) return i; const mv = Math.round(b[i][0] / 25) * 25, k = near(x(mv)); return Math.abs(x(b[k][0]) - px) < 8 ? k : i; };
    svg.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const [px, py] = at(e), g = d().gpu, i = hit(px, py), from = { x: px, y: py, core: g.core, points: { ...g.points } }, which = e.target.closest(".grab, .grabtag");
      if (which) drag = { line: which.classList.contains("ns") ? "cap" : "watt" };
      else if (range && near(px) >= range[0] && near(px) <= range[1]) drag = { ...from, some: [...range] };
      else if (i >= 0) { range = null; sel = i; const f = corner(g), t = e.shiftKey ? "all" : tool();
        drag = { ...from, cap: g.cap, corner: f, i, from: shown(g, i), how: t === "uv" && f >= 0 && i > f + 1 ? "top" : t === "uv" && f >= 0 && i < f - 1 ? "rise" : t };
        if (drag.how === "uv" && f >= 0) sel = drag.i = f;
        if (t === "pt") { if (!handles().includes(i)) { addMark(i); added = [i, performance.now()]; } drag.was = levels(); }
      }
      else { range = null; sel = -1; drag = { pick: near(px) }; }
      drag.moved = false;
      svg.setPointerCapture(e.pointerId); repaint();
    });
    svg.addEventListener("pointermove", (e) => {
      const [px, py] = at(e);
      if (!drag) { const i = hit(px, py); if (i !== over1) { over1 = i; svg.paint(); } return; }
      if (drag.pick != null) { const i = near(px); range = [Math.min(i, drag.pick), Math.max(i, drag.pick)]; return repaint(); }
      if (drag.line === "cap") { const near100 = Math.round(mhzAt(py) / 100) * 100, m = Math.round((!e.altKey && Math.abs(near100 - mhzAt(py)) < NEAR ? near100 : mhzAt(py)) / STEP) * STEP, top = Math.max(...b.map((_, k) => clock(d().gpu, k))); return edit((t) => { t.gpu.cap = m >= top ? null : Math.max(900, m); }); }
      if (drag.line === "watt") { const f = V.fit(st), [lo, pOwn, hi] = gpu().power, w = Math.max(lo, Math.min(hi, Math.round((f.own + f.by * mhzAt(py) * (mvAt(px) / 1000) ** 2) / 5) * 5)), near10 = [pOwn, Math.round(w / 25) * 25].find((q) => q >= lo && q <= hi && Math.abs(q - w) <= 5); return edit((t) => { const v = e.altKey ? w : near10 ?? w; t.gpu.power = v === pOwn ? null : v; }); }
      const by = Math.round((drag.y - py) / (H - T - B) * (y1 - y0) / STEP) * STEP;
      const side = drag.how === "uv" && (drag.side || Math.abs(px - drag.x) > 14);
      if (!by && !side && !drag.moved) return;
      drag.moved = true; drag.side = side;
      const raw = drag.from + (drag.y - py) / (H - T - B) * (y1 - y0);
      if (drag.some) moveSome(drag, by);
      else if (drag.how === "uv") { const i = side ? across(e, px) : drag.i, to = snap(e, i, raw); sel = i; edit((t) => undervolt(t.gpu, i, to)); }
      else if (drag.how === "top") { edit((t) => twoParts(t.gpu, drag, { level: snap(e, drag.i, raw) })); const f = corner(d().gpu); sel = f >= 0 ? f : drag.i; }
      else if (drag.how === "rise") edit((t) => twoParts(t.gpu, drag, { rise: Math.round((snap(e, drag.i, raw) - drag.from) / STEP) * STEP }));
      else if (drag.how === "all") edit((t) => moveAll(t.gpu, drag, Math.round((snap(e, drag.i, raw) - drag.from) / STEP) * STEP));
      else {
        // a handle also goes sideways, as far as its neighbours; the ends stay where they are
        const l = drag.was, n = l.findIndex(([k]) => k === drag.i); drag.side ||= Math.abs(px - drag.x) > 14;
        const i = !drag.side || isEnd(drag.i) ? drag.i : Math.max(l[n - 1][0] + 1, Math.min(l[n + 1][0] - 1, across(e, px)));
        sel = i; setPoint(i, snap(e, i, raw), l.filter((q) => q[0] !== drag.i).map((q) => [...q]));
      }
    });
    const end = () => {
      if (drag && drag.some && drag.moved) settle(drag.some);
      if (drag && drag.pick != null && (!range || range[0] === range[1])) range = null;
      drag = snapped = null; repaint();
    };
    svg.addEventListener("pointerup", end); svg.addEventListener("pointercancel", end); svg.addEventListener("pointerleave", () => { over1 = -1; svg.paint(); });
    svg.addEventListener("keydown", (e) => {
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); if (range) dropMarks(...range); else if (tool() === "pt" && handles().includes(sel) && !isEnd(sel)) dropMarks(sel, sel); return; }
      const go = { ArrowLeft: -1, ArrowRight: 1 }[e.key], by = { ArrowUp: STEP, ArrowDown: -STEP }[e.key];
      if (!go && !by) return;
      e.preventDefault();
      if (sel < first) sel = first;
      if (go) { sel = Math.max(first, Math.min(b.length - 1, sel + go)); repaint(); }
      else if (e.shiftKey) { const g = d().gpu; edit((t) => moveAll(t.gpu, { core: g.core, points: { ...g.points } }, by)); } else shape(sel, clock(d().gpu, sel) + by);
    });
    svg.paint = () => {
      const g = d().gpu, l = (st.live || {}).gpu || {}, f = V.fit(st), limit = g.power || gpu().power[1];
      mine.setAttribute("d", line((i) => shown(g, i)));
      const knots = tool() === "pt" ? handles() : tool() === "uv" ? [corner(g)] : [];
      [...nodes.children].forEach((c, k) => { const i = first + k; c.setAttribute("cy", y(shown(g, i)).toFixed(1)); c.setAttribute("class", (i === over1 ? "over" : range && i >= range[0] && i <= range[1] ? "in" : "") + (knots.includes(i) ? " knot" : "")); });
      // the highest clock: a line to pull down
      const top = Math.max(...b.map((_, k) => shown(g, k)));
      cap.setAttribute("d", g.cap ? `M${L} ${y(g.cap)}H${W - R}` : ""); capGrab.setAttribute("d", `M${W - 130} ${y(top)}H${W - R}`);
      capTag.put(g.cap ? App.t("oc.capTag", { n: g.cap }) : App.t("oc.capNone"), W, y(top) - 17, L, W - R);
      // where the power limit ends it: every point of this line takes the same watts
      if (f && limit > f.own) {
        const pts = []; for (let v = v0; v <= v1; v += 6) { const m = (limit - f.own) / f.by / (v / 1000) ** 2; if (m <= y1 && m >= y0) pts.push([x(v), yy(m)]); }
        const p = pts.map((q, k) => (k ? "L" : "M") + q[0].toFixed(1) + " " + q[1].toFixed(1)).join("");
        watt.setAttribute("d", p); wattGrab.setAttribute("d", p);
        over.setAttribute("d", pts.length ? p + `V${H - B}H${W - R}V${T}H${pts[0][0].toFixed(1)}Z` : "");
        if (pts.length) wattTag.put(limit + " W", pts[0][0], T + 12, L, W - 140); else wattTag.hide();
      } else { [watt, wattGrab, over].forEach((q) => q.setAttribute("d", "")); wattTag.hide(); }
      const e = V.land(st, g, (k) => clock(g, k));
      goal.style.display = e ? "" : "none";
      if (e) { goal.setAttribute("transform", `translate(${x(e.mv).toFixed(1)} ${y(e.mhz).toFixed(1)})`); goalTag.put(App.t("oc.landTag", { w: Math.round(e.w) }), x(e.mv) + 92, y(e.mhz) + 24, L, W - R); } else goalTag.hide();
      const i = over1 >= 0 && !drag ? over1 : sel;
      dot.style.display = sel < first ? "none" : "";
      if (sel >= first) { dot.setAttribute("cx", x(b[sel][0])); dot.setAttribute("cy", y(shown(g, sel))); }
      if (i >= first) { const px = x(b[i][0]), py = y(shown(g, i)); cross.setAttribute("d", `M${L} ${py}H${px}V${H - B}`); tx.put(b[i][0] + " mV", px, H - 17, 0, W); ty.put(String(shown(g, i)), L - 24, py); } else { cross.setAttribute("d", ""); tx.hide(); ty.hide(); }
      snapLine.setAttribute("d", snapped ? `M${L} ${y(snapped.mhz)}H${W - R}` : "");
      if (snapped && snapped.label && sel >= 0) snapTag.put(snapped.label, x(b[sel][0]), y(snapped.mhz) - 22, L, W - R); else snapTag.hide();
      band.style.display = range ? "" : "none";
      if (range) { const a = x(b[range[0]][0]) - 4, z = x(b[range[1]][0]) + 4; band.setAttribute("x", a); band.setAttribute("width", z - a); }
      const past = hist.slice(-160).filter((q, k) => k % 4 === 0).map((q) => q.gpu).filter((q) => q.mv >= v0 && q.mv <= v1 && q.mhz >= y0);
      while (trail.children.length < past.length) trail.append(el("circle", { r: 3.5 }));
      [...trail.children].forEach((c, k) => { const q = past[k]; c.style.display = q ? "" : "none"; if (q) { c.setAttribute("cx", x(q.mv).toFixed(1)); c.setAttribute("cy", y(q.mhz).toFixed(1)); c.style.opacity = 0.05 + 0.3 * k / past.length; } });
      const on = l.mhz != null && l.mv != null; now.style.display = on ? "" : "none";
      if (on) { const px = x(Math.max(v0, Math.min(v1, l.mv))), py = y(l.mhz), low = l.mhz < y0; now.setAttribute("transform", `translate(${px.toFixed(1)} ${py.toFixed(1)})`); nowTag.put(`${low ? "↓ " : ""}${l.mhz} MHz · ${l.mv} mV`, px, py - 20, L, W - R); } else nowTag.hide();
    };
    return svg;
  }
  /** a stretch of the curve up or down */
  function moveSome(from, by) {
    const [lo, hi] = gpu().core;
    edit((t) => { t.gpu.points = { ...from.points }; for (let k = from.some[0]; k <= from.some[1]; k++) t.gpu.points[k] = Math.max(lo, Math.min(hi, (from.points[k] ?? from.core) + by)); });
  }
  /** After a stretch was moved a higher voltage may have a lower clock than the one before it: the card would never go there. Those
      points get the clock of the last one that counts, which is what "drag the rest down" in a guide is meant to do. */
  function settle([a, z]) {
    edit((t) => { const b = base(), [lo, hi] = gpu().core; for (let k = Math.max(1, a); k < b.length; k++) { const was = clock(t.gpu, k - 1); if (clock(t.gpu, k) < was) t.gpu.points[k] = Math.max(lo, Math.min(hi, was - b[k][1])); else if (k > z) break; } });
    range = null; sel = Math.max(0, a - 1);
  }
  /** what the draft comes to: the highest clock, the voltage it needs, and what the card would have needed for it by itself */
  function verdict(g) {
    const b = base(), c = b.map((_, k) => Math.min(g.cap || Infinity, clock(g, k))), top = Math.max(...c), i = c.findIndex((v) => v === top), k = b.findIndex((p) => p[1] >= top);
    return { top, mv: b[i][0], own: k < 0 ? null : b[k][0], stock: b[b.length - 1][1] };
  }

  /** the whole curve up or down, its shape stays */
  function moveAll(g, from, by) {
    const [lo, hi] = gpu().core, to = (v) => Math.max(lo, Math.min(hi, v + by));
    g.core = to(from.core); g.points = Object.fromEntries(Object.entries(from.points).map(([i, v]) => [i, to(v)]));
  }

  /* ───── parts ───── */

  /** a slider with its number; `stock` = the value that means "as it came", `get` answers it when nothing is set */
  let alt = false; for (const n of ["keydown", "keyup"]) document.addEventListener(n, (e) => { alt = e.altKey; });
  function slider({ label, tip, min, max, step, get, set, say, stock }) {
    let held = false;
    // the guides say "type +150": the number is a field too
    const num = h("input", { class: "mono tnum", spellcheck: false, "aria-label": label, title: App.t("oc.typeTip"), onFocus: () => { num.value = String(get()); num.select(); },
      onKeydown: (e) => { if (e.key === "Enter") num.blur(); if (e.key === "Escape") { num.value = ""; num.blur(); } },
      onBlur: () => { const v = parseFloat(num.value.replace("−", "-").replace(",", ".")); if (isFinite(v) && v !== get()) set(Math.max(min, Math.min(max, min + Math.round((v - min) / step) * step))); el.paint(); } });
    const r = h("input", { type: "range", class: "rline", min, max, step, "aria-label": label, onPointerdown: () => { held = true; }, onPointerup: () => { held = false; }, onInput: (e) => { const v = +r.value, s = stock(); set(held && !alt && Math.abs(v - s) <= (max - min) * 0.015 ? s : v); } });
    const back = h("button", { class: "fico", text: "↺", title: App.t("tune.toStock"), "aria-label": App.t("tune.toStock"), onClick: () => set(null) });
    const el = h("div", { class: "tset", title: tip }, h("div", { class: "hd" }, h("span", { class: "lb", text: label }), h("span", { class: "sp" }), back, num), r);
    el.paint = () => {
      const v = get();
      if (document.activeElement !== r || +r.value !== v) r.value = v;
      r.style.setProperty("--p", (v - min) / (max - min) * 100 + "%");
      if (document.activeElement !== num) num.value = say(v);
      back.style.visibility = v === stock() ? "hidden" : "";
    };
    return el;
  }
  const signed = (v, unit) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v) + (unit ? " " + unit : "");

  /** The bar at the bottom: what is not applied yet, and Apply. While something is on trial the question stands there instead. */
  function goBar() {
    const text = h("span", { class: "octxt" }), what = h("span", { class: "mono" });
    const go = h("button", { class: "btn acc", text: App.t("oc.apply"), title: App.t("tune.tryTip"), onClick: async () => { go.disabled = true; await apply(tidy(d())); } });
    const no = h("button", { class: "btn ghost", text: App.t("tune.discard"), onClick: () => { remember(); draft = null; range = null; repaint(); } });
    const step = (icon, key, back) => { const b = h("button", { class: "rpbtn", title: App.t(key), "aria-label": App.t(key), onClick: () => undo(back) }, App.icon(icon, 17)); return b; }, un = step("undo", "oc.undo", true), re = step("redo", "oc.redo", false);
    const yes = h("button", { class: "btn acc", text: App.t("oc.waiverYes"), onClick: () => asking4(true) }), nah = h("button", { class: "btn ghost", text: App.t("oc.waiverNo"), onClick: () => asking4(false) });
    const el = h("div", { class: "ocgo" }, h("div", { class: "ocwhat" }, text, what), un, re, no, go, nah, yes);
    el.paint = () => {
      const on = dirty(); [un, re, no, go, what].forEach((x) => { x.style.display = asking4 ? "none" : ""; }); yes.hidden = nah.hidden = !asking4;
      if (asking4) { el.hidden = false; el.classList.add("on"); text.textContent = App.t("oc.waiver"); return; }
      el.hidden = !adv() || ["ram", "drives"].includes(pref().tab) || !st.ready || st.trial != null || !!st.held; el.classList.toggle("on", on);
      text.textContent = App.t(on ? "oc.notYet" : "oc.nothing"); what.textContent = about(on ? draft : st.now || {});
      go.disabled = !on || waiting > 0; no.hidden = !on; un.disabled = !past.length; re.disabled = !ahead.length;
    };
    return el;
  }

  /* ───── graphics card ───── */

  function gpuTab() {
    const g = gpu();
    if (!g) return [App.emptyState(App.t("tune.noGpu"), App.t("tune.noGpuD"))];
    if (g.knobs) return knobCard(g);
    const has = base().length > 0, [pLo, pOwn, pHi] = g.power, top = Math.max(g.top, has ? base()[base().length - 1][1] : 0) + 150;
    const read = V.readings([["w", "power", App.t("tune.power"), (q) => q.gpu.w, "W", pOwn || 350, 0, null, () => d().gpu.power || pOwn], ["temp", "temp", App.t("tune.temp"), (q) => q.gpu.temp, "°C", 95, 83], ["hot", "temp", App.t("tune.hot"), (q) => q.gpu.hot, "°C", 110, 95, App.t("tune.hotTip")], ["vram", "ram", App.t("oc.vram"), (q) => q.gpu.vram, "°C", 110, 95, App.t("oc.vramTip")],
      ["mhz", "clock", App.t("tune.clock"), (q) => q.gpu.mhz, "MHz", g.top || 2100, 0, null, () => d().gpu.cap], ["mv", "volt", App.t("tune.volt"), (q) => q.gpu.mv, "mV", 1100, 0], ["fan", "fans", App.t("tune.fan"), (q) => q.gpu.fan, "%", 100, 0], ["load", "load", App.t("tune.load"), (q) => q.gpu.load, "%", 100, 0]], "gpu", App.t("oc.nowTip"));
    const parts = [
      pHi > pLo ? slider({ label: App.t("tune.powerLimit"), tip: App.t("tune.powerLimitTip"), min: pLo, max: pHi, step: 5, stock: () => pOwn, get: () => d().gpu.power ?? pOwn, set: (v) => edit((t) => { t.gpu.power = v === pOwn ? null : v; }), say: (v) => `${v} W · ${Math.round(v / pOwn * 100)}%` }) : null,
      slider({ label: App.t("tune.cap"), tip: App.t("tune.capTip"), min: 900, max: top, step: STEP, stock: () => top, get: () => d().gpu.cap ?? top, set: (v) => edit((t) => { t.gpu.cap = v == null || v >= top ? null : v; }), say: (v) => (v >= top ? App.t("tune.none") : v + " MHz") }),
      slider({ label: App.t("tune.core"), tip: App.t("tune.coreTip"), min: -300, max: 300, step: STEP, stock: () => 0, get: () => d().gpu.core, set: (v) => edit((t) => moveAll(t.gpu, { core: t.gpu.core, points: { ...t.gpu.points } }, (v || 0) - t.gpu.core)), say: (v) => signed(v, "MHz") }),
      // the driver counts transfers, two per clock: shown as the clock, the way other tuning programs do
      g.memory && g.memory[1] > 0 ? slider({ label: App.t("tune.mem"), tip: App.t("tune.memTip"), min: Math.max(g.memory[0] / 2, -500), max: Math.min(g.memory[1] / 2, 1500), step: 25, stock: () => 0, get: () => d().gpu.mem / 2, set: (v) => edit((t) => { t.gpu.mem = (v || 0) * 2; }), say: (v) => signed(v, "MHz") }) : null,
    ].filter(Boolean);
    const test = gpuTest(), side = h("div", { class: "tstack" }, h("section", { class: "card2 tside" }, h("div", { class: "hd" }, h("b", { text: App.t("oc.limits") })), parts), test);
    let left;
    if (has) {
      const c = curve(), b = base();
      const seg = h("div", { class: "seg", title: App.t("oc.toolTip") }, TOOLS.map((k) => h("button", { "data-k": k, text: App.t("oc.tool." + k), title: App.t("oc.tool." + k + "D"), onClick: () => { pref().tool = k; App.persist(); repaint(); } })));
      const clear = h("button", { class: "btn sm ghost", text: App.t("oc.reset"), title: App.t("oc.resetTip"), onClick: () => edit((t) => { t.gpu.points = {}; t.gpu.core = 0; t.gpu.cap = null; }) });
      // the picked point in numbers: what the mouse does can be typed
      const field = (unit, ph, put) => { const i = h("input", { class: "field mono", inputmode: "numeric", placeholder: ph, "aria-label": unit, title: App.t("oc.typeTip"), onFocus: () => i.select(), onKeydown: (e) => { if (e.key === "Enter") put(i); if (e.key === "Escape") i.blur(); }, onBlur: () => { if (i.value.trim()) put(i); } }); return i; };
      const nearest = (mv) => { let k = 0; b.forEach((p, j) => { if (Math.abs(p[0] - mv) < Math.abs(b[k][0] - mv)) k = j; }); return k; };
      const bad = (i) => { App.toast(App.t("oc.recipeBad"), "err"); i.value = ""; i.blur(); };
      const mvIn = field("mV", "850", (i) => { const a = parseFloat(i.value.replace(",", ".")), mv = a < 2 ? a * 1000 : a; if (!(mv >= b[0][0] && mv <= b[b.length - 1][0])) return bad(i); const k = nearest(mv); if (k !== sel) { sel = k; range = null; } i.value = b[k][0]; if (document.activeElement === i) mhzIn.focus(); repaint(); });
      const mhzIn = field("MHz", "1800", (i) => { const z = parseFloat(i.value); if (sel < 0 || !(z >= 300) || Math.abs(z - b[sel][1]) > gpu().core[1]) return bad(i); if (Math.abs(z - clock(d().gpu, sel)) >= STEP / 2) shape(sel, z); i.blur(); repaint(); });
      const nudge = (icon, by) => h("button", { class: "rpbtn", text: icon, "aria-label": `${by} MHz`, title: signed(by, "MHz"), onClick: () => shape(sel, clock(d().gpu, sel) + by) }), less = nudge("−", -STEP), more = nudge("+", STEP), off = h("span", { class: "mono muted" });
      const drop = h("button", { class: "btn sm", text: App.t("oc.drop"), title: App.t("oc.dropTip"), onClick: () => dropMarks(sel, sel) }), smooth = h("button", { class: "btn sm acc", text: App.t("oc.bend"), title: App.t("oc.bendTip"), onClick: () => bend(...range) });
      const est = h("div", { class: "ocest" }), say = h("p", { class: "tbad" });
      left = h("section", { class: "card2 tleft" }, h("div", { class: "hd" }, h("b", { text: App.t("tune.curve") }), h("span", { class: "sp" }), h("span", { class: "muted", text: App.t("oc.drag"), title: App.t("oc.pickMore") }), seg), c,
        h("div", { class: "ocpoint" }, h("span", { class: "lb", text: App.t("oc.point") }), mvIn, h("span", { class: "muted", text: "mV" }), less, mhzIn, more, h("span", { class: "muted", text: "MHz" }), off, h("span", { class: "sp" }), drop, smooth, clear), est, say);
      left.paint = () => {
        c.paint();
        const g = d().gpu, v = verdict(g), save = v.own == null ? 0 : v.own - v.mv, plain = same(tidy(d()).gpu, STOCK.gpu), on = sel >= 0 && sel < b.length && !range;
        [...seg.children].forEach((x) => x.classList.toggle("on", x.dataset.k === tool()));
        if (document.activeElement !== mvIn) mvIn.value = on ? b[sel][0] : ""; if (document.activeElement !== mhzIn) mhzIn.value = on ? clock(g, sel) : "";
        drop.hidden = !(on && tool() === "pt" && handles().includes(sel) && !isEnd(sel)); smooth.hidden = !range;
        [less, more].forEach((x) => { x.disabled = !on; }); mhzIn.disabled = !on; off.textContent = on ? App.t("oc.vsStock", { v: signed(delta(g, sel)) || "±0" }) : range ? App.t("oc.range", { a: b[range[0]][0], b: b[range[1]][0] }) : ""; clear.hidden = !g.core && !g.cap && !Object.keys(g.points).length;
        // only a warning, and only when it is due
        const far = !plain && (save > 125 || v.top - v.stock > 150); say.textContent = far ? App.t("oc.v.far") : ""; say.hidden = !far;
        const e = V.land(st, g, (k) => clock(g, k)), s = V.land(st, STOCK.gpu, (k) => b[k][1]), sig = JSON.stringify([e, s]);
        if (est.sig === sig) return;
        est.sig = sig;
        const cell = (label, now, was, unit) => { const by = Math.round(now) - Math.round(was); return h("div", { class: "oce" }, h("span", { class: "muted", text: label }), h("b", { class: "mono", text: `${Math.round(now)} ${unit}` }), h("span", { class: "mono" + (by ? "" : " muted"), text: by ? signed(by, unit) : App.t("oc.asStock") })); };
        est.replaceChildren(...(e ? [h("span", { class: "lb", text: App.t("oc.est"), title: App.t("oc.estTip") }), cell(App.t("tune.clock"), e.mhz, s.mhz, "MHz"), cell(App.t("tune.volt"), e.mv, s.mv, "mV"), cell(App.t("tune.power"), e.w, s.w, "W")] : [h("span", { class: "muted", text: App.t("oc.noEst") })]));
      };
    } else left = h("section", { class: "card2 tleft" }, h("p", { class: "muted", text: App.t("tune.noCurve") }));
    paints = [left, ...parts, test, read];
    return [h("div", { class: "tcols" }, left, side), read];
  }

  /** the readings of a card that is not NVIDIA's: rows it has no sensor for stay out */
  function cardReadings(g) {
    const has = (k) => { const l = (st.live || {}).gpu; return !l || l[k] != null; }, w = (knob("gpu", "power") || {}), top = (knob("gpu", "clock") || {}), watts = w.unit === "W" ? w.own : 300;
    return V.readings([["w", "power", App.t("tune.power"), (q) => q.gpu.w, "W", watts, 0], ["temp", "temp", App.t("tune.temp"), (q) => q.gpu.temp, "°C", 95, 88], ["hot", "temp", App.t("tune.hot"), (q) => q.gpu.hot, "°C", 110, 100, App.t("tune.hotTip")], ["vram", "ram", App.t("oc.vram"), (q) => q.gpu.vram, "°C", 110, 100, App.t("oc.vramTip")],
      ["mhz", "clock", App.t("tune.clock"), (q) => q.gpu.mhz, "MHz", top.own > 500 ? top.own : 3000, 0], ["mv", "volt", App.t("tune.volt"), (q) => q.gpu.mv, "mV", 1200, 0], ["fan", "fans", App.t("tune.fan"), (q) => q.gpu.fan, "%", 100, 0], ["load", "load", App.t("tune.load"), (q) => q.gpu.load, "%", 100, 0]].filter((r) => r[0] === "temp" || has(r[0])), "gpu", App.t("oc.nowTip"));
  }
  /** a card with a handful of settings instead of a curve (AMD, Intel), or none at all: then only what it reads */
  function knobCard(g) {
    const rows = g.knobs.map((k) => knobRow("gpu", k)), test = gpuTest(), read = cardReadings(g), v = knob("gpu", "volt");
    const main = rows.length ? h("section", { class: "card2 tleft" }, h("div", { class: "hd" }, h("b", { text: App.t("oc.settings") }), h("span", { class: "sp" }), fresh("gpu"), back("gpu")), h("p", { class: "muted", text: App.t(v && v.lo < v.own ? "oc.knobsVolt" : "oc.knobsClock") }), rows)
      : h("section", { class: "card2 tleft ocno" }, h("div", { class: "hd" }, App.icon("card", 22), h("b", { text: App.t("oc.noCpu", { name: g.name }) })), h("p", { class: "muted", text: App.t("oc.noKnobs") }));
    main.paint = () => rows.forEach((r) => r.paint());
    paints = [main, test, read];
    return [h("div", { class: "tcols" }, main, h("div", { class: "tstack" }, test)), read];
  }
  const back = (dev) => h("button", { class: "btn sm ghost", text: App.t("oc.allStock"), onClick: () => edit((t) => { t[dev].set = {}; }) });

  function gpuTest() {
    const LONG = 60, text = h("p", { class: "muted" }), bar = h("div", { class: "tscan" }, Array.from({ length: 30 }, () => h("i")));
    const b = h("button", { class: "btn", title: App.t("tune.testTip"), onClick: () => (load ? end("stop") : begin()) });
    const el = h("section", { class: "card2 tside" }, h("div", { class: "hd" }, h("b", { text: App.t("tune.test") }), h("span", { class: "sp" }), b), h("p", { class: "muted", text: App.t("oc.testD") }), bar, text);
    const end = (why) => {
      if (!load) return;
      const l = load; load = null;
      l.w.end(); clearInterval(l.t);
      // a full load on this card: what the estimate is made of
      const q = l.full.slice(-20), avg = (k) => q.reduce((a, x) => a + x[k], 0) / q.length;
      if (q.length >= 10 && avg("mv") > 0) { const all = (pref().cal || []).filter((c) => c.id !== gpu().id || Math.abs(c.mv - avg("mv")) > 25); pref().cal = [...all, { id: gpu().id, mhz: Math.round(avg("mhz")), mv: Math.round(avg("mv")), w: Math.round(avg("w")) }].slice(-6); App.persist(); }
      l.show(why); repaint();
    };
    const begin = () => {
      const got = (m) => { if (load !== me) return; if (m.none) return end("none"); if (m.lost) return end("lost"); Object.assign(me, m); if (m.bad) end("bad"); };
      const me = load = { at: performance.now(), bad: 0, checks: 0, hot: 0, watts: 0, full: [], end, show: (why) => {
        said = why === "stop" ? "" : App.t("tune.test." + why, { n: me.bad, hot: Math.round(me.hot), w: Math.round(me.watts) });
        el.bad = why !== "ok" && why !== "stop";
      } };
      said = ""; el.bad = false;
      me.w = App.TuneLoad("core", got);
      me.t = setInterval(() => {
        const l = (st.live || {}).gpu || {};
        me.hot = Math.max(me.hot, l.hot || l.temp || 0); me.watts = Math.max(me.watts, l.w || 0);
        if (l.load >= 90 && l.mhz && l.mv && performance.now() - me.at > 5000) me.full.push({ mhz: l.mhz, mv: l.mv, w: l.w });
        if (me.hot >= HOT()) return end("heat");
        if (performance.now() - me.at > LONG * 1000) end(me.checks ? "ok" : "none"); else repaint();
      }, 500);
      repaint();
    };
    el.paint = () => {
      const p = load ? (performance.now() - load.at) / LONG / 1000 : 0;
      b.textContent = App.t(load ? "tune.stop" : "tune.testGo");
      bar.hidden = !load; [...bar.children].forEach((x, i) => { x.style.opacity = i / 30 < p ? 0.4 + 0.6 * i / 30 : 0.1; });
      text.textContent = load ? App.t("tune.testing", { s: Math.max(0, Math.ceil(LONG * (1 - p))) }) : said; text.hidden = !text.textContent; text.classList.toggle("tbad", !load && !!el.bad);
    };
    return el;
  }

  /* ───── page ───── */

  let paints = [], built = "";

  function bars() {
    const text = h("span"), yes = h("button", { class: "btn acc" }), no = h("button", { class: "btn" });
    const el = h("div", { class: "montrial", role: "status", hidden: true }, text, h("span", { class: "sp" }), yes, no);
    let trial = false;
    yes.onclick = () => send(trial ? "tune-keep" : "tune-resume", "true"); no.onclick = () => { draft = null; send(trial ? "tune-keep" : "tune-resume", "false"); };
    el.paint = () => {
      trial = st.trial != null;
      el.hidden = (!trial && !st.held) || App.TuneAuto.busy();
      yes.textContent = App.t(trial ? "tune.keep" : "tune.again"); no.textContent = App.t(trial ? "mon.back" : "tune.stay");
      text.textContent = trial ? App.t("tune.trial", { n: Math.max(0, Math.round(st.trial)) }) : st.held ? App.t("tune.held." + st.held) : "";
    };
    return el;
  }

  const RANK = ["quiet", "same", "max"], goalOf = (p) => (p.made && p.made.goal) || "";
  /** the row of saved profiles: in Advanced all of them (stock, what was measured, the user's own), in Simple only the own ones, as the
      others are the cards above */
  function profileBar() {
    const el = h("div", { class: "ocprofs" });
    let was = "";
    el.paint = () => {
      const kept = tidy(st.kept || {}), stock = same(kept, STOCK), p = (st.profiles || []).find((x) => x.name === st.active), sig = JSON.stringify([st.profiles, st.active, stock, p && !same(tidy(p.tune), kept)]);
      if (sig === was) return;
      was = sig;
      const all = [...(st.profiles || [])].sort((a, b) => (RANK.indexOf(goalOf(a)) + 1 || 9) - (RANK.indexOf(goalOf(b)) + 1 || 9)), mine = adv() ? all : all.filter((x) => !goalOf(x));
      const items = mine.map((x, i) => ({ id: x.name, name: x.name, icon: goalOf(x) || null, sep: adv() && (i === 0 || !goalOf(x) && !!goalOf(mine[i - 1])), title: about(x.tune) + (goalOf(x) ? " · " + App.t("oc.measured", { d: App.date(x.made.at / 1000) }) : "") }));
      const here = p && mine.includes(p) ? p : null;
      el.replaceChildren(App.ui.saved({ cap: App.t(adv() ? "rgb.profiles" : "oc.own"), items: adv() ? [{ id: "", name: App.t("tune.stock"), icon: "stock", title: App.t("tune.stockTip") }, ...items] : items,
        active: here ? here.name : adv() && stock ? "" : null, dirty: !!here && !same(tidy(here.tune), kept), dirtyTip: App.t("rgb.profileDirty"),
        onPick: (n) => { const x = mine.find((q) => q.name === n); draft = null; apply(x ? x.tune : STOCK, x && x.name); },
        onSave: here ? () => send("tune-save", here.name) : null, addTip: App.t("tune.addTip"), placeholder: App.t("rgb.profileName"),
        onAdd: (n) => { if (dirty() || st.trial != null) { App.toast(App.t("tune.keepFirst"), "err"); was = ""; return repaint(); } send("tune-save", n); },
        delTip: App.t("rgb.profileDel"), onDelete: here ? () => send("tune-delete", here.name) : null }));
    };
    return el;
  }
  /** a profile in a few numbers */
  function about(t) {
    const { gpu: g, cpu: c } = tidy(t);
    return [g.power && g.power + " W", g.cap && "≤ " + g.cap + " MHz", g.core && signed(g.core, "MHz"), Object.keys(g.points).length && App.t("tune.curve"), g.mem && "VRAM " + signed(g.mem / 2, "MHz"), ...Object.entries(g.set).map(([k, v]) => { const q = knob("gpu", k); return q && `${knobName("gpu", q)} ${sayKnob(q, v)}`; }),
      c.co.length && "CO " + signed(Math.round(c.co.reduce((a, b) => a + b, 0) / c.co.length)), ...Object.entries(c.set).map(([k, v]) => { const q = knob("cpu", k); return q && (k === "ppt" ? `CPU ${v} W` : `CPU ${knobName("cpu", q)} ${sayKnob(q, v)}`); })].filter(Boolean).join(" · ") || App.t("tune.stock");
  }

  const kit = { knobs, knob, knobRow, knobName, sayKnob, fresh, back, agreed, agree, st: () => st, call, send, refresh, repaint: () => repaint(), tidy, about, apply, d, edit, same, signed, slider, pref, picked: () => goal, pick: (g) => { goal = g; repaint(); }, profiles: profileBar };

  const toTab = (k) => { if (App.TuneAuto.busy()) return App.toast(App.t("oc.busy")); pref().level = "adv"; pref().tab = k; App.persist(); draw(); };
  /** the shortcut that goes through the profiles, like the performance key of a laptop */
  function keyRow() {
    const el = h("div", { class: "card2 sopts fs-opts" });
    App.RecUI.ensureLoaded().then(() => el.append(App.RecUI.shortcutRow("key.tune", "key.tuneTip", "tune_hotkey"))).catch(() => {});
    return el;
  }
  /** a notebook without its plug: another profile, or none */
  function batteryRow() {
    const sel = h("select", { class: "field", "aria-label": App.t("oc.battery"), onChange: () => send("tune-battery", JSON.stringify(sel.value === "=" ? null : sel.value.slice(1))) }), chip = h("span", { class: "chip on", text: App.t("oc.battery.now") });
    const el = h("div", { class: "card2 sopts fs-opts", hidden: true }, h("div", { class: "srow ocbat", title: App.t("oc.batteryTip") }, h("span", { class: "lb", text: App.t("oc.battery") }), h("span", { class: "sp" }), chip, sel));
    let was = "";
    el.paint = () => {
      const b = st.battery || {}, names = (st.profiles || []).map((p) => p.name), sig = JSON.stringify([names, b.profile]);
      el.hidden = !b.has; chip.hidden = !b.used;
      if (sig === was) return;
      was = sig; sel.replaceChildren(...[["=", App.t("oc.battery.same")], ["#", App.t("tune.stock")], ...names.map((n) => ["#" + n, n])].map(([v, t]) => h("option", { value: v, text: t }))); sel.value = b.profile == null ? "=" : "#" + b.profile;
    };
    return el;
  }
  function simple() {
    if (!gpu() || !App.TuneAuto.can(kit)) return gpuTab();
    const [els, ps] = App.TuneAuto.view(kit);
    paints = ps;
    return els;
  }

  const more = (make) => { const m = make(kit); paints = m.paints; return m.els; };

  function draw() {
    const warn = h("span", { class: "chip warn", hidden: true }), ab = h("span", { class: "chip warn", text: "MSI Afterburner", title: App.t("tune.abTip"), hidden: true });
    const levels = App.ui.segc([["simple", App.t("rgb.simple")], ["adv", App.t("rgb.advanced")]], adv() ? "adv" : "simple", (v) => { if (App.TuneAuto.busy()) return App.toast(App.t("oc.busy")); pref().level = v; App.persist(); draw(); });
    const old = h("button", { class: "chip hot", text: App.t("fps.update"), title: App.t("tune.updateTip"), hidden: true, onClick: async () => { old.disabled = true; try { await api.invoke("helper_install"); } catch (e) { const m = App.installError(e); if (m) App.toast(m, "err"); } old.disabled = false; poll(); } });
    const head = h("div", { class: "eqhead" }, h("h1", { text: App.t("nav.tune") }), levels, old, ab, warn, h("span", { class: "sp" }), h("button", { class: "fico fmore", text: "⋯", title: App.t("fans.more"), "aria-label": App.t("fans.more"), onClick: (e) => App.ctxMenu(e, [[App.t("fans.off"), turnOff]]) }));
    const b = bars(), go = goBar(), body = h("div", { class: "tbody" }), p = adv() ? profileBar() : null, dev = V.devices(() => st, adv() ? pref().tab : null, toTab), key = keyRow(), bat = batteryRow(), drv = V.drives(call);
    built = "";
    repaint = () => {
      // the tab is built when the hardware is known, and again only if there is other hardware
      const sig = st.ready ? JSON.stringify([gpu() && gpu().id, base().length, cpu() && cpu().co && 1, (st.bios || {}).co, knobs("gpu").map((k) => k.k), knobs("cpu").map((k) => k.k), (st.ram || []).length]) : "wait";
      if (sig !== built) {
        built = sig;
        paints = [];
        body.replaceChildren(...(!adv() ? (!st.ready ? [h("p", { class: "muted twait", text: App.t("tune.wait") })] : simple()) : pref().tab === "ram" ? more(App.TuneRam) : pref().tab === "drives" ? [drv] : !st.ready ? [h("p", { class: "muted twait", text: App.t("tune.wait") })] : pref().tab === "cpu" ? more(App.TuneCpu) : gpuTab()));
      }
      old.hidden = st.current !== false; ab.hidden = !st.afterburner;
      warn.hidden = !st.error; warn.textContent = App.t("tune.err"); warn.title = st.error || "";
      [b, go, p, dev, bat, ...paints].forEach((x) => x && x.paint && x.paint());
      drv.paint(!!st.ready);
    };
    page.replaceChildren(h("div", { class: "fans tune" }, head, h("div", { class: "fbody" }, h("div", { class: "tpage" }, ...(adv() ? [p, dev, body, bat, key] : [body, dev, bat, key]), h("div", { class: "ocfoot" }, b, go)))));
    repaint();
  }

  async function poll() {
    if (S.view !== "tune" || document.hidden || App.TuneAuto.busy()) return;      // the search reads by itself
    const before = asked;
    try {
      const n = await call("tune-status");
      if (S.view !== "tune" || waiting || before !== asked) return;
      const note = n.note !== st.note ? n.note : "", gate = !n.enabled || !n.installed;
      st = { ...n, live: st.live || n.live, memory: st.memory || n.memory };
      if (gate) return render();
      if (note) App.toast(App.t("tune.note." + note));
      repaint();
    } catch { /* the recorder may be restarting: next second */ }
  }
  function stop() { clearInterval(timer); clearInterval(reading); timer = reading = 0; if (load) load.end("stop"); App.TuneAuto.stop(); }

  async function turnOff() {
    try { await call("tune-enable", "false"); draft = null; App.toast(App.t("tune.offDone"), "ok"); } catch (e) { toast(e); }
    render();
  }

  function gate(busy, error) {
    stop();
    const cannot = !st.current && !st.can_install;
    page.replaceChildren(App.emptyState(App.t("tune.gate"), error || (cannot ? App.t("fans.noBuild") : App.t("tune.gateD")), busy || cannot ? null : App.t("fps.on"), async () => {
      gate(true);
      try {
        if (!st.current) await api.invoke("helper_install");
        await call("tune-enable", "true");
        await render();
      } catch (e) { gate(false, App.installError(e) || null); }
    }));
    const b = page.querySelector(".empty button");
    if (b && !st.current) b.title = App.t("tune.updateTip");
  }

  async function render() {
    page = App.$("#v-tune");
    try { st = await call("tune-status"); } catch {
      if (S.view !== "tune") return;
      stop();
      page.replaceChildren(App.emptyState(App.t("st.off"), App.t("tune.noRec"), App.t("st.start"), async (e) => {
        e.currentTarget.disabled = true;
        try { await api.invoke("recorder_launch"); } catch (err) { toast(err); }
        for (let i = 0; i < 10 && S.view === "tune"; i++) { await new Promise((r) => setTimeout(r, 1000)); if (await call("tune-status").catch(() => null)) break; }
        if (S.view === "tune") render();
      }));
      return;
    }
    if (S.view !== "tune") return;
    if (!st.enabled || !st.installed) return gate();
    draw();
    clearInterval(timer);
    timer = setInterval(poll, 1000);
    clearInterval(reading); reading = setInterval(live, 250);
  }

  return { render, leave: stop, kit };
})();
