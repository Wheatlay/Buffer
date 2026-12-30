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
  const line = (cmd) => {
    const at = cmd.indexOf(" "), name = at < 0 ? cmd : cmd.slice(0, at), arg = at < 0 ? "" : cmd.slice(at + 1);
    if (pc["recorder_cmd:" + name]) return pc["recorder_cmd:" + name];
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
