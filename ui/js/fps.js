"use strict";
/* FPS page: the presets the shortcut goes through, what each shows line by line, and how it looks.
   Simple view: pick a preset, where it sits, how large. Advanced: the presets themselves. The recorder measures and draws it (ml-recorder/src/fps.rs);
   the pictures here come from the same drawing code (`fps-picture`), with example numbers. */

App.Fps = (function () {
  const { h, S, api } = App;
  // what a line can be, and the numbers it can show (ml-fps/src/model.rs)
  const KINDS = ["fps", "frames", "gpu", "cpu", "cores", "ram", "vram", "limit", "stutters", "pace", "eff", "throttle", "rec"];
  const FIELDS = { fps: ["low", "low01", "ms"], gpu: ["load", "temp", "clock", "power", "pct", "peak"], cpu: ["load", "core", "temp", "clock", "power", "pct", "peak"], cores: ["core"], ram: ["full", "used", "total"], vram: ["full", "used", "total"] };
  // what a new line shows at first
  const FIRST = { fps: ["low"], gpu: ["load", "temp"], cpu: ["load", "temp"], cores: ["core"], ram: ["used", "total"], vram: ["used", "total"] };
  const DRAWS = ["none", "meter", "graph"], GRAPHED = ["load", "temp", "clock", "power"];
  const OWN = { fps: 1, low: 2, graph: 3, all: 4 };           // Buffer's own presets have no name of their own
  let page = null, st = {}, timer = 0, repaint = () => {}, edit = 0, asked = 0, waiting = 0;

  const call = async (cmd) => {
    const r = await api.invoke("recorder_cmd", { cmd });
    if (r && r.ok === false) throw new Error(r.error || cmd);
    return r;
  };
  const toast = (e) => App.toast(App.t("err.ui", { err: String((e && e.message) || e) }), "err");
  const set = () => st.settings || {};

  /** which view was open last (kept in the app's preferences) */
  const pref = () => (App.P.fps ||= { level: "simple" });
  const toLevel = (v) => { pref().level = v; App.persist(); draw(); };
  const presets = () => set().presets || [];
  const shows = (p) => [...new Set(p.lines.flatMap((l) => (l.kind === "fps" ? [...(l.rate === false ? [] : ["fps"]), ...l.show] : [l.kind])))].map(about).join(", ") || App.t("fps.empty");
  const name = (p, i) => p.name || App.t(OWN[p.id] ? "fps.l" + OWN[p.id] : "fps.mine", { n: i + 1 });
  const about = (kind) => App.t("fps.part." + kind);

  /** Saves one or more settings; what is on screen follows at once, and goes back if the recorder says no. */
  async function change(patch) {
    const before = set(), mine = ++asked;
    st.settings = { ...before, ...patch };
    repaint();
    waiting++;
    try {
      const r = await call("fps-set " + JSON.stringify(patch));
      if (mine === asked) st.settings = r.settings;           // an older answer must not undo a newer click
    } catch (e) { if (mine === asked) st.settings = before; toast(e); }
    waiting--;
    repaint();
  }
  const editPreset = (patch) => change({ presets: presets().map((p, i) => (i === edit ? { ...p, ...patch } : p)) });
  const editLine = (k, patch) => editPreset({ lines: presets()[edit].lines.map((l, i) => (i === k ? { ...l, ...patch } : l)) });

  /* ───── the overlay's own picture ───── */

  /** Draws `preset` with `settings` into a canvas, `scale` times its normal size, at most `fit` = [width, height] px. Only the
   *  newest call wins. */
  async function picture(cv, preset, settings, scale, fit) {
    const dpr = window.devicePixelRatio || 1, { presets: _, ...look } = settings;
    const q = JSON.stringify({ preset, scale: scale * dpr, fit: fit.map((x) => Math.floor(x * dpr)), settings: look });
    if (cv.dataset.q === q) return;
    cv.dataset.q = q;
    // one at a time: a slider asks faster than large pictures are drawn, and only the last one matters
    if (cv.busy) return;
    cv.busy = true;
    let r, now;
    try { do { now = cv.dataset.q; r = await call("fps-picture " + now); } while (now !== cv.dataset.q); } catch { cv.dataset.q = ""; return; } finally { cv.busy = false; }
    cv.hidden = !r.px;
    if (!r.px) return;
    const px = Uint8ClampedArray.from(atob(r.px), (c) => c.charCodeAt(0));
    cv.width = r.w; cv.height = r.h; cv.style.width = r.w / dpr + "px"; cv.style.height = r.h / dpr + "px";
    cv.getContext("2d").putImageData(new ImageData(px, r.w, r.h), 0, 0);
  }

  /* ───── page ───── */

  /** 0 = off, else the preset in that place */
  const presetCard = (n) => {
    const cv = n ? h("canvas") : null, pic = h("div", { class: "fpspic", "aria-hidden": "true" }, cv || h("span", { class: "fpsnone" })), title = h("b"), desc = h("span");
    const el = h("button", { class: "fmode fpsl", role: "radio", onClick: () => change({ active: n }) }, pic, title, desc);
    el.paint = () => {
      const p = n ? presets()[n - 1] : null, on = (set().active || 0) === n, w = (pic.clientWidth || 190) - 12;
      title.textContent = p ? name(p, n - 1) : App.t("fps.l0");
      desc.textContent = p ? shows(p) : App.t("fps.l0D");
      el.classList.toggle("on", on); el.setAttribute("aria-checked", on);
      // a line is cut off at the card's edge: made to fit, nobody could read it
      if (cv) picture(cv, p, { opacity: 0 }, 0.8, [p.shape === "bar" ? 4000 : w, (pic.clientHeight || 158) - 12]);
    };
    return el;
  };

  /** the row of presets: built again only when there are more, fewer or others */
  function presetRow() {
    const el = h("div", { class: "fmodes fpsmodes", role: "radiogroup", "aria-label": App.t("fps.ask") });
    let built = "", cards = [];
    el.paint = () => {
      const now = presets().map((p) => p.id).join("|");
      if (now !== built) {
        built = now;
        cards = [presetCard(0), ...presets().map((_, i) => presetCard(i + 1))];
        el.replaceChildren(...cards);
        el.classList.toggle("few", cards.length < 4);         // two cards must not fill the whole page
      }
      cards.forEach((c) => c.paint());
    };
    return el;
  }

  /** Advanced: the same presets as chips, like the saved setups of the other pages */
  function presetBar() {
    const el = h("div", { class: "fadvhead" });
    let built = "";
    el.paint = () => {
      const all = presets(), items = [{ id: 0, name: App.t("fps.l0"), title: App.t("fps.l0D") }, ...all.map((p, i) => ({ id: i + 1, name: name(p, i), title: shows(p), empty: !p.lines.length }))];
      const now = JSON.stringify([items, set().active]);
      if (now === built) return;
      built = now;
      const bar = App.ui.saved({ cap: App.t("fps.presets"), items, active: set().active, onPick: (n) => change({ active: n }), addTip: App.t("fps.addTip"), placeholder: App.t("fps.name"),
        onAdd: (n) => addPreset({ name: n, lines: [{ kind: "fps", show: ["low"] }] }), delTip: App.t("fps.delTip"), onDelete: set().active && all.length > 1 ? () => removePreset(edit) : null });
      if (all.length >= 12) bar.querySelector(".add").remove();
      el.replaceChildren(bar);
    };
    return el;
  }

  const fresh = () => "c" + Date.now().toString(36);
  /** puts a new preset after the one it was made from, or last, and shows it */
  function addPreset(p, after = presets().length) {
    const all = [...presets()];
    all.splice(after, 0, { shape: "card", ...p, id: fresh(), name: p.name || App.t("fps.mine", { n: after + 1 }) });
    change({ presets: all, active: after + 1 });
  }

  /** takes the presets back to what they are now */
  const undoTo = () => { const { presets: all, active } = set(); return { label: App.t("ra.undo"), run: () => change({ presets: all, active }) }; };

  function removePreset(i) {
    const all = presets(), n = all.filter((_, k) => k !== i), a = set().active;
    // only this one comes back: what was changed in the meantime stays
    const undo = { label: App.t("ra.undo"), run: () => {
      const now = [...presets()], at = Math.min(i, now.length), on = set().active;
      now.splice(at, 0, all[i]);
      change({ presets: now, active: a === i + 1 ? at + 1 : on > at ? on + 1 : on });
    } };
    change({ presets: n, active: a > i + 1 || a > n.length ? a - 1 : a });
    App.toast(App.t("fps.gone", { name: name(all[i], i) }), "", undo);
  }

  function presetMenu(e, i) {
    const all = presets(), p = all[i], off = !set().active;
    const move = (to) => { const n = [...all]; n.splice(to, 0, ...n.splice(i, 1)); edit = to; change(off ? { presets: n } : { presets: n, active: to + 1 }); };
    App.ctxMenu(e, [
      all.length < 12 && [App.t("fps.dup"), () => addPreset({ ...p, name: name(p, i).slice(0, 21) + " 2" }, i + 1)],
      i > 0 && [App.t("fps.left"), () => move(i - 1)],
      i < all.length - 1 && [App.t("fps.right"), () => move(i + 1)],
      all.length > 1 && [App.t("common.delete"), () => removePreset(i), "danger"],
      "-",
      [App.t("fps.reset"), () => { const undo = undoTo(); change({ reset: true }); App.toast(App.t("fps.resetDone"), "", undo); }],
    ].filter(Boolean));
  }

  /* ───── what the chosen preset shows ───── */

  /** a row of buttons of which one is on; `now()` = the value of that one */
  const choice = (items, now, on, label) => {
    const el = App.ui.segc(items, now(), on);
    if (label) el.setAttribute("aria-label", label);
    el.paint = () => { const v = String(now()); [...el.children].forEach((b, i) => b.classList.toggle("on", String(items[i][0]) === v)); };
    return el;
  };

  function lineRow(k, count) {
    const line = () => (presets()[edit] || { lines: [] }).lines[k] || {}, { kind } = line();
    const paints = [], opts = h("div", { class: "fpsopt" });
    const put = (el) => { paints.push(el); return el; };
    // the frame rate itself, and memory, may not lose their last number: nothing would be left of the line
    const lone = (on, others) => on && !others && ["fps", "ram", "vram"].includes(kind);
    if (kind === "fps") {
      const b = h("button", { class: "chip", text: about("now"), title: App.t("fps.part.nowD"), onClick: () => editLine(k, { rate: line().rate === false }) });
      b.paint = () => { const on = line().rate !== false; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); b.disabled = lone(on, (line().show || []).length); };
      opts.append(put(b));
    }
    for (const f of FIELDS[kind] || []) {
      const b = h("button", { class: "chip", text: about(f), title: App.t("fps.part." + f + "D"), onClick: () => { const s = line().show || []; editLine(k, { show: s.includes(f) ? s.filter((x) => x !== f) : [...s, f] }); } });
      b.paint = () => {
        const l = line(), must = l.draw === "graph" && l.of === f, on = must || (l.show || []).includes(f);
        b.classList.toggle("on", on); b.setAttribute("aria-pressed", on);
        b.disabled = must || lone(on, (l.show || []).length - 1 + (kind === "fps" && l.rate !== false ? 1 : 0));
      };
      opts.append(put(b));
    }
    const drawable = ["gpu", "cpu", "ram", "vram"].includes(kind);
    const draw = drawable ? put(choice(DRAWS.map((d) => [d, App.t("fps.draw." + d)]), () => line().draw, (v) => editLine(k, { draw: v }), App.t("fps.draw"))) : null;
    if (kind === "gpu" || kind === "cpu") {
      const of = h("div", { class: "fpsof" }, h("span", { class: "muted", text: App.t("fps.of") }), put(choice(GRAPHED.map((f) => [f, about(f)]), () => line().of, (v) => editLine(k, { of: v, show: [...new Set([...(line().show || []), v])] }), App.t("fps.of"))));
      of.paint = () => { of.hidden = line().draw !== "graph"; };
      opts.append(put(of));
    }
    if (kind === "frames") {
      opts.append(put(choice([[false, about("ms")], [true, "FPS"]], () => line().fps, (v) => editLine(k, { fps: v }))), put(choice([10, 30, 90].map((n) => [n, App.t("unit.s", { n })]), () => line().secs, (v) => editLine(k, { secs: v }))));
      opts.title = App.t("fps.graphTip");
    }
    if (!opts.children.length && !drawable) opts.append(h("span", { class: "muted", text: App.t("fps.part." + kind + "D") }));
    const move = (to) => { const n = [...presets()[edit].lines]; n.splice(to, 0, ...n.splice(k, 1)); editPreset({ lines: n }); };
    const tool = (text, key, disabled, run) => h("button", { class: "fico", text, title: App.t(key), "aria-label": App.t(key), disabled, onClick: run });
    const el = h("div", { class: "fpsln" },
      h("div", { class: "hd" }, h("b", { text: about(kind), title: App.t("fps.part." + kind + "D") }), draw, h("span", { class: "sp" }),
        tool("↑", "fps.up", k === 0, () => move(k - 1)), tool("↓", "fps.down", k === count - 1, () => move(k + 1)),
        tool("×", "fps.rm", false, () => editPreset({ lines: presets()[edit].lines.filter((_, i) => i !== k) }))),
      opts.children.length ? opts : null);
    el.paint = () => paints.forEach((p) => p.paint());
    return el;
  }

  function editor() {
    const nm = h("input", { class: "field", maxlength: 24, spellcheck: false, "aria-label": App.t("fps.name"), title: App.t("fps.name"),
      onKeydown: (e) => { if (e.key === "Enter") nm.blur(); if (e.key === "Escape") { nm.value = name(presets()[edit], edit); nm.blur(); } },
      // the shortcut may have gone on to another preset while somebody typed: the name belongs to the one it was typed for
      onFocus: () => { nm.owner = (presets()[edit] || {}).id; },
      onBlur: () => { const v = nm.value.trim(), all = presets(), i = all.findIndex((p) => p.id === nm.owner); if (i >= 0 && v && v !== name(all[i], i)) change({ presets: all.map((p, k) => (k === i ? { ...p, name: v } : p)) }); else paintName(); } });
    const paintName = () => { const p = presets()[edit]; if (p && document.activeElement !== nm) nm.value = name(p, edit); };
    const shape = choice([["card", App.t("fps.shape.card")], ["bar", App.t("fps.shape.bar")]], () => (presets()[edit] || {}).shape, (v) => editPreset({ shape: v }), App.t("fps.shape"));
    shape.title = App.t("fps.shape");
    const list = h("div", { class: "fpslines" });
    const add = h("button", { class: "btn fpsaddln", text: "+ " + App.t("fps.addLine"), onClick: (e) => App.ctxMenu(e, KINDS.map((k) => [about(k), () => {
      const p = presets()[edit], hw = ["gpu", "cpu", "ram", "vram"].includes(k);
      editPreset({ lines: [...p.lines, { kind: k, show: FIRST[k] || [], draw: hw ? "meter" : "none" }] });
    }])) });
    const el = h("section", { class: "card2 fpsed", "aria-label": App.t("fps.lines") },
      h("div", { class: "fpsedh" }, nm, shape, h("span", { class: "sp" }), h("button", { class: "fico", text: "⋯", title: App.t("fans.more"), "aria-label": App.t("fans.more"), onClick: (e) => presetMenu(e, edit) })), list, add);
    let built = "", rows = [];
    el.paint = () => {
      const p = presets()[edit];
      if (!p) return;
      paintName(); shape.paint();
      // rows are built again only when lines come, go or change places; a click inside one is painted in place
      const now = edit + p.id + p.lines.map((l) => l.kind).join();
      if (now !== built) {
        built = now;
        rows = p.lines.map((_, k) => lineRow(k, p.lines.length));
        list.replaceChildren(...(rows.length ? rows : [h("p", { class: "muted", text: App.t("fps.emptyD") })]));
      }
      rows.forEach((x) => x.paint());
      add.hidden = p.lines.length >= 16;
    };
    return el;
  }

  const CORNERS = ["tl", "tc", "tr", "bl", "bc", "br"];
  /** a stand-in for a game: the overlay in it sits where, and looks how, it will; a click in a corner moves it there */
  function stage() {
    const cv = h("canvas"), slot = h("div", { class: "fpsslot" }, cv);
    const spots = CORNERS.map((c) => h("button", { class: "fpsspot at-" + c, "aria-label": App.t("fps.corner." + c), title: App.t("fps.corner." + c), onClick: () => change({ corner: c }) }));
    const el = h("div", { class: "fpsstage" }, h("div", { class: "scene", "aria-hidden": "true" }, h("i"), h("i"), h("i"), h("i")), spots, slot);
    el.paint = () => {
      const s = set(), p = presets()[edit];
      if (!p) return;
      const bar = p.shape === "bar";
      slot.className = "fpsslot at-" + s.corner + (bar ? " bar" : "") + (s.active ? "" : " off");
      picture(cv, p, s, (s.size || 100) / 100, [(el.clientWidth || 640) - (bar ? 0 : 24), (el.clientHeight || 340) - 24]);
      spots.forEach((b, i) => { b.classList.toggle("on", CORNERS[i] === s.corner); b.setAttribute("aria-pressed", CORNERS[i] === s.corner); });
    };
    return el;
  }

  function draw() {
    const U = App.ui, s = set(), adv = pref().level === "adv";
    const warn = h("span", { class: "chip warn", hidden: true });
    const old = h("button", { class: "chip hot", text: App.t("fps.update"), title: App.t("fps.updateTip"), hidden: true, onClick: async () => { old.disabled = true; try { await api.invoke("helper_install"); } catch (e) { const m = App.installError(e); if (m) toast(m); } old.disabled = false; poll(); } });
    const head = h("div", { class: "eqhead" }, h("h1", { text: App.t("nav.fps") }),
      U.segc([["simple", App.t("rgb.simple")], ["adv", App.t("rgb.advanced")]], pref().level, toLevel), old, warn, h("span", { class: "sp" }),
      h("button", { class: "fico fmore", text: "⋯", title: App.t("fans.more"), "aria-label": App.t("fans.more"), onClick: (e) => App.ctxMenu(e, [[App.t("fans.off"), turnOff]]) }));
    const say = h("p", { class: "muted fs-say" });
    const cards = adv ? presetBar() : presetRow(), lines = adv ? editor() : null, scene = stage();

    // built once and painted in place: a click must not rebuild the page
    const seg = (key, items) => {
      const el = U.segc(items, s[key], (v) => change({ [key]: v }));
      el.paint = () => [...el.children].forEach((b, i) => b.classList.toggle("on", items[i][0] === set()[key]));
      return el;
    };
    // a percentage: the picture follows while it is dragged, saved when it is let go
    const slider = (key, text, tip, min) => {
      const max = key === "size" ? 300 : 100, n = h("span", { class: "mono" });
      const r = h("input", { type: "range", class: "rline", min, max, step: 5, value: s[key], "aria-label": App.t(text),
        onInput: () => { st.settings = { ...set(), [key]: +r.value }; repaint(); }, onChange: () => change({ [key]: +r.value }) });
      const el = U.srow(App.t(text), h("div", { class: "pathrow" }, r, n));
      if (tip) el.title = App.t(tip);
      el.paint = () => { const v = set()[key]; if (document.activeElement !== r) r.value = v; r.style.setProperty("--p", ((v - min) / (max - min)) * 100 + "%"); n.textContent = v + "%"; };
      return el;
    };
    const size = slider("size", "fps.size", "", 50);
    const back = adv ? slider("opacity", "fps.back", "fps.backTip", 0) : null, text = adv ? slider("text", "fps.text", "fps.textTip", 10) : null;
    const secs = (ms) => App.t("unit.s", { n: (ms / 1000).toLocaleString(App.i18n.META[App.i18n.current()].tag) });
    const every = adv ? seg("every", [250, 500, 1000, 2000].map((ms) => [ms, secs(ms)])) : null;
    const corner = seg("corner", CORNERS.map((c) => [c, ""]));
    corner.classList.add("fpscorners");
    [...corner.children].forEach((b, i) => { b.className += " at-" + CORNERS[i]; b.title = App.t("fps.corner." + CORNERS[i]); b.setAttribute("aria-label", b.title); });
    const toggle = (key, text, tip) => {
      const el = h("div", { class: "trow", title: App.t(tip), onClick: () => change({ [key]: !set()[key] }) }, h("div", null, h("div", { class: "tt", text: App.t(text) })), h("span", { class: "toggle lg" }));
      el.paint = () => el.lastChild.classList.toggle("on", !!set()[key]);
      return el;
    };
    const desk = toggle("desktop", "fps.desktop", "fps.desktopTip"), clips = toggle("in_clips", "fps.clips", "fps.clipsTip");
    const everyRow = every && U.srow(App.t("fps.every"), every);
    if (every) everyRow.title = App.t("fps.everyTip");
    const keys = h("div");
    App.RecUI.ensureLoaded().then(() => {
      const tell = (k) => { say.textContent = k ? App.t("fps.askD", { key: k.replaceAll("+", " + ") }) : App.t("fps.askNoKey"); };
      keys.append(App.RecUI.shortcutRow("fps.key", "key.fpsTip", "fps_hotkey", tell));
      tell(App.RecUI.cfg().fps_hotkey);
    }).catch(() => {});

    repaint = () => {
      const n = set();
      // off: the one looked at last stays open
      edit = n.active ? n.active - 1 : Math.min(edit, presets().length - 1);
      [cards, lines, scene, size, back, text, every, corner, desk, clips].forEach((x) => x && x.paint());
      old.hidden = st.current !== false;
      warn.hidden = !st.error || !old.hidden; warn.textContent = st.error ? App.t("fps.err") : ""; warn.title = st.error || "";
    };
    // how solid the background and the numbers are belongs to the fine tuning
    const look = h("div", { class: "card2 sopts fpsopts" }, U.srow(App.t("fps.corner"), corner), size, adv ? everyRow : null, back, text, desk, clips, keys,
      h("p", { class: "muted fpsnote", text: App.t("fps.full"), title: App.t("fps.fullTip") }));
    const body = adv
      ? [cards, h("div", { class: "fpslook" }, lines, h("div", { class: "fpsside" }, scene, look))]
      : [h("div", { class: "fs-ask" }, h("h2", { text: App.t("fps.ask") }), say), cards,
        h("div", { class: "fpslook wide" }, scene, look)];
    page.replaceChildren(h("div", { class: "fans simple" }, head, h("div", { class: "fbody" }, h("div", { class: "fsimple2" + (adv ? " fpsadv" : "") }, body))));
    repaint();
    requestAnimationFrame(repaint);                       // once more when the sizes are known
  }

  async function poll() {
    if (S.view !== "fps") return stop();
    if (document.hidden) return;
    const before = asked;
    try {
      const n = await call("fps-status");
      if (S.view !== "fps" || waiting || before !== asked) return;   // a click came in between: its answer is newer
      const gate = !n.settings.enabled || !n.installed;
      st = n;
      if (gate) return render();
      if (!page.querySelector("input[type=range]:active")) repaint();
    } catch { /* the recorder may be restarting: next second */ }
  }
  const onSize = () => repaint();
  function start() {
    stop();
    timer = setInterval(poll, 1000);
    window.addEventListener("resize", onSize);
  }
  function stop() { clearInterval(timer); timer = 0; window.removeEventListener("resize", onSize); }

  async function turnOff() {
    try { await call('fps-set {"enabled":false}'); App.toast(App.t("fps.offDone"), "ok"); } catch (e) { toast(e); }
    render();
  }

  function gate(msg, busy, error) {
    stop();
    const cannot = !st.current && !st.can_install;
    page.replaceChildren(App.emptyState(App.t("fps.gate"), error || msg || (cannot ? App.t("fans.noBuild") : App.t("fps.gateD")), busy || cannot ? null : App.t("fps.on"), async () => {
      gate(App.t("fps.installing"), true);
      try {
        if (!st.current) await api.invoke("helper_install");
        await call('fps-set {"enabled":true}');
        await render();
      } catch (e) { gate(null, false, App.installError(e) || null); }      // a declined Windows prompt: back here, no error
    }));
    const b = page.querySelector(".empty button");
    if (b) b.title = App.t(st.current ? "fps.onTip" : "fps.onTipInstall");
  }

  async function render() {
    page = App.$("#v-fps");
    try { st = await call("fps-status"); } catch {
      if (S.view !== "fps") return;
      stop();
      page.replaceChildren(App.emptyState(App.t("st.off"), App.t("fps.noRecD"), App.t("st.start"), async (e) => {
        e.currentTarget.disabled = true;
        try { await api.invoke("recorder_launch"); } catch (err) { toast(err); }
        for (let i = 0; i < 10 && S.view === "fps"; i++) { await new Promise((r) => setTimeout(r, 1000)); if (await call("fps-status").catch(() => null)) break; }
        if (S.view === "fps") render();
      }));
      return;
    }
    if (S.view !== "fps") return;
    if (!st.settings.enabled || !st.installed) return gate();
    draw();
    start();
  }

  return { render, leave: stop };
})();
