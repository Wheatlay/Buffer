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
