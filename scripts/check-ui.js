/* Click tests for the app's pages: node scripts/check-ui.js [part of a test's name] [--show]
   Opens ui/index.html in a headless Edge (every Windows has one) with a made-up PC behind it (ui-test/mock.js,
   ui-test/demo-pc.json), clicks through it and fails on: a wrong result, any JavaScript error, a command the made-up PC
   does not know. Never touches the running Buffer or its settings. --show opens a real window. Takes about 15 s. */
const fs = require("fs"), path = require("path"), os = require("os"), { spawn } = require("child_process"), { pathToFileURL } = require("url");

const LANGS = ["en", "pl", "de", "es", "fr", "uk", "tr", "ja", "zh"];
const pages = async () => {
  const wide = (v) => { const e = document.documentElement; T.ok(e.scrollWidth <= innerWidth + 1, v + " is wider than the window"); };
  for (const v of ["eq", "snd", "rgb", "fans", "fps", "tune", "mon", "set", "lib"]) { await T.go(v); wide(v); }
  await T.go("set");
  for (let i = 0; i < T.all("#v-set .tabs button").length; i++) { T.all("#v-set .tabs button")[i].click(); await T.sleep(150); wide("settings tab " + i); }
  for (const v of ["rgb", "fans", "fps", "tune", "mon"]) {
    await T.go(v);
    T.btn("#v-" + v, App.t("rgb.advanced")).click(); await T.sleep(500); wide(v + " Advanced");
    T.btn("#v-" + v, App.t("rgb.simple")).click(); await T.sleep(300);
  }
  await T.go("tune"); T.btn("#v-tune", App.t("rgb.advanced")).click(); await T.sleep(200); for (const k of ["gpu", "cpu", "ram", "drives"]) { T.q(`#v-tune .ocdev[data-dev="${k}"]`).click(); await T.sleep(150); wide("tuning " + k); }
  // a key without a text shows as the key itself
  const raw = T.all("#app button, #app span, #app b, #app h1, #app h2, #app p").filter((e) => !e.children.length && App.locales.en.t[e.textContent.trim()] !== undefined);
  T.eq(raw.map((e) => e.textContent), [], "text keys on the page");
};

