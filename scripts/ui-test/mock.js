/* Stands in for Tauri and the recorder in scripts/check-ui.js: answers the page's commands from demo-pc.json, in memory.
   Nothing here touches the PC. A command it does not know fails, and is listed in `__mock.unknown`: add it when the UI
   gets a new one. `__START__` ({ pc, state }) is put in front of this file by check-ui.js. */
(function () {
  const { pc, state } = window.__START__;
  const copy = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
  // a language change reloads the page: what was saved survives that
  const saved = JSON.parse(sessionStorage.getItem("state") || "null") || state;
  const eq = pc["recorder_cmd:eq-get"], fps = pc["recorder_cmd:fps-status"], fans = pc.fans_status;
  const first = copy(fps.settings.presets), profiles = Object.fromEntries(fans.profiles.map((n) => [n, copy(fans.setup)]));
  const clips = ["Demo-Game__2026-01-02__18-30-00", "Demo-Game__2026-01-02__19-10-00", "Other-Game__2026-01-05__21-00-00"].map((n, i) => (
    { path: `C:\\Users\\Demo\\Videos\\Buffer\\${n}.mp4`, name: n + ".mp4", group: "", size: 40e6 + i, modified: 1767380000 + i * 90000 }));
  const M = window.__mock = { pc, saved, unknown: [], errors: [], calls: [], wait: 0 };
  addEventListener("error", (e) => M.errors.push(String(e.message)));
  addEventListener("unhandledrejection", (e) => M.errors.push("promise: " + (e.reason?.stack || e.reason)));

  const fpsSet = (p) => {
    const s = fps.settings;
    // like Settings::restore: Buffer's own come back, the user's stay after them
    if (p.reset) s.presets = [...copy(first), ...s.presets.filter((x) => !first.some((f) => f.id === x.id))]; else Object.assign(s, p);
    s.active = Math.min(s.active, s.presets.length);
    return { ok: true, settings: s };
  };
  /* an RTX-like card and an 8-core Ryzen, as ml-recorder/src/tune.rs answers */
  const none = () => ({ gpu: { power: null, cap: null, core: 0, mem: 0 }, cpu: { co: [] } });
  const K = (k, lo, own, hi, step, unit) => ({ k, lo, own, hi, step, unit, now: own }), plan = [K("mhz", 1400, 4600, 4600, 100, "MHz"), K("boost", 0, 1, 1, 1, "")];
  /* other people's hardware, as helpers/fans (Radeon.cs, Arc.cs, IntelTune.cs, RyzenTune.cs) lists it */
  M.hw = {
    amd: { id: "AMD-1", name: "AMD Radeon Demo 7800", vendor: "amd", waiver: false, knobs: [K("power", -10, 0, 15, 1, "%"), K("clock", 500, 2565, 3000, 5, "MHz"), K("volt", 700, 1150, 1150, 5, "mV"), K("vram", 2400, 2425, 2600, 5, "MHz")] },
    arc: { id: "INTEL-1", name: "Intel(R) Arc(TM) Demo", vendor: "intel", waiver: true, knobs: [K("power", 95, 190, 228, 1, "W"), K("clock", 0, 0, 300, 1, "MHz")] },
    igpu: { id: "/gpu-intel-integrated/0", name: "Intel UHD Demo", vendor: "", knobs: [] },
    core: { name: "Intel Core i7 Demo", can: true, knobs: [K("pl1", 50, 4095, 375, 1, "W"), K("pl2", 50, 253, 253, 1, "W"), K("volt", -150, 0, 50, 5, "mV"), K("turbo", -1000, 0, 500, 100, "MHz"), ...plan] },
    zen4: { name: "AMD Ryzen 9 7900X", can: true, co: Array(12).fill(0), range: [-50, 10], knobs: [K("ppt", 64, 162, 226, 1, "W"), ...plan] },
    plain: { name: "Some CPU", can: false, knobs: plan },
  };
  const tune = M.tune = { ok: true, installed: true, current: true, can_install: true, enabled: true, connected: true, ready: true, error: "", note: "", held: "", active: null, profiles: [], trial: null, afterburner: false,
    now: none(), kept: none(), bios: { co: Array(8).fill(-30), set: {} }, battery: { has: false, on: false, used: false, profile: null }, check: { running: false, core: 0, cores: 0, pct: 0, bad: [], done: false },
    info: { gpu: { id: "GPU-1", name: "Demo RTX", power: [100, 350, 365], core: [-1000, 1000], memory: [-2000, 6000], top: 2100, curve: Array.from({ length: 127 }, (_, i) => [450 + Math.round(i * 6.25), 210 + Math.round(1770 * Math.sin(Math.min(1, i / 105) * 1.57) / 15) * 15]) }, cpu: { name: "Demo Ryzen", can: true, co: Array(8).fill(-30), range: [-30, 10], knobs: [K("ppt", 56, 142, 142, 1, "W"), K("tdc", 38, 95, 95, 1, "A"), K("edc", 56, 140, 140, 1, "A"), ...plan] } },
    live: { gpu: { mhz: 1590, mem: 9751, w: 281, temp: 66, hot: 79, fan: 48, vram: 72, mv: 781, load: 98, why: "power" }, cpu: { w: 88, temp: 81, load: 64, mhz: 4420, cores: [4420, 4445, 4400, 4450, 4380, 4420, 4445, 4430], limits: { ppt: [88, 142], tdc: [94, 95], edc: [104, 140] }, mem: { ddr: 4, cl: 16, rcd: 18, rp: 18, ras: 36, rate: "GDM", mclk: 1600, fclk: 1600, uclk: 1600 } } },
    ram: [{ slot: "DIMM_A1", part: "DEMO3200", gb: 8, speed: 3200, rated: 3200, maker: "Demo", kind: "DDR4" }], memory: [11.4, 32], bench: { running: false, what: "", pct: 0, read: 0, write: 0, ns: 0, gb: 0, bad: 0, done: false } };
  const tuneCmd = (name, arg) => {
    const t = tune, q = name === "tune-try" ? JSON.parse(arg) : null;
    if (q) { const known = !q.search && (q.profile || JSON.stringify(q.tune.gpu.points) === "{}" && !q.tune.gpu.power && !q.tune.gpu.cap && !q.tune.gpu.core && !q.tune.gpu.mem && !Object.keys(q.tune.gpu.set || {}).length && !q.tune.cpu.co.length && !Object.keys(q.tune.cpu.set || {}).length); t.now = q.tune; if (known) { t.kept = q.tune; t.active = q.profile; t.trial = null; t.held = ""; } else t.trial = 20; }
    if (name === "tune-drives") return { ok: true, drives: [{ n: 0, name: "Demo NVMe 990", gb: 2000, kind: "NVMe", temp: 52, life: 98, bad: false, asleep: false, written: 56.2, hours: 5637 }, { n: 1, name: "Demo SSD 500", gb: 240, kind: "SSD", temp: 34, life: 41, bad: false, asleep: false, written: null, hours: 21000 },
      { n: 2, name: "Demo Disk", gb: 1000, kind: "HDD", temp: 38, life: null, bad: true, asleep: false, written: null, hours: 40210 }, { n: 3, name: "Demo Archive", gb: 1000, kind: "HDD", temp: null, life: null, bad: null, asleep: true, written: null, hours: null }] };
    if (name === "tune-ram") t.chips = [{ at: 0, chips: "Micron Technology", made: "11.2020", part: "DEMO3200" }];
    if (name === "tune-live") return { ok: true, live: t.live, memory: t.memory };
    if (name === "tune-memory") t.bench = arg === "speed" ? { ...t.bench, what: "speed", read: 40.1, write: 24.6, ns: 81, pct: 100, done: true } : { ...t.bench, what: "errors", gb: 312, bad: 0, pct: 100, done: true };
    if (name === "tune-store") { const p = JSON.parse(arg); t.profiles = [...t.profiles.filter((x) => x.name !== p.name), p]; }
    if (name === "tune-keep") { if (arg === "true") { t.kept = t.now; t.active = null; } else t.now = t.kept; t.trial = null; }
    if (name === "tune-resume") { t.held = ""; if (arg === "true") t.now = t.kept; else t.kept = t.now = none(); }
    if (name === "tune-battery") { t.battery.profile = JSON.parse(arg); t.battery.used = t.battery.on && t.battery.profile != null; }
    if (name === "tune-enable") t.enabled = arg === "true";
    if (name === "tune-save") { const p = t.profiles.find((x) => x.name === arg); if (p) p.tune = copy(t.kept); else t.profiles.push({ name: arg, tune: copy(t.kept) }); t.active = arg; }
    if (name === "tune-delete") { t.profiles = t.profiles.filter((p) => p.name !== arg); t.active = null; }
    if (name === "tune-check") t.check = arg === "true" ? { running: false, core: 8, cores: 8, pct: 100, bad: [2], done: true } : t.check;
    return t;
  };
  /* two monitors, as ml-recorder/src/monitors.rs answers */
  const choices = (o) => Object.entries(o).map(([v, name]) => ({ v: +v, name, own: false }));
  const setting = (code, name, group, now, max, list = [], x = {}) => ({ code, name, group, choices: list, standard: code.length === 2, common: code.length === 2, confirmed: false, long: false, now, max, tried: null, ...x });
  const monitor = (key, name, rect, main, more = []) => ({ key, pnp: key, name, model: name, rect, main, deep: true, full: true, error: "", off: true, stays: false, hz: 60, rates: main ? [175, 144, 120, 60] : [60], hdr: main ? false : null, mode: "DC", cycle: [0, 3, 5], settings: [
    setting("10", "Brightness", "picture", main ? 50 : 70, 100), setting("12", "Contrast", "picture", 50, 100), setting("60", "Input source", "other", 15, 18, choices({ 15: "DisplayPort-1", 17: "HDMI-1" })),
    setting("DC", "Display mode", "picture", 0, 5, choices({ 0: "Standard", 3: "Movie", 5: "Game", 33: null })), ...more] });
  const mon = { ok: true, enabled: true, link: true, step: 10, ready: true, can_share: true, share: null, refused: null, trial: null, idle: [], monitors: [
    monitor("DEM0002", "Demo 24", [-1080, 0, 0, 1920], false),
    monitor("DEM0001", "Demo Wide 34", [0, 0, 3440, 1440], true, [setting("E2A015", "KVM", "usb", 0, 2, choices({ 0: null, 1: null, 2: null })), setting("E2A036", "Pixel Refresh", "oled", 0, 1, choices({ 0: "idle", 1: "start" }), { long: true })])] };
  const back = () => { mon.monitors = [mon.gone, ...mon.monitors]; mon.idle = []; };
  const monCmd = (name, q) => {
    const m = mon.monitors.find((x) => x.key === q.key), s = m && m.settings.find((x) => x.code === q.code);
    switch (name) {
      case "mon-full": mon.reads = (mon.reads || 0) + 1; break;
      case "mon-get": case "mon-again": case "mon-off": break;
      case "mon-config": Object.assign(mon, q); break;
      case "mon-bright": { const b = m.settings[0], by = q.value - b.now; for (const x of mon.monitors) if (x === m || mon.link) x.settings[0].now = Math.max(0, Math.min(100, x.settings[0].now + by)); break; }
      case "mon-set": if (q.code === "60") mon.trial = { key: q.key, left: 15, what: "input", old: s.now }; s.now = q.value; break;
      case "mon-rate": mon.trial = { key: q.key, left: 15, what: "hz", old: m.hz }; m.hz = q.value; break;
      case "mon-hdr": m.hdr = q.on; break;
      case "mon-keep": { if (mon.trial.what === "away") { if (!q.keep) back(); mon.trial = null; break; } const o = mon.monitors.find((x) => x.key === mon.trial.key); if (!q.keep) { if (mon.trial.what === "hz") o.hz = mon.trial.old; else o.settings[2].now = mon.trial.old; } mon.trial = null; break; }
      case "mon-name": Object.assign(s.choices.find((c) => c.v === q.value), { name: q.name || null, own: !!q.name }); break;
      case "mon-away": mon.gone = m; mon.monitors = mon.monitors.filter((x) => x !== m); mon.idle = [{ path: "x#" + m.pnp, name: m.name }]; mon.trial = { key: q.key, left: 15, what: "away" }; break;
      case "mon-back": if (mon.refuseBack) { mon.refused = { key: q.path, code: "back", n: 1 }; break; } back(); mon.trial = null; break;
      case "mon-title": m.name = q.name || m.model; break;
      case "mon-cycle": m.cycle = q.values; break;
      case "mon-tried": s.tried = q.works; break;
      case "mon-stay": m.stays = q.on; break;
      case "mon-share": mon.share = q.on; break;
      default: M.unknown.push("recorder_cmd " + name); throw "unknown command " + name;
    }
    return mon;
  };
  M.mon = mon;
  const line = (cmd) => {
    const at = cmd.indexOf(" "), name = at < 0 ? cmd : cmd.slice(0, at), arg = at < 0 ? "" : cmd.slice(at + 1);
    if (pc["recorder_cmd:" + name]) return pc["recorder_cmd:" + name];
    if (name.startsWith("tune-")) return tuneCmd(name, arg);
    if (name === "share-rows") return { ok: true, items: [{ kind: "cpu", name: "Made-up CPU", what: "limits", ok: true }, { kind: "chip", name: "Made-up chip", what: "control", ok: false }] };
    if (name === "share-set") { M.shared = arg; return { ok: true, share: { ask: false, open: true, on: arg === "on" } }; }
    if (name === "report" && arg === "hardware") return { ok: true, text: "Buffer 0.0.0\nboard: a made-up one" };
    if (name === "report") return { ok: true, text: "Buffer 0.0.0\n" + Array.from({ length: 200 }, (_, i) => `line ${i} of the log, long enough to matter`).join("\n") };
    if (name === "report-quiet") { M.quieted = true; return { ok: true }; }
    if (name.startsWith("mon-")) return monCmd(name, arg ? JSON.parse(arg) : {});
    switch (name) {
      case "eq-set": eq.state = JSON.parse(arg); return { ok: true };
      case "eq-preset": { const [dev, id] = arg.split(" "); (eq.state.outputs[dev] || eq.state.mic).preset = id; return { ok: true }; }
      case "fps-set": return fpsSet(JSON.parse(arg));
      case "fps-picture": return { ok: true, w: 1, h: 1, px: "AAAA/w==" };
      case "mix-icon": return { ok: false };
      case "mix-set": case "mix-default": case "mix-move": case "mix-unpin": case "eq-solo": case "eq-listen": case "eq-preset-reset":
      case "eq-game-add": case "eq-game-forget": case "reload": case "test-sound": return { ok: true };
      default: M.unknown.push("recorder_cmd " + name); throw "unknown command " + name;
    }
  };
  const api = {
    load_state: () => saved,
    save_state: ({ state: s }) => { M.saved = copy(s); sessionStorage.setItem("state", JSON.stringify(s)); },
    default_clips_dir: () => "C:\\Users\\Demo\\Videos\\Buffer",
    is_dev_build: () => false, startup_view: () => null, show_main_window: () => { M.shown = performance.now(); },
    list_clips: () => clips, probe_clip: () => ({ duration: 60, width: 1920, height: 1080, fps: 60, tracks: [] }),
    thumbnail: () => { throw "no picture"; }, game_icons: () => [], import_game_icons: () => 0, cache_size: () => 1e6, discord_installed: () => false,
    detect_clip_folders: () => [], recorder_levels: () => ({}), recorder_autostart: () => true, recorder_launch: () => null,
    set_recorder_config: ({ config }) => { pc.recorder_config = copy(config); },
    recorder_cmd: ({ cmd }) => line(cmd),
    fans_setup_set: ({ setup }) => { fans.setup = copy(setup); fans.profile_changed = true; },
    fans_preset: ({ name }) => { fans.setup.preset = name; return fans.setup; },
    fans_profile: ({ action, name }) => {
      if (action === "save") { profiles[name] = copy(fans.setup); if (!fans.profiles.includes(name)) fans.profiles.push(name); }
      if (action === "load") { if (!profiles[name]) throw "no such profile"; fans.setup = copy(profiles[name]); }
      if (action === "delete") { delete profiles[name]; fans.profiles = fans.profiles.filter((n) => n !== name); }
      fans.profile = action === "delete" ? "" : name; fans.profile_changed = false;
    },
    eq_autoeq_search: () => [], fans_import_find: () => [], fans_mic: () => ({}), fans_probe: () => null, fans_boost: () => null,
    rgb_scene_set: ({ scene }) => { pc.rgb_scene_get = copy(scene); }, rgb_rescan: () => pc.rgb_start,
    rgb_follow: () => null, rgb_unlook: () => null, rgb_look: () => null, rgb_zone: () => null, rgb_hide: () => null, rgb_blink: () => null,
    eq_spectrum_start: () => null, eq_spectrum_stop: () => null, eq_probe_level: () => 0, cancel_export: () => null, clear_cache: () => 0,
  };
  const invoke = async (name, args = {}) => {
    M.calls.push(name === "recorder_cmd" ? name + " " + args.cmd.split(" ")[0] : name);
    if (M.wait) await new Promise((r) => setTimeout(r, M.wait));
    if (api[name]) return copy(api[name](args));
    if (pc[name] !== undefined) return copy(pc[name]);
    M.unknown.push(name);
    throw "unknown command " + name;
  };
  const win = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : async () => (String(k).startsWith("on") ? () => {} : false)) });
  window.__TAURI__ = {
    core: { invoke, convertFileSrc: (p) => "data:,", Channel: class { onmessage() {} } },
    event: { listen: async () => () => {} }, dialog: { open: async () => null },
    window: { getCurrentWindow: () => win }, app: { getVersion: async () => "1.0.0" }, updater: { check: async () => null },
  };

  /* ───── what the tests use in the page ───── */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.T = {
    sleep,
    /** waits until `f()` is truthy and returns it */
    until: async (f, what, ms = 6000) => { for (const end = performance.now() + ms; performance.now() < end; await sleep(25)) { const v = f(); if (v) return v; } throw new Error("never happened: " + (what || f)); },
    ok: (v, what) => { if (!v) throw new Error(what); },
    eq: (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`); },
    q: (s) => document.querySelector(s), all: (s) => [...document.querySelectorAll(s)],
    btn: (scope, text) => { const b = [...document.querySelectorAll(scope + " button")].find((x) => x.textContent.trim() === text); if (!b) throw new Error(`no button "${text}" in ${scope}`); return b; },
    go: async (v) => { App.go(v); await T.until(() => App.S.view === v && document.querySelector("#v-" + v).children.length, "page " + v); await sleep(250); },
    /** the + of a saved-setups row, a name, Enter */
    add: async (scope, name) => {
      document.querySelector(scope + " .saved .add").click();
      const i = await T.until(() => document.querySelector(scope + " .saved input"), "name field");
      i.value = name; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(200);
    },
    /** the × of a saved-setups row; it asks once more */
    del: async (scope) => { const b = document.querySelector(scope + " .saved .del"); b.click(); await sleep(60); b.click(); await sleep(250); },
    chips: (scope) => [...document.querySelectorAll(scope + " .saved .chip:not(.hot)")].map((c) => c.textContent),
    toast: (text) => T.until(() => [...document.querySelectorAll("#toast .t")].find((t) => t.textContent.includes(text)), `toast "${text}"`),
    undo: async () => { (await T.until(() => document.querySelector("#toast .tact"), "Undo")).click(); await sleep(250); },
    /** `run` must leave these very elements on the page: a rebuilt list flashes and loses its scroll position */
    keeps: async (sel, what, run) => {
      const before = T.all(sel); T.ok(before.length, `nothing matches ${sel}`);
      await run(before); await sleep(300);
      T.ok(before.every((e) => e.isConnected), what + " was rebuilt");
    },
  };
})();
