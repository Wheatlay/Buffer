/* Click tests for the app's pages: node scripts/check-ui.js [part of a test's name] [--show]
   Opens ui/index.html in a headless Edge (every Windows has one) with a made-up PC behind it (ui-test/mock.js,
   ui-test/demo-pc.json), clicks through it and fails on: a wrong result, any JavaScript error, a command the made-up PC
   does not know. Never touches the running Buffer or its settings. --show opens a real window. Takes about 15 s. */
const fs = require("fs"), path = require("path"), os = require("os"), { spawn } = require("child_process"), { pathToFileURL } = require("url");

const LANGS = ["en", "pl", "de", "es", "fr", "uk", "tr", "ja", "zh"];
const pages = async () => {
  const wide = (v) => { const e = document.documentElement; T.ok(e.scrollWidth <= innerWidth + 1, v + " is wider than the window"); };
  for (const v of ["eq", "snd", "rgb", "fans", "fps", "mon", "set", "lib"]) { await T.go(v); wide(v); }
  await T.go("set");
  for (let i = 0; i < T.all("#v-set .tabs button").length; i++) { T.all("#v-set .tabs button")[i].click(); await T.sleep(150); wide("settings tab " + i); }
  for (const v of ["rgb", "fans", "fps", "mon"]) {
    await T.go(v);
    T.btn("#v-" + v, App.t("rgb.advanced")).click(); await T.sleep(500); wide(v + " Advanced");
    T.btn("#v-" + v, App.t("rgb.simple")).click(); await T.sleep(300);
  }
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
    T.btn("#v-fps .fpsopts", "Line").click(); await T.sleep(100); T.eq(__mock.pc["recorder_cmd:fps-status"].settings.graphs, "line", "graphs");
    __mock.wait = 150;
    const c = T.all("#v-fps .fmodes button"); c[1].click(); await T.sleep(40); c[3].click(); await T.sleep(700);
    T.ok(c[3].classList.contains("on"), "the last click must win");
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
      const full = { ...state, settings: { lang: "en", onboarded: true, brand: 2, navSeen: { eq: 1, snd: 1, rgb: 1, fans: 1, fps: 1, mon: 1 }, ...state.settings } };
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