/** name -> [runs in the page, saved state to start from] */
const TESTS = {
  ...Object.fromEntries(LANGS.map((l) => ["every page opens, " + l, [pages, { settings: { lang: l } }]])),

  "first start: the setup wizard opens": [async () => { await T.until(() => T.q(".wz"), "wizard"); }, { settings: { onboarded: false } }],

  "FPS: add, refuse a taken name, delete, undo, reset": [async () => {
    await T.go("fps"); T.btn("#v-fps", "Advanced").click(); await T.sleep(200);
    const start = T.chips("#v-fps");
    await T.add("#v-fps", "Mine");
    T.eq(T.chips("#v-fps"), [...start, "Mine"], "presets after adding");
    await T.add("#v-fps", "mine"); await T.toast("mine");
    T.eq(__mock.pc["recorder_cmd:fps-status"].settings.presets.length, start.length, "presets saved");
    T.q("#v-fps .saved input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await T.del("#v-fps"); T.eq(T.chips("#v-fps"), start, "presets after deleting");
    await T.undo(); T.eq(T.chips("#v-fps"), [...start, "Mine"], "presets after Undo");
    const s = __mock.pc["recorder_cmd:fps-status"].settings; T.eq(s.active, s.presets.length, "the preset shown after Undo");
    T.all("#toast .t").forEach((t) => t.remove());
    T.all("#v-fps .saved .chip")[1].click(); await T.sleep(200); await T.del("#v-fps");
    T.btn("#v-fps .fpsed", "⋯").click(); await T.sleep(50); T.btn(".navmenu", App.t("fps.reset")).click(); await T.sleep(250);
    T.eq(T.chips("#v-fps"), [...start, "Mine"], "reset brings Buffer's back and keeps mine");
  }],

  "FPS: a click does not rebuild the cards, a late answer does not undo a click": [async () => {
    await T.go("fps");
    await T.keeps("#v-fps .fmodes button", "the row of presets", (c) => { c[2].click(); });
    const r = T.q("#v-fps .fpsopts input[type=range]"); r.value = 180; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); await T.sleep(100); T.eq(__mock.pc["recorder_cmd:fps-status"].settings.size, 180, "size");
    __mock.wait = 150;
    const c = T.all("#v-fps .fmodes button"); c[1].click(); await T.sleep(40); c[3].click(); await T.sleep(700);
    T.ok(c[3].classList.contains("on"), "the last click must win");
  }],

  "FPS: the frame rate can be hidden, memory has its numbers, the last one stays": [async () => {
    App.P.fps = { level: "adv" }; await T.go("fps"); const s = () => __mock.pc["recorder_cmd:fps-status"].settings, chip = (n) => T.all("#v-fps .fpsopt .chip").find((b) => b.textContent === App.t("fps.part." + n));
    T.all("#v-fps .saved .chip")[2].click(); await T.sleep(200);
    await T.keeps("#v-fps .fpsln", "the lines", async () => { chip("now").click(); await T.sleep(100); });
    T.eq(s().presets[1].lines[0].rate, false, "hidden"); T.ok(chip("low").disabled, "the last number stays");
    T.btn("#v-fps .fpsed", "+ " + App.t("fps.addLine")).click(); await T.sleep(50); T.btn(".navmenu", App.t("fps.part.ram")).click(); await T.sleep(200);
    chip("total").click(); await T.sleep(100); T.eq(s().presets[1].lines[1].show, ["used"], "RAM without the total"); T.ok(chip("used").disabled, "one number of memory stays");
    const r = T.all("#v-fps .fpsopts input[type=range]"); T.eq(r.length, 3, "size, background, text"); r[2].value = 40; r[2].dispatchEvent(new Event("input")); r[2].dispatchEvent(new Event("change")); await T.sleep(100); T.eq(s().text, 40, "text");
  }],

  "Fans: the airflow simulation starts, also with fans side by side blowing both ways": [async () => {
    const s = __mock.pc.fans_status.setup, c = s.controls.filter((x) => !x.hidden); s.layout = { [c[0].id]: "front1,front2", [c[1].id]: "top1,top2,top3" }; s.flow = { top1: "in", top2: "in", top3: "out" };
    const warned = [], warn = console.warn; console.warn = (...a) => { warned.push(a.join(" ")); warn(...a); };
    App.P.fans = { level: "adv", simQ: "low", stageMore: true }; await T.go("fans"); await T.sleep(1500);
    T.eq(warned.filter((w) => w.includes("fluid")), [], "the simulation (a PC without a graphics card uses the estimate)");
    T.eq(T.all("#v-fans .fsimlb").filter((l) => l.offsetHeight || App.FansCFD.supported()).every((l) => l.querySelector("span").textContent && l.querySelector("select")), true, "every dropdown has its name");
  }],

  "OC: a change is applied, kept, saved, and stock is one click": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; await T.go("tune"); const t = __mock.tune, sl = (n) => T.all("#v-tune .tset").find((e) => e.textContent.includes(App.t(n))).querySelector("input[type=range]"), go = () => T.btn("#v-tune .ocgo", App.t("oc.apply"));
    T.ok(go().disabled && go().offsetHeight, "Apply shows, with nothing to apply yet");
    await T.keeps("#v-tune .tset, #v-tune svg, #v-tune .ocdev, #v-tune .ocrow", "the page", async () => { for (const [n, v] of [["tune.cap", 1605], ["tune.core", 120]]) { const r = sl(n); r.value = v; r.dispatchEvent(new Event("input")); } await T.sleep(1200); });
    T.eq([sl("tune.cap").value, t.now.gpu.cap], ["1605", null], "a draft survives the page's refresh and sets nothing"); T.ok(T.q("#v-tune .ocgo").textContent.includes("1605"), "the bar says what is waiting");
    go().click(); await T.until(() => !T.q("#v-tune .montrial").hidden, "the question"); T.eq([t.now.gpu.cap, t.now.gpu.core, t.kept.gpu.cap], [1605, 120, null], "applied, not kept"); T.ok(T.q("#v-tune .ocgo").hidden, "one bar at a time");
    T.btn("#v-tune .montrial", App.t("tune.keep")).click(); await T.until(() => T.q("#v-tune .montrial").hidden, "answered"); T.eq(t.kept.gpu.cap, 1605, "kept");
    await T.add("#v-tune", "Mine"); await T.until(() => t.profiles.length === 1, "the profile"); T.eq(T.chips("#v-tune").slice(-1), ["Mine"], "its chip");
    T.btn("#v-tune .saved", App.t("tune.stock")).click(); await T.until(() => t.kept.gpu.cap === null, "stock"); T.ok(T.q("#v-tune .montrial").hidden, "stock is not asked about");
    T.btn("#v-tune .saved", "Mine").click(); await T.until(() => t.kept.gpu.core === 120, "the profile again"); T.eq(sl("tune.cap").value, "1605", "its slider");
    T.btn("#v-tune .eqhead", App.t("rgb.simple")).click(); await T.sleep(100); T.eq(T.chips("#v-tune"), ["Mine"], "the same row on the Simple page"); await T.del("#v-tune"); T.eq(t.profiles.length, 0, "deleted there");
  }],

  "OC: profiles in order, measured ones apart from the own": [async () => {
    const t = __mock.tune, m = (goal, w) => ({ goal, at: 1798678097372, base: { rate: 600, w: 338, mhz: 1755, mv: 888, hot: 91, fan: 57 }, got: { rate: 590, w, mhz: 1575, mv: 762, hot: 85, fan: 50 } }), g = (cap) => ({ gpu: { power: null, cap, core: 105, mem: 0 }, cpu: { co: [], ppt: null, tdc: null, edc: null } });
    t.profiles = [{ name: "Mine", tune: g(1605) }, { name: "Max", tune: g(1905), made: m("max", 360) }, { name: "Quiet", tune: g(1575), made: m("quiet", 245) }];
    App.P.tune = { tab: "gpu", level: "adv" }; await T.go("tune"); T.eq(T.chips("#v-tune"), [App.t("tune.stock"), "Quiet", "Max", "Mine"], "order"); T.eq(T.all("#v-tune .savesep").length, 2, "lines between the groups");
    // the estimate comes from what was measured: 245 W at 1575 MHz and 762 mV
    const f = App.TuneView.fit(t), w = f.own + f.by * 1575 * 0.762 ** 2; T.ok(Math.abs(w - 245) < 60, "fits the card: " + Math.round(w)); T.eq(T.all("#v-tune .oce").length, 3, "clock, voltage and power at full load");
  }],

  "OC: the curve stays rising, whatever a drag does; back": [async () => {
    App.P.tune = { tab: "gpu", level: "adv", tool: "pt" }; await T.go("tune"); const t = __mock.tune, svg = T.q("#v-tune .tcurve"), key = (k, shiftKey) => svg.dispatchEvent(new KeyboardEvent("keydown", { key: k, shiftKey }));
    const now = () => t.info.gpu.curve.map((p, i) => p[1] + (t.now.gpu.points[i] ?? t.now.gpu.core)), rises = (c) => c.every((v, i) => !i || v >= c[i - 1]), go = async () => { T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => !T.q("#v-tune .montrial").hidden, "applied"); }, back = async () => { T.btn("#v-tune .montrial", App.t("mon.back")).click(); await T.until(() => !t.trial && T.q("#v-tune .montrial").hidden, "answered"); };
    for (let i = 0; i < 25; i++) key("ArrowRight"); for (let i = 0; i < 9; i++) key("ArrowUp");
    await go(); T.ok(rises(now()), "one point: never falls"); T.eq(now()[126], t.info.gpu.curve[126][1], "the end stays"); await back(); T.eq(t.now.gpu.points, undefined, "back to before");
    T.btn("#v-tune .tleft .seg", App.t("oc.tool.uv")).click(); key("ArrowUp"); await go(); const c = now(); T.ok(rises(c), "undervolt: never falls"); T.eq(new Set(c.slice(60)).size, 1, "flat after the point"); await back();
    key("ArrowUp", true); await T.sleep(50); T.ok(T.all("#v-tune .tnum").some((e) => e.value === "+15 MHz"), "Shift moves all of it");
  }],

  // cgdirector.com "Guide to undervolting your GPU", part B, done with the mouse the way it says
  "OC: a guide for Afterburner, step by step; Ctrl+Z and Ctrl+Y": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; await T.go("tune"); const t = __mock.tune, svg = T.q("#v-tune .tcurve"), b = t.info.gpu.curve, W = 1000, H = 470;
    const v0 = b.find((p) => p[0] >= 650)[0], v1 = b[126][0], box = () => svg.getBoundingClientRect(), X = (mv) => 54 + (mv - v0) / (v1 - v0) * 930;
    const ev = (type, x, y, shiftKey) => { const q = box(); svg.dispatchEvent(new PointerEvent(type, { clientX: q.left + x * q.width / W, clientY: q.top + y * q.height / H, shiftKey, pointerId: 1, bubbles: true })); };
    svg.setPointerCapture = () => {};
    const num = T.all("#v-tune .tset").find((e) => e.textContent.includes(App.t("tune.core"))).querySelector(".tnum"); num.focus(); num.value = "+150"; num.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await T.until(() => num.value === "+150 MHz", "typed offset");
    for (const shift of [true, false]) {        // Afterburner wants Shift for this, here plain dragging does it too
      ev("pointerdown", X(v1), 400, shift); for (let mv = 1200; mv >= 900; mv -= 50) ev("pointermove", X(mv), 400, shift); ev("pointerup", X(900), 400, shift);
      T.ok(T.q("#v-tune .tcurve .band").style.display !== "none", "the picked stretch shows");
    }
    ev("pointerdown", X(1000), 60); ev("pointermove", X(1000), 200); ev("pointermove", X(1000), 430); ev("pointerup", X(1000), 430);
    T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => !T.q("#v-tune .montrial").hidden, "applied");
    const c = b.map((p, i) => p[1] + (t.now.gpu.points[i] ?? t.now.gpu.core)), at = b.findIndex((p) => p[0] >= 900);
    T.eq(new Set(c.slice(at)).size, 1, "clocks from 900 mV on"); T.eq(c[at], b[at - 1][1] + 150, "the clock it stays at"); T.eq(c[60], b[60][1] + 150, "below it the offset stays");
    T.btn("#v-tune .montrial", App.t("mon.back")).click(); await T.until(() => !t.trial && T.q("#v-tune .montrial").hidden, "answered");
    const key = (k) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, ctrlKey: true, bubbles: true })), up = () => svg.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true, bubbles: true }));
    up(); up(); await T.sleep(50); T.eq(num.value, "+30 MHz", "two steps"); key("z"); T.eq(num.value, "+15 MHz", "Ctrl+Z"); key("y"); T.eq(num.value, "+30 MHz", "Ctrl+Y"); key("z"); key("z"); T.eq(num.value, "0 MHz", "all of it back");
    // snapping: close to stock takes stock, Alt does not; sideways holds on to 25 mV
    const i0 = b.findIndex((p) => p[0] >= 850), Y = (mhz) => { const y0 = Math.floor((b.find((p) => p[0] >= 650)[1] - 150) / 100) * 100, y1 = Math.ceil((b[126][1] + 250) / 100) * 100; return 16 + (y1 - mhz) / (y1 - y0) * 420; }, mhzIn = T.all("#v-tune .ocpoint input")[1], mvIn = T.all("#v-tune .ocpoint input")[0], c0 = b[i0][1];
    ev("pointerdown", X(b[i0][0]), Y(c0)); ev("pointermove", X(b[i0][0]), Y(c0 + 90)); T.ok(Math.abs(mhzIn.value - c0 - 90) <= 30, "follows the mouse: " + (mhzIn.value - c0)); ev("pointermove", X(b[i0][0]), Y(c0 + 20)); T.eq(+mhzIn.value, c0, "snaps to stock"); T.ok(T.q("#v-tune .tcurve .snap").getAttribute("d"), "and shows it");
    svg.dispatchEvent(new PointerEvent("pointermove", { clientX: box().left + X(b[i0][0]) * box().width / W, clientY: box().top + Y(c0 + 16) * box().height / H, altKey: true, pointerId: 1, bubbles: true })); T.eq(+mhzIn.value, c0 + 15, "Alt lets go"); ev("pointermove", X(903), Y(c0 + 90)); T.ok(Math.abs(mvIn.value - 900) < 4, "sideways: " + mvIn.value); ev("pointerup", X(903), Y(c0 + 90)); T.ok(!T.q("#v-tune .tcurve .snap").getAttribute("d"), "gone after"); T.btn("#v-tune", App.t("tune.discard")).click();
    ev("pointerdown", X(700), 100); ev("pointerup", X(700), 100); await T.sleep(30); T.eq([T.q("#v-tune .tcurve .dot").style.display, T.q("#v-tune .ocgo").classList.contains("on")], ["none", false], "a click beside the curve grabs nothing");
  }],

  // reported: "grabbing a point on the right moves everything", "you can't delete a point? make a curve between 2 points?"
  "OC: the flat part, the rise and handles move on their own": [async () => {
    App.P.tune = { tab: "gpu", level: "adv", tool: "uv" }; const t = __mock.tune, b = t.info.gpu.curve; t.kept.gpu = { power: null, cap: 1605, core: 120, points: {}, mem: 0 }; t.now.gpu = JSON.parse(JSON.stringify(t.kept.gpu)); await T.go("tune");
    const svg = T.q("#v-tune .tcurve"), v0 = b.find((p) => p[0] >= 650)[0], X = (mv) => 54 + (mv - v0) / (b[126][0] - v0) * 930, y0 = Math.floor((b.find((p) => p[0] >= 650)[1] - 150) / 100) * 100, y1 = Math.ceil((b[126][1] + 250) / 100) * 100, Y = (mhz) => 16 + (y1 - mhz) / (y1 - y0) * 420;
    svg.setPointerCapture = () => {}; const ev = (type, x, y, more) => { const q = svg.getBoundingClientRect(); svg.dispatchEvent(new (type === "contextmenu" ? MouseEvent : PointerEvent)(type, { clientX: q.left + x * q.width / 1000, clientY: q.top + y * q.height / 470, altKey: true, pointerId: 1, bubbles: true, cancelable: true, ...more })); };
    const drag = (k, from, to, k2 = k) => { ev("pointerdown", X(b[k][0]), Y(from)); ev("pointermove", X(b[k][0]), Y((from + to) / 2)); ev("pointermove", X(b[k2][0]), Y(to)); ev("pointerup", X(b[k2][0]), Y(to)); };
    const set = async () => { T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => !T.q("#v-tune .montrial").hidden, "applied"); const g = t.now.gpu, c = b.map((p, i) => Math.min(g.cap || 9999, p[1] + (g.points[i] ?? g.core))); T.ok(c.every((v, i) => !i || v >= c[i - 1]), "never falls"); T.btn("#v-tune .montrial", App.t("mon.back")).click(); await T.until(() => !t.trial && T.q("#v-tune .montrial").hidden, "answered"); return c; };
    const at = (mv) => b.findIndex((p) => p[0] >= mv), knots = () => T.all("#v-tune .tcurve .knot").length, low = at(700);
    drag(at(1150), 1605, 1500); let c = await set(); T.eq([c[126], c[low]], [1500, b[low][1] + 120], "the flat part: only the highest clock");
    drag(low, b[low][1] + 120, b[low][1] + 165); c = await set(); T.eq([c[126], c[low]], [1605, b[low][1] + 165], "the rise: the highest clock stays");
    T.btn("#v-tune .tleft .seg", App.t("oc.tool.pt")).click(); await T.sleep(30); const n0 = knots(), mid = at(760), was = b[mid][1] + 120; T.ok(n0 >= 3 && n0 < 9, "few handles describe it: " + n0);
    drag(mid, was, was - 60); T.eq(knots(), n0 + 1, "one more handle"); c = await set(); T.eq([c[mid], c[126]], [was - 60, 1605], "it moved, the end did not"); T.ok(c[mid - 3] < b[mid - 3][1] + 120 && c[mid - 3] > b[mid - 3][1] + 60, "the curve bends to it");
    drag(mid, was, was - 60); await T.sleep(720); ev("contextmenu", X(b[mid][0]), Y(was - 60)); await T.sleep(30); T.eq(knots(), n0, "taken away"); T.btn("#v-tune", App.t("tune.discard")).click();
    // a stretch: one smooth curve from its first point to its last
    ev("pointerdown", X(700), Y(y0 + 30)); ev("pointermove", X(1000), Y(y0 + 30)); ev("pointerup", X(1000), Y(y0 + 30)); await T.sleep(30); T.btn("#v-tune .ocpoint", App.t("oc.bend")).click(); await T.sleep(30);
    T.ok(T.q("#v-tune .ocgo").classList.contains("on"), "changed"); c = await set(); T.eq(c[126], 1605, "the end is where it was"); T.ok(new Set(c.slice(at(850), at(990))).size > 1, "no longer flat in between");
  }],
  "OC: a point by its numbers": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; await T.go("tune"); const t = __mock.tune, [mv, mhz] = T.all("#v-tune .ocpoint input"), b = t.info.gpu.curve, type = (i, v) => { i.focus(); i.value = v; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); };
    T.ok(mhz.disabled, "no point yet"); type(mv, "0.85"); await T.until(() => !mhz.disabled && Math.abs(mv.value - 850) < 7, "the point"); type(mhz, "1800"); await T.sleep(50);
    T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => t.trial, "applied"); const c = b.map((p, i) => p[1] + (t.now.gpu.points[i] ?? t.now.gpu.core)), i = b.findIndex((p) => p[0] === +mv.value);
    T.ok(Math.abs(c[i] - 1800) < 15 && c[126] === c[i], "1800 MHz at 850 mV and never more");
    type(mv, "abc"); await T.toast(App.t("oc.recipeBad").slice(0, 20));
  }],

  "OC: the gauges follow the card several times a second": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; await T.go("tune"); const t = __mock.tune, w = () => T.q('#v-tune .ocdev[data-dev="gpu"] .ocms').textContent;
    for (const v of [111, 222, 333]) { t.live.gpu.w = v; const at = performance.now(); await T.until(() => w().includes(v + " / 350 W"), v + " W"); T.ok(performance.now() - at < 700, "within half a second or so"); }
    t.live.gpu.mhz = 330; t.live.gpu.mv = 725; await T.until(() => T.q("#v-tune .nowtag").textContent.includes("↓ 330 MHz"), "an idle clock below the graph is said");
    T.all("#v-tune .ocrow")[1].click(); T.eq(T.q("#v-tune .ochist .hd b").textContent, App.t("tune.temp"), "a click shows another reading");
    T.q('#v-tune .ocdev[data-dev="ram"]').click(); await T.sleep(100); T.btn("#v-tune", App.t("oc.m.measure")).click(); await T.until(() => T.q("#v-tune .tbody").textContent.includes("40.1 GB/s"), "the memory's speed"); T.ok(T.q("#v-tune .ocgo").hidden, "nothing to apply here");
  }],

  "Shortcuts: one key alone only when it is allowed": [async () => {
    App.P.tune = { level: "simple" }; await T.go("tune"); const f = () => T.q("#v-tune .keyrow input"); await T.until(f, "the row");
    const press = (code) => f().dispatchEvent(new KeyboardEvent("keydown", { code, key: code, bubbles: true }));
    press("F9"); await T.toast(App.t("hk.needMod")); T.eq(f().value, "", "refused"); App.P.oneKey = true; press("F9"); await T.until(() => f().value === "F9", "taken"); await T.until(() => __mock.pc.recorder_config.tune_hotkey === "F9", "saved");
  }],

  "OC: the search stops at the first mistake and goes two steps back": [async () => {
    App.P.tune = { level: "simple" }; await T.go("tune"); const t = __mock.tune; t.live.gpu.mhz = 1770; t.info.gpu.memory = [0, 0];
    App.TuneLoad = (mode, on) => { let n = 0; const i = setInterval(() => { n++; on({ checks: n, bad: t.now.gpu.core >= 165 ? 1 : 0, made: n * 10, t: n * 20 }); }, 20); return { end: () => clearInterval(i) }; };
    const K = { st: () => t, call: (c, a) => window.__TAURI__.core.invoke("recorder_cmd", { cmd: c + " " + (typeof a === "string" ? a : JSON.stringify(a)) }), refresh: async () => {}, repaint: () => {}, tidy: (x) => ({ gpu: { power: null, cap: null, core: 0, points: {}, mem: 0, ...x.gpu }, cpu: { co: [], ppt: null, tdc: null, edc: null } }) };
    await App.TuneAuto.search(K, "quiet", { quick: 40 });
    T.eq(t.profiles.map((p) => [p.made.goal, p.tune.gpu.core, p.tune.gpu.cap, p.made.end]), [["quiet", 105, 1590, "bad"]], "found"); T.eq([t.trial, App.P.tune.search], [null, undefined], "nothing is left behind");
    await T.until(() => T.q('#v-tune .occard[data-goal="quiet"] .octags .mono'), "the card shows what was measured"); T.q('#v-tune .occard[data-goal="quiet"]').click(); await T.until(() => t.kept.gpu.core === 105, "used"); T.eq(T.all("#v-tune .ocnum").length, 4, "what it changed");
  }],

  "OC: a search the PC did not survive goes on below": [async () => {
    App.P.tune = { level: "simple", search: { goal: "same", at: 195, good: 165 } }; await T.go("tune"); T.ok(T.q("#v-tune .ocpanel").textContent.includes("+195"), "where it broke off"); T.ok(T.q("#v-tune .ocpanel").textContent.includes("+135"), "where it goes on");
    T.btn("#v-tune", App.t("oc.forget")).click(); await T.sleep(50); T.ok(T.q("#v-tune .ocpanel").hidden, "forgotten");
  }],

  // "it was supposed to be universal": the page is built from what the hardware lists
  "OC: an AMD card gets its own sliders and an undervolt search": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; const t = __mock.tune; t.info.gpu = __mock.hw.amd; t.live.gpu = { mhz: 2480, w: 250, temp: 62, hot: 84, load: 99, fan: 40, state: {} }; await T.go("tune");
    const row = (n) => T.all("#v-tune .tset").find((e) => e.textContent.includes(App.t(n))), num = (n) => row(n).querySelector(".tnum"); T.eq(T.all("#v-tune .tset").length, 4, "its four settings"); T.eq([num("tune.volt").value, num("tune.powerLimit").value, num("tune.cap").value], ["1150 mV", "0 %", "2565 MHz"], "as it came");
    T.ok(!T.q("#v-tune .tcurve") && T.btn("#v-tune", App.t("oc.fresh")), "no curve, and said that nobody tried it"); T.ok(!T.q("#v-tune .ocread").textContent.includes(App.t("oc.vram")), "no row for a sensor it has not");
    const v = num("tune.volt"); v.focus(); v.value = "1083"; v.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); await T.sleep(30); T.eq(v.value, "1085 mV", "its steps"); T.ok(T.q("#v-tune .ocgo").textContent.includes("1085 mV"), "said in the bar");
    T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => t.trial, "tried"); T.eq(t.now.gpu.set, { volt: 1085 }, "only what was changed"); await T.until(() => !T.q("#v-tune .montrial").hidden, "the question"); T.btn("#v-tune .montrial", App.t("mon.back")).click(); await T.until(() => !t.trial, "back");
    T.btn("#v-tune .eqhead", App.t("rgb.simple")).click(); await T.sleep(50); T.eq(T.all("#v-tune .occard").length, 4, "the same three goals");
    let bad = false; const tries = []; App.TuneLoad = (m, on) => { const i = setInterval(() => { const s = t.now.gpu.set || {}; tries.push(s.volt || 1150); bad = (s.volt || 1150) < 1090; on({ checks: 9, bad: bad ? 1 : 0, made: performance.now() * (1 + (1150 - (s.volt || 1150)) / 2000), t: performance.now() }); }, 5); return { end() { clearInterval(i); } }; };
    await App.TuneAuto.search(App.Tune.kit, "quiet", { quick: 12 }); const p = t.profiles[0]; T.ok(p, "found something"); T.eq(p.made.end, "bad", "until a mistake"); T.ok(p.tune.gpu.set.volt >= 1105 && p.tune.gpu.set.volt < 1150, "two steps back: " + p.tune.gpu.set.volt); T.eq(p.tune.gpu.set.clock, 2310, "a tenth less clock"); T.ok(Math.min(...tries) >= 1070, "never far below: " + Math.min(...tries));
  }],
  "OC: an Intel card asks first, a card without settings still shows readings": [async () => {
    App.P.tune = { tab: "gpu", level: "adv" }; const t = __mock.tune; t.info.gpu = __mock.hw.arc; await T.go("tune");
    const set = () => { const r = T.all("#v-tune .tset").find((e) => e.textContent.includes(App.t("tune.core"))).querySelector("input[type=range]"); r.value = 100; r.dispatchEvent(new Event("input")); T.btn("#v-tune", App.t("oc.apply")).click(); };
    set(); await T.until(() => T.btn("#v-tune .ocgo", App.t("oc.waiverNo")).offsetParent, "the question"); T.btn("#v-tune .ocgo", App.t("oc.waiverNo")).click(); await T.sleep(50); T.eq([t.trial, App.P.tune.waiver], [null, undefined], "no means nothing is set");
    set(); await T.sleep(30); T.btn("#v-tune .ocgo", App.t("oc.waiverYes")).click(); await T.until(() => t.trial, "tried"); T.eq([t.now.gpu.set, App.P.tune.waiver], [{ clock: 100 }, true], "agreed once");
    t.trial = null; t.now = JSON.parse(JSON.stringify(t.kept)); t.info.gpu = __mock.hw.igpu; await T.until(() => T.q("#v-tune .ocno"), "the other card", 3000); T.ok(T.q("#v-tune .ocread") && T.q("#v-tune .ocno").textContent.includes("UHD"), "its readings"); T.btn("#v-tune .eqhead", App.t("rgb.simple")).click(); await T.sleep(50); T.eq(T.all("#v-tune .occard").length, 0, "nothing to search there");
  }],
  "OC: processors: Intel, one with 12 cores, one that only Windows can set": [async () => {
    App.P.tune = { tab: "cpu", level: "adv" }; const t = __mock.tune; t.info.cpu = __mock.hw.core; await T.go("tune"); const num = (n) => T.all("#v-tune .tset").find((e) => e.querySelector(".lb").textContent === App.t(n)).querySelector(".tnum").value;
    T.eq([num("oc.k.pl1"), num("oc.k.pl2"), num("tune.volt"), num("oc.k.turbo"), num("tune.cap")], [App.t("tune.none"), "253 W", "0 mV", "0 MHz", App.t("tune.none")], "as it came; 4095 W means no limit"); T.ok(!T.q("#v-tune .tcores"), "no Curve Optimizer");
    T.btn("#v-tune .tleft .seg", "50 %").click(); await T.sleep(30); T.eq([num("oc.k.pl1"), num("oc.k.pl2")], ["188 W", "127 W"], "half of it"); T.q("#v-tune .tset .toggle").click(); T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => t.trial, "tried"); T.eq(t.now.cpu.set, { boost: 0, pl1: 188, pl2: 127 }, "set");
    t.trial = null; t.now = JSON.parse(JSON.stringify(t.kept)); t.info.cpu = __mock.hw.zen4; t.bios = { co: Array(12).fill(0), set: {} }; await T.until(() => T.all("#v-tune .occol").length === 12, "a column per core", 3000); T.eq(T.q("#v-tune .occol input[type=range]").min, "-50", "its own range"); const x = T.all("#v-tune .occol").map((e) => Math.round(e.getBoundingClientRect().left)); T.eq(x[8], x[0], "the second row starts below the first core");
    t.info.cpu = __mock.hw.plain; await T.until(() => !T.q("#v-tune .tcores"), "another processor", 3000); T.eq(T.all("#v-tune .tset").length, 2, "what Windows offers"); T.ok(T.q("#v-tune .tbody").textContent.includes(App.t("tune.noCpu")), "and why no more");
  }],
  "OC: a notebook uses another profile on battery": [async () => {
    App.P.tune = { level: "simple" }; const t = __mock.tune; t.profiles = [{ name: "Trip", tune: { gpu: {}, cpu: { co: [], set: { mhz: 2500 } } } }]; await T.go("tune"); const row = () => T.all("#v-tune .srow").find((e) => e.textContent.includes(App.t("oc.battery"))); T.ok(!row().offsetParent, "a desktop has no such row");
    t.battery.has = t.battery.on = true; await T.until(() => row().offsetParent, "the row", 3000); const s = row().querySelector("select"); T.eq([...s.options].map((o) => o.textContent), [App.t("oc.battery.same"), App.t("tune.stock"), "Trip"], "choices"); s.value = "#Trip"; s.dispatchEvent(new Event("change")); await T.until(() => t.battery.profile === "Trip", "chosen"); await T.until(() => row().querySelector(".chip").offsetParent, "in use");
    s.value = "="; s.dispatchEvent(new Event("change")); await T.until(() => t.battery.profile === null, "back to the same");
  }],
  "A report is offered when something keeps failing, read first, and never sent by itself": [async () => {
    const opened = []; const inv = App.api.invoke; App.api.invoke = (c, a) => (c === "open_issue_page" ? (opened.push(a.url), Promise.resolve()) : inv(c, a));
    App.S.recorder = { ...App.S.recorder, trouble: { kind: "recording", n: 4 } }; App.Report.check(); T.ok(T.q(".repbar").textContent.includes("4"), "the bar"); T.btn(".repbar", App.t("rep.look")).click(); await T.until(() => T.q(".repbox textarea.mono").value.includes("line 199"), "the log"); T.eq([opened.length, __mock.quieted], [0, true], "nothing sent; not asked again");
    const log = T.q(".repbox textarea.mono"); log.value = log.value.replace("line 199 of", "line cut of"); T.btn(".repbox", App.t("rep.send") + " ↗").click(); await T.until(() => opened.length === 1, "opened"); const u = new URL(opened[0]), b = u.searchParams.get("body"); T.ok(opened[0].length < 8000 && u.pathname === "/Wheatlay/Buffer/issues/new", "fits: " + opened[0].length); T.ok(b.includes("line cut of") && b.includes("Buffer 0.0.0") && !b.includes("line 199 of"), "start and end, as edited"); T.ok(!T.q(".repbox"), "closed");
  }],
  "What works on this PC: read first, opened as an issue of its own, no failure is waved off": [async () => {
    const opened = []; const inv = App.api.invoke; App.api.invoke = (c, a) => (c === "open_issue_page" ? (opened.push(a.url), Promise.resolve()) : inv(c, a));
    await App.Report.open("hardware"); T.ok(T.q(".repbox").textContent.includes(App.t("rep.hw")), "its title"); T.eq(T.q(".repbox textarea.mono").value, "Buffer 0.0.0\nboard: a made-up one", "no logs");
    T.btn(".repbox", App.t("rep.send") + " ↗").click(); await T.until(() => opened.length === 1, "opened"); const u = new URL(opened[0]); T.eq([u.searchParams.get("title"), !!__mock.quieted], ["Hardware: ", false], "the issue"); T.ok(u.searchParams.get("body").includes("a made-up one"), "the text");
  }],
  "Known hardware: asked once, the exact list first, nothing before a yes": [async () => {
    App.S.recorder = { ...App.S.recorder, share: { ask: true, open: true, on: null } }; App.Report.check(); T.btn(".repbar", App.t("hw.see")).click(); await T.until(() => T.q(".repbox textarea")?.value.includes("– chip: Made-up chip: control"), "the list"); T.eq(__mock.shared, undefined, "nothing yet");
    App.Report.check(); T.ok(!T.q(".repbar"), "not asked twice"); T.btn(".repbox", App.t("mon.shareYes")).click(); await T.until(() => __mock.shared === "on" && !T.q(".repbox"), "yes");
    await App.Report.answer(false); T.eq([__mock.shared, App.S.recorder.share.on], ["off", false], "and off again");
  }],
  "OC: cores, a core that miscalculates, a hold after a crash": [async () => {
    App.P.tune = { tab: "cpu", level: "adv" }; __mock.tune.held = "crash"; await T.go("tune"); const t = __mock.tune, r = T.all("#v-tune .tcores input[type=range]"); App.P.tune.cores = "each";
    T.eq(r.map((e) => e.value), Array(8).fill("-30"), "what the BIOS set");
    T.ok(T.q("#v-tune .montrial").textContent.includes(App.t("tune.held.crash")), "why it is on hold"); T.btn("#v-tune .montrial", App.t("tune.stay")).click(); await T.until(() => T.q("#v-tune .montrial").hidden, "answered");
    r[2].value = -20; r[2].dispatchEvent(new Event("input")); T.btn("#v-tune", App.t("oc.apply")).click(); await T.until(() => t.now.cpu.co.length, "tried"); T.eq(t.now.cpu.co, [-30, -30, -20, -30, -30, -30, -30, -30], "margins");
    T.btn("#v-tune", App.t("tune.checkGo")).click(); await T.until(() => T.q("#v-tune .tcorechips .warn"), "the core"); T.eq(T.q("#v-tune .tcorechips .warn").textContent, "3", "which one");
    T.btn("#v-tune", App.t("oc.fix", { n: 3 })).click(); await T.until(() => t.now.cpu.co[2] === -15, "more voltage"); T.eq(t.now.cpu.co[3], -30, "only for that core");
    T.btn("#v-tune .montrial", App.t("mon.back")).click(); await T.until(() => !t.trial && T.q("#v-tune .montrial").hidden, "answered"); T.btn("#v-tune", App.t("tune.coAll")).click(); r[0].value = -10; r[0].dispatchEvent(new Event("input")); await T.sleep(50); T.eq(r.map((e) => e.value), Array(8).fill("-10"), "all move together");
    T.btn("#v-tune", "Eco 65 W").click(); await T.sleep(50); T.ok(T.q("#v-tune .ocgo").textContent.includes("88 W"), "AMD's Eco limits");
  }],

  "EQ: add, refuse a taken name, delete everywhere it was used": [async () => {
    await T.go("eq"); const start = T.chips("#v-eq");
    await T.add("#v-eq", "Mine"); T.eq(T.chips("#v-eq"), [...start, "Mine"], "presets after adding");
    const st = () => __mock.pc["recorder_cmd:eq-get"].state;
    await T.until(() => st().user_presets.length === 1, "saved preset");
    await T.add("#v-eq", "MINE"); await T.toast("MINE"); T.eq(st().user_presets.length, 1, "own presets");
    T.q("#v-eq .saved input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await T.del("#v-eq"); await T.until(() => st().user_presets.length === 0, "deleted preset");
    T.ok(!JSON.stringify(st()).includes('"Mine"'), "nothing may still use the deleted preset");
  }],

  "Fans: save, load and delete a profile, Undo of a load": [async () => {
    App.P.fans = { level: "adv" }; await T.go("fans");
    const f = () => __mock.pc.fans_status;
    await T.until(() => T.q("#v-fans .saved"), "profiles");
    await T.add("#v-fans", "Third"); T.eq(f().profiles, ["Quiet night", "Summer", "Third"], "profiles"); T.eq(f().profile, "Third", "active");
    f().setup.failsafe = 77; f().profile_changed = true;        // a change never saved into the profile
    await T.go("lib"); await T.go("fans"); await T.until(() => T.q("#v-fans .saved"), "profiles");
    T.btn("#v-fans .saved", "Summer").click(); await T.until(() => f().profile === "Summer", "Summer loaded"); T.ok(f().setup.failsafe !== 77, "the profile's own setup");
    await T.undo(); await T.until(() => f().setup.failsafe === 77, "the lost changes are back");
    await T.until(() => T.q("#v-fans .saved .del"), "×"); await T.del("#v-fans"); T.eq(f().profiles, ["Quiet night", "Summer"], "profiles after deleting");
  }],

  "RGB: a click on a device does not rebuild the list, Simple and Advanced": [async () => {
    await T.go("rgb"); await T.until(() => T.all("#v-rgb .rdev").length > 3, "devices");
    // this list is built again on a pick: it must come without its entrance animation
    T.all("#v-rgb .rdev")[2].click(); await T.sleep(100);
    T.ok(T.all("#v-rgb .rdev")[2].classList.contains("on"), "the picked device"); T.ok(T.q("#v-rgb .rlist.still"), "the Simple list animates again on a click");
    T.btn("#v-rgb", "Advanced").click(); await T.until(() => T.all("#v-rgb #devp [data-id]").length > 3, "devices in Advanced");
    await T.keeps("#v-rgb #devp [data-id]", "the Advanced list", (d) => d[1].click());
    // moving with the arrow keys and Ctrl+Z must not throw; the stage must have drawn something
    const drawn = () => { const cv = T.q("#v-rgb #cv"); return cv.width > 1 && cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data.some((v, i) => i % 4 === 1 && v > 60); };
    await T.until(drawn, "something drawn on the stage");
  }],

  "Turning a section on binds no shortcuts": [async () => {
    __mock.mon.enabled = false; await T.go("mon"); T.q("#v-mon .empty button").click(); await T.until(() => T.q("#v-mon .moncard"), "the cards");
    const c = __mock.pc.recorder_config; T.eq(["bright_up_hotkey", "bright_down_hotkey", "mon_mode_hotkey", "mon_off_hotkey"].map((k) => c[k] || ""), ["", "", "", ""], "shortcuts");
  }],

  "Monitors: brightness together and alone, nothing is rebuilt": [async () => {
    await T.go("mon");
    const now = () => __mock.mon.monitors.map((m) => m.settings[0].now), drag = async (i, v) => { const r = T.all("#v-mon .monbr input")[i]; r.value = v; r.dispatchEvent(new Event("input")); await T.sleep(200); };
    await T.keeps("#v-mon .moncard, #v-mon .chip, #v-mon input", "the page", () => drag(1, 40)); T.eq(now(), [60, 40], "both move by the same"); T.eq(T.q("#v-mon .monbr input").step, "5", "steps of 5 %");
    T.eq(T.all("#v-mon .monnum").map((e) => e.textContent), ["60%", "40%"], "numbers");
    T.ok(T.all("#v-mon .moncard").every((c) => c.textContent.includes(App.t("mon.s.mode"))), "every card has its picture modes");
    T.ok(!T.q("#v-mon .monmore"), "Simple shows no nameless values");
    T.q("#v-mon .monopts .trow").click(); await T.sleep(150); await drag(0, 90); T.eq(now(), [90, 40], "one alone");
    __mock.wait = 60; for (const v of [10, 20, 30, 45]) { const r = T.all("#v-mon .monbr input")[1]; r.value = v; r.dispatchEvent(new Event("input")); }
    await T.until(() => now()[1] === 45, "the last value of a quick drag");
    await T.keeps("#v-mon .chip", "the modes", (c) => c.find((x) => x.textContent === "Movie").click()); await T.until(() => __mock.mon.monitors[0].settings[3].now === 3, "the mode");
  }],

  "Monitors: a monitor that answers late gets its slider": [async () => {
    const s = __mock.mon.monitors[1].settings[0]; s.now = null; await T.go("mon"); T.eq(T.all("#v-mon .monbr:not(.monrate)").length, 1, "sliders");
    s.now = 50; await T.until(() => T.all("#v-mon .monbr:not(.monrate)").length === 2, "the second slider");
  }],

  "Monitors: refresh rate goes back unless kept, HDR": [async () => {
    await T.go("mon"); const m = __mock.mon.monitors[1];
    const hz = T.q('#v-mon input[aria-label="' + App.t("mon.s.hz") + '"]'); T.eq(hz.max, "3", "a stop per rate"); hz.value = 1; hz.dispatchEvent(new Event("input")); await T.sleep(600); T.eq(m.hz, 60, "nothing switches while it is dragged"); T.ok(hz.parentNode.textContent.includes("120"), "the rate under the finger");
    hz.dispatchEvent(new Event("change")); await T.until(() => !T.q("#v-mon .montrial").hidden, "the question"); T.eq(m.hz, 120, "rate");
    T.btn("#v-mon .montrial", App.t("mon.keep")).click(); await T.until(() => T.q("#v-mon .montrial").hidden, "answered"); T.eq(m.hz, 120, "kept");
    T.q("#v-mon .monrow .toggle").click(); await T.until(() => m.hdr === true, "HDR");
  }],

  "OC: drives, how close to the limits, memory timings": [async () => {
    App.P.tune = { tab: "cpu", level: "adv" }; await T.go("tune"); const dt = () => T.q("#v-tune .ocdev[data-dev=drives]"); await T.until(() => /SSD.*HDD/.test(dt().textContent), "the head says which drives there are"); T.eq(T.all("#v-tune .ocdrive").length, 0, "not under the processor");
    dt().click(); await T.until(() => T.all("#v-tune .ocdrive").length === 4, "the drives");
    const d = T.all("#v-tune .ocdrive"); T.ok(d[0].textContent.includes("98%") && d[0].querySelectorAll(".lit").length === 6, "a nearly new drive"); T.eq(d[1].querySelectorAll(".lit").length, 3, "41% of 6 chips"); T.ok(d[2].classList.contains("bad"), "a failing one stands out"); T.ok(d[3].textContent.includes(App.t("oc.d.asleep")), "asleep");
    T.q("#v-tune .ocdev[data-dev=cpu]").click(); await T.until(() => T.q("#v-tune .ocnear .warm") && T.q("#v-tune .ocnear .hd").textContent.includes("TDC"), "which limit holds it back");
    T.ok(T.q("#v-tune .ocdev .pk"), "the peak");
    T.q("#v-tune .ocdev[data-dev=ram]").click(); await T.until(() => T.q("#v-tune .ocfacts:not([hidden]) .chip.on"), "in sync"); T.ok(T.q("#v-tune .tleft").textContent.includes("16-18-18-36"), "timings");
  }],

  "scrolling never moves a slider": [async () => {
    App.P.fans = { level: "adv" };
    const spin = (e) => { const ev = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }); e.dispatchEvent(ev); return ev.defaultPrevented; };
    for (const v of ["mon", "snd", "fps", "fans", "rgb"]) {
      await T.go(v); await T.sleep(300);
      if (v === "rgb") { T.btn("#v-rgb", App.t("rgb.advanced")).click(); await T.sleep(500); }
      const all = T.all(`#v-${v} input[type=range], #v-${v} [role=slider], #v-${v} .fsl`); T.ok(all.length || ["fans", "fps"].includes(v), "no sliders on " + v);
      T.ok(!all.some(spin), "the wheel is taken by a slider on " + v);
    }
  }],

  "Shortcuts: change and remove one on its page": [async () => {
    __mock.pc.recorder_config.bright_up_hotkey = "Ctrl+Alt+PgUp"; await T.go("mon");
    const row = await T.until(() => T.q("#v-mon .keyrow"), "the shortcuts"), saved = () => __mock.pc.recorder_config.bright_up_hotkey;
    row.querySelector(".rpbtn").click(); await T.until(() => saved() === "", "removed"); T.ok(!row.querySelector(".rpbtn"), "nothing left to remove");
    row.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", { code: "KeyU", key: "u", ctrlKey: true, altKey: true })); await T.until(() => saved() === "Ctrl+Alt+U", "the new one");
    for (const v of ["fps", "snd"]) { await T.go(v); await T.until(() => T.q("#v-" + v + " .keyrow"), "shortcuts on " + v); }
  }],

  "Monitors: another input goes back unless it is kept": [async () => {
    await T.go("mon"); T.btn("#v-mon .moncard", "HDMI-1").click(); await T.until(() => !T.q("#v-mon .montrial").hidden, "the question");
    T.btn("#v-mon .montrial", App.t("mon.back")).click(); await T.until(() => T.q("#v-mon .montrial").hidden, "answered"); T.eq(__mock.mon.monitors[0].settings[2].now, 15, "input");
  }],

  "Monitors: try, confirm, share once, name a mode": [async () => {
    App.P.mon = { level: "adv", key: "DEM0001" }; await T.go("mon");
    const row = (n) => T.all("#v-mon .monset").find((r) => r.querySelector("b").textContent === n), m = __mock.mon.monitors[1];
    const kvm = row("KVM"); T.ok(kvm.querySelector(".monask").hidden, "nothing is asked before it was used");
    kvm.querySelectorAll(".monchips .chip")[1].click(); await T.until(() => !kvm.querySelector(".monask").hidden, "did it work?");
    kvm.querySelector(".monask .btn").click(); await T.until(() => T.q(".monshare"), "the question about sharing"); T.eq(m.settings[4].tried, true, "tried");
    T.eq(__mock.mon.share, null, "nothing is shared before a yes");
    T.btn(".monshare", App.t("mon.shareYes")).click(); await T.until(() => __mock.mon.share === true, "shared"); T.ok(!T.q(".monshare"), "the question is gone");
    const mode = row(App.t("mon.s.mode")), last = () => mode.querySelectorAll(".monchips")[0].lastChild;
    last().click(); await T.sleep(150); mode.querySelector(".fico").click(); const i = mode.querySelector("input.field"); i.value = "Racing"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await T.until(() => last().textContent === "Racing", "the new name"); T.eq(m.settings[3].choices[3].name, "Racing", "name");
    const go = [...row("Pixel Refresh").querySelectorAll("button")].find((b) => b.classList.contains("btn")); go.click(); await T.sleep(80); T.eq(m.settings[5].now, 0, "an hour in the dark needs a second click"); go.click(); await T.until(() => m.settings[5].now === 1, "started");
  }],

  "Monitors: disconnect one, keep it, connect it again": [async () => {
    await T.go("mon"); const cards = () => T.all("#v-mon .moncard").length, off = App.t("mon.away");
    const gone = async () => { T.btn("#v-mon .moncard", off).click(); await T.until(() => T.q("#v-mon .monidle") && !T.q("#v-mon .montrial").hidden, "the question"); };
    await gone(); T.eq(cards(), 2, "one card and its way back"); T.ok(!T.q("#v-mon .moncard:not(.monidle)").textContent.includes(off), "the last one stays");
    T.btn("#v-mon .montrial", App.t("mon.back")).click(); await T.until(() => !T.q("#v-mon .monidle"), "back"); T.eq(cards(), 2, "both");
    await gone(); T.btn("#v-mon .montrial", App.t("mon.keep")).click(); await T.until(() => T.q("#v-mon .montrial").hidden, "kept"); T.ok(T.q("#v-mon .monidle"), "still away");
    T.btn("#v-mon .monidle", App.t("mon.connect")).click(); await T.until(() => !T.q("#v-mon .monidle"), "connected");
  }],

  "Monitors: with one monitor another input is asked first; a refused Connect can be tried again": [async () => {
    const M = __mock.mon, gone = M.monitors.shift(), m = M.monitors[0], bar = () => T.q("#v-mon .montrial"); await T.go("mon");
    T.btn("#v-mon .moncard", "HDMI-1").click(); await T.sleep(150); T.eq(m.settings[2].now, 15, "nothing was switched yet"); T.ok(!bar().hidden, "the question");
    T.btn("#v-mon .montrial", App.t("common.cancel")).click(); T.ok(bar().hidden, "cancelled"); T.eq(m.settings[2].now, 15, "still the same");
    T.btn("#v-mon .moncard", "HDMI-1").click(); T.btn("#v-mon .montrial", App.t("mon.switch")).click(); await T.until(() => m.settings[2].now === 17, "switched");
    M.idle = [{ path: "x#1", name: gone.name }]; M.refuseBack = true; const b = await T.until(() => T.q("#v-mon .monidle .btn"), "the way back"); b.click(); T.ok(b.disabled, "busy");
    await T.until(() => !b.disabled, "can be tried again");
  }],

  "Monitors: Advanced reads a monitor again after Look again, sliders get its own range": [async () => {
    App.P.mon = { level: "adv", key: "DEM0001" }; const m = __mock.mon.monitors[1], c = m.settings[1]; m.full = false; Object.assign(c, { now: null, max: 0 }); __mock.mon.reads = 0; await T.go("mon");
    const r = () => T.all("#v-mon .monset").find((x) => x.querySelector("b").textContent === App.t("mon.s.contrast")).querySelector("input"); T.ok(r().disabled, "nothing to drag before it is read"); T.eq(__mock.mon.reads, 1, "asked once");
    Object.assign(c, { now: 128, max: 255 }); m.full = true; await T.until(() => !r().disabled, "read"); T.eq([r().max, r().value], ["255", "128"], "range"); T.ok(T.q("#v-mon .monadv .monbr"), "brightness is here too");
  }],

  "Monitors: setting names and values in the user's language, own names and ports untouched": [async () => {
    App.P.mon = { level: "adv", key: "DEM0001" }; const m = __mock.mon.monitors[1]; Object.assign(m.settings[3].choices[2], { name: "Movie", own: true });
    const extra = (code, name) => ({ ...m.settings[4], code, name, choices: [{ v: 0, name: "Off" }, { v: 1, name: "Strongest" }, { v: 2, name: "DCI-P3" }] });
    m.settings.push(extra("E2A019", "Ambiglow light mode"), extra("E2A0FE", "MoonHalo")); await T.go("mon"); const text = () => T.q("#v-mon").textContent;
    for (const x of ["Odświeżanie pikseli", "Ambiglow: tryb", "Najmocniej", "Standardowy", "MoonHalo", "DCI-P3", "HDMI-1"]) T.ok(text().includes(x), x);
    T.ok([...T.all("#v-mon .chip")].some((b) => b.textContent === "Movie"), "the user's own name stays"); T.ok(!/Pixel Refresh|Strongest/.test(text()), "nothing left in English");
    T.ok(T.all("#v-mon .monset, #v-mon .moncard").every((e) => e.scrollWidth <= e.clientWidth + 1), "fits");
  }, { settings: { lang: "pl" } }],

  "Right click: names on the Monitors page, never the browser's menu": [async () => {
    await T.go("mon"); const m = __mock.mon.monitors[1], card = () => T.all("#v-mon .moncard")[1];
    const right = (el) => { const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }); el.dispatchEvent(e); return e.defaultPrevented; };
    const type = (v) => { const i = T.q("#v-mon .monname"); i.value = v; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); };
    await T.keeps("#v-mon .moncard", "the cards", async () => {
      right(T.btn("#v-mon .moncard:nth-child(2)", "HDMI-1")); T.btn(".navmenu", App.t("mon.rename")).click(); type("PS5");
      await T.until(() => card().textContent.includes("PS5"), "the input's name"); T.eq(m.settings[2].now, 15, "renaming switches nothing");
      right(card().querySelector(".monhd")); T.btn(".navmenu", App.t("mon.rename")).click(); type("Desk");
      await T.until(() => card().querySelector("b").textContent === "Desk", "the monitor's name");
      right(card().querySelector(".monhd")); T.btn(".navmenu", App.t("mon.nameBack")).click(); await T.until(() => card().querySelector("b").textContent === "Demo Wide 34", "its own name again");
    });
    for (const v of ["lib", "eq", "snd", "rgb", "fans", "fps", "mon", "set"]) { await T.go(v); T.ok(right(T.q("#v-" + v)), "browser menu on " + v); }
    const i = document.createElement("input"); document.body.append(i); T.ok(!right(i), "text fields keep copy and paste"); i.remove();
  }],

  "Settings: Check automatically also reaches the recorder": [async () => {
    await T.until(() => __mock.shown, "start"); await T.sleep(400);
    await T.go("set"); T.btn("#v-set", App.t("set.tab.about")).click();
    const row = await T.until(() => T.all("#v-set .trow").find((r) => r.textContent.includes(App.t("ver.auto"))), "the switch");
    row.click(); await T.until(() => __mock.pc.recorder_config.auto_update === false, "off in recorder.json");
    T.all("#v-set .trow").find((r) => r.textContent.includes(App.t("ver.auto"))).click();
    await T.until(() => __mock.pc.recorder_config.auto_update === true, "on again");
  }],

  "a language change keeps the settings": [async () => { await T.until(() => __mock.shown, "start"); App.i18n.setLang("pl").catch(() => {}); await T.sleep(100); return "reload"; },
    {}, async () => { await T.until(() => __mock.shown, "start"); T.eq([App.i18n.current(), App.P.settings.onboarded], ["pl", true], "after the reload"); }],
};

async function main() {
  const args = process.argv.slice(2), show = args.includes("--show"), only = (args.find((a) => !a.startsWith("--")) || "").toLowerCase();
  const exe = ["ProgramFiles(x86)", "ProgramFiles"].map((v) => path.join(process.env[v] || "", "Microsoft/Edge/Application/msedge.exe")).find((p) => fs.existsSync(p));
  if (!exe) throw new Error("Microsoft Edge not found");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "buffer-ui-")), root = path.join(__dirname, "..");
  const edge = spawn(exe, [...(show ? [] : ["--headless=new"]), "--remote-debugging-port=0", "--user-data-dir=" + dir, "--no-first-run", "--no-default-browser-check", "--disable-extensions",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--window-size=1400,860", "about:blank"], { stdio: "ignore" });
  let failed = 0;
  try {
    const portFile = path.join(dir, "DevToolsActivePort");
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 50));
    const [port, wsPath] = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`), open = new Map(); let id = 0;
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("Edge does not answer")); });
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (open.has(m.id)) { open.get(m.id)(m); open.delete(m.id); } };
    const send = (method, params = {}, sessionId) => new Promise((r, j) => { open.set(++id, (m) => (m.error ? j(new Error(method + ": " + m.error.message)) : r(m.result))); ws.send(JSON.stringify({ id, method, params, sessionId })); });

    const pc = JSON.parse(fs.readFileSync(path.join(__dirname, "ui-test/demo-pc.json"), "utf8")), mock = fs.readFileSync(path.join(__dirname, "ui-test/mock.js"), "utf8");
    const url = pathToFileURL(path.join(root, "ui/index.html")).href;
    const run = async (name, [test, state = {}, after]) => {
      const t0 = Date.now(), { browserContextId } = await send("Target.createBrowserContext"), { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId, width: 1400, height: 860, newWindow: true });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }), page = (m, p) => send(m, p, sessionId);
      const full = { ...state, settings: { lang: "en", onboarded: true, brand: 2, navSeen: { eq: 1, snd: 1, rgb: 1, fans: 1, fps: 1, tune: 1, mon: 1 }, ...state.settings } };
      await page("Page.enable"); await page("Emulation.setDeviceMetricsOverride", { width: 1400, height: 860, deviceScaleFactor: 1, mobile: false }); await page("Emulation.setFocusEmulationEnabled", { enabled: true });
      await page("Page.addScriptToEvaluateOnNewDocument", { source: `window.__START__ = ${JSON.stringify({ pc, state: full })};\n${mock}` });
      await page("Page.navigate", { url });
      const inPage = async (f) => {
        const expression = `(async () => { while (!(window.T && typeof App !== "undefined" && App.S && __mock.shown)) await new Promise((r) => setTimeout(r, 20)); await (${f})(); return { errors: __mock.errors, unknown: [...new Set(__mock.unknown)] }; })().catch((e) => ({ fail: e.message, errors: __mock.errors, unknown: [...new Set(__mock.unknown)] }))`;
        const r = await Promise.race([page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }).catch((e) => ({ gone: e.message })), new Promise((r) => setTimeout(r, 45000, { late: 1 }))]);
        if (r.late) return "took longer than 45 s";
        if (r.gone) return after ? "" : r.gone;       // the page was reloaded under the test
        if (r.exceptionDetails) return r.exceptionDetails.exception?.description || r.exceptionDetails.text;
        const v = r.result.value;
        return [v.fail, ...v.errors.map((e) => "JS error: " + e), v.unknown.length && "commands the made-up PC does not know (mock.js): " + v.unknown.join(", ")].filter(Boolean).join("\n        ");
      };
      let bad;
      try { bad = await inPage(test); if (after) { await new Promise((r) => setTimeout(r, 700)); bad ||= await inPage(after); } } catch (e) { bad = e.message; }
      if (bad) failed++;
      console.log(`${bad ? "FAILED" : "ok    "}  ${name}  (${((Date.now() - t0) / 1000).toFixed(1)} s)${bad ? "\n        " + bad : ""}`);
      if (!show) await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    };
    const queue = Object.entries(TESTS).filter(([n]) => n.toLowerCase().includes(only)), total = queue.length;
    if (!total) throw new Error(`no test matches "${only}"`);
    await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await run(...queue.shift()); }));
    console.log(failed ? `\n${failed} of ${total} UI tests FAILED` : `\nOK, ${total} UI tests`);
    if (!show) await send("Browser.close").catch(() => {});
  } finally {
    if (!show) { edge.kill(); await new Promise((r) => setTimeout(r, 500)); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* Edge still lets go of its files: it is the temp folder */ } }
  }
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
