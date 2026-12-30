"use strict";
/* Fans page: fan curves through a small LibreHardwareMonitor helper (installed only when the user enables it, see
   src-tauri/src/fans.rs; the recorder runs the control loop, crates/ml-recorder/src/fans.rs). FANS-SPEC.md has the plan.
   Simple view: Quiet / Normal / Performance and what the PC does now; the microphone tuning is fans-tune.js. Advanced
   views: fans-adv.js (Panel, Curves, Wiring).
   One setup (`setup`, the same JSON the recorder keeps in fans.json), two levels. Design: DESIGN.md. */

(function () {
  const { h, S, api } = App;
  const T0 = 30, T1 = 90;
  let page = null, st = {}, setup = null, timer = 0, saveT = 0, bodyEl = null, chipEl = null, closeEl = null;
  const sel = { ctl: null, curve: null };
  const liveFns = [];
  let importPaths = [];
  const clone = (o) => JSON.parse(JSON.stringify(o));

  /** which level and which Advanced view were open last (kept in the app's preferences) */
  const pref = () => (App.P.fans ||= { level: "simple", adv: "curves" });

  const toast = (e) => App.toast(App.t("fans.err", { err: e }), "err");
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

  /* ───── setup helpers (shared with fans-adv.js) ───── */

  const sensorOf = (id) => (st.sensors || []).find((s) => s.id === id);
  const value = (id) => num(st.values && st.values[id]);
  const control = (id) => setup.controls.find((c) => c.id === id);
  const curveOf = (id) => setup.curves.find((c) => c.id === id);
  const visible = () => setup.controls.filter((c) => !c.hidden);
  const hwTag = (s) => (/^Cpu/.test(s.hw_type) ? "CPU" : /^Gpu/.test(s.hw_type) ? "GPU" : s.hw_type === "SuperIO" || s.hw_type === "Motherboard" ? App.t("fans.board") : s.hw);
  const sensorName = (id) => {
    if (id === "mix:preset") return App.t("fans.mixAuto");
    if (id && id.startsWith("mix:")) return (setup.mixes.find((m) => "mix:" + m.id === id) || { name: id }).name;
    const s = sensorOf(id);
    return (setup.names && setup.names[id]) || (s ? `${hwTag(s)} · ${s.name}` : id || "");
  };
  const tempSensors = () => (st.sensors || []).filter((s) => s.kind === "temperature");
  /** the temperature people think of as "CPU" and "GPU": the package / core sensor */
  function primary(kind) {
    const list = tempSensors().filter((s) => (kind === "cpu" ? /^Cpu/ : /^Gpu/).test(s.hw_type));
    return (list.find((s) => /package|tctl|core \(max\)|gpu core/i.test(s.name)) || list[0] || {}).id || null;
  }

  /** the power draw in watts of the CPU or the graphics card (its package sensor), or null when the helper does not report it */
  function power(kind) {
    const s = (st.sensors || []).find((x) => x.kind === "power" && (kind === "cpu" ? /^Cpu/ : /^Gpu/).test(x.hw_type) && /package/i.test(x.name));
    return s ? value(s.id) : null;
  }

  /** a sensor's value, with custom Mix sensors worked out here (the recorder does the same for the real control) */
  function temp(id) {
    if (!id) return null;
    if (id.startsWith("mix:")) {
      const m = setup.mixes.find((x) => "mix:" + x.id === id);
      if (!m) return null;
      const v = m.inputs.map(temp);
      if (v.some((x) => x == null) || !v.length) return null;
      return m.func === "min" ? Math.min(...v) : m.func === "avg" ? v.reduce((a, b) => a + b) / v.length : m.func === "sum" ? v.reduce((a, b) => a + b) : m.func === "sub" ? v[0] - v.slice(1).reduce((a, b) => a + b, 0) : Math.max(...v);
    }
    return value(id);
  }
  const curveSrc = (c) => (c && c.src !== undefined ? c.src : null);
  const interp = (pts, t) => {
    if (!pts.length) return 0;
    if (t <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (t <= pts[i][0]) { const a = pts[i - 1], b = pts[i], sp = b[0] - a[0]; return sp <= 0 ? b[1] : a[1] + (b[1] - a[1]) * (t - a[0]) / sp; }
    }
    return pts[pts.length - 1][1];
  };
  /** the points a curve is drawn with, whatever its type */
  function pointsOf(c) {
    if (c.type === "graph") return c.points;
    if (c.type === "linear") return [[c.tmin, c.pmin], [c.tmax, c.pmax]];
    if (c.type === "flat") return [[T0, c.pct], [T1, c.pct]];
    if (c.type === "trigger") return [[T0, c.idle_pct], [c.idle_t, c.idle_pct], [c.load_t, c.load_pct], [T1, c.load_pct]];
    if (c.type === "auto") return [[c.idle_t, c.min], [c.load_t, c.max]];
    return [];
  }
  const liveTemp = (c) => (c.type === "graph" || c.type === "linear" || c.type === "trigger" || c.type === "auto" ? temp(c.src) : null);

  /** the percent a control is at now: what the recorder gave it, or what the hardware reads when Buffer does not drive it */
  function pctOf(c) {
    const o = st.outputs && st.outputs[c.id];
    const v = o != null ? o : value(c.id);
    return v == null ? 0 : Math.round(v);
  }
  const rpmOf = (c) => { const v = c.fan ? value(c.fan) : null; return v == null ? null : Math.round(v / 10) * 10; };
  const driven = (c) => c.mode !== "auto" && st.outputs && st.outputs[c.id] != null && (st.taken || []).includes(c.id);

  /** pending changes are sent 250 ms after the last one */
  let dirty = false;
  function commit() {
    const offer = undoEl;
    detach();
    // Undo puts the whole setup back: after a further change it would take that away too
    if (offer && offer === undoEl) { offer.remove(); undoEl = null; }
    dirty = true; edits++;
    clearTimeout(saveT);
    saveT = setTimeout(() => flush().catch(toast), 250);
  }
  /** sends what is pending; without changes nothing is sent (the recorder may know more: Detect pairs fans there) */
  async function flush() {
    clearTimeout(saveT);
    if (!dirty || !setup) return;
    dirty = false;
    try { await api.invoke("fans_setup_set", { setup }); edits++; } catch (e) { dirty = true; throw e; }      // a status asked for before this is older
  }
  /** a change that replaces the user's own work: one click brings the setup back as it was */
  let undoEl = null;
  function undoable(msg, prev, stays = false) {
    const el = App.toast(msg, "ok", { label: App.t("ra.undo"), run: () => { adopt(prev); commit(); if (S.view === "fans" && page.querySelector(".fans")) draw(); } });
    undoEl = stays ? null : el;
  }
  /** curves of a mode are named by the recorder in English: shown in the user's language */
  const curveName = (c) => (setup.preset && c.id.startsWith("preset:") ? App.t("fans.m." + setup.preset) + " · " + App.t("fans.g." + c.id.slice(7)) : c.name);

  /* A mode's curves are the recorder's. When the user changes one of them, or what drives a fan, the whole becomes the user's
     own setup (undo brings the mode back). `shape` is what that comparison looks at, `base` the setup as it came. */
  let base = null, baseShape = "", edits = 0;
  const shape = (s) => JSON.stringify([s.controls.map((c) => [c.id, c.mode, c.curve, c.mode === "manual" ? c.manual : 0]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), s.curves.filter((c) => c.id.startsWith("preset:")), s.preset]);
  function adopt(s) {
    setup = clone(s);
    setup.mixes ||= []; setup.curves ||= []; setup.controls ||= []; setup.layout ||= {};
    dirty = false; edits++;
    base = setup.preset ? clone(setup) : null; baseShape = shape(setup);
  }
  function detach() {
    if (!setup.preset || !base || shape(setup) === baseShape) return;
    const prev = base, name = App.t("fans.m." + setup.preset);
    const names = setup.curves.filter((c) => c.id.startsWith("preset:")).map((c) => [c, curveName(c)]);
    delete setup.preset; setup.own = {}; base = null;
    names.forEach(([c, n]) => { c.name = n; });
    undoable(App.t("fans.nowOwn", { name }), prev, true);          // the way back to the mode: stays while a slider is dragged on
    if (App.FansAdv.modeChanged) App.FansAdv.modeChanged();
  }
  /** what the recorder changed on its own: the shortcut switched the mode, or a mode's curves were made again */
  function absorb(n, seen) {
    if (!n || dirty || seen !== edits || page.querySelector(".fov")) return;
    const pre = n.curves.filter((c) => c.id.startsWith("preset:"));
    if (n.preset === setup.preset && JSON.stringify(n.tuned) === JSON.stringify(setup.tuned)) {
      if (!n.preset || shape(n) === shape(setup)) return;
      // same mode, new numbers (a fan moved to another place): written into the curves the views hold
      if (pre.every((c) => curveOf(c.id)) && pre.length === setup.curves.filter((c) => c.id.startsWith("preset:")).length) {
        pre.forEach((c) => Object.assign(curveOf(c.id), clone(c)));
        n.controls.forEach((c) => { const m = control(c.id); if (m) { m.mode = c.mode; m.curve = c.curve; } });
        base = clone(setup); baseShape = shape(setup);
        return;
      }
    }
    adopt(n);
    if (pref().level === "simple") repaint(); else draw();
  }
  const uid = (p) => p + Math.random().toString(36).slice(2, 7);

  /* ───── small widgets ───── */

  /** a value the user sets: smooth line + playhead (DESIGN.md), 5 % per wheel notch, Shift = fine */
  function slider({ min = 0, max = 100, step = 5, value: v0 = 0, live = null, onInput }) {
    const el = h("div", { class: "fsl", tabindex: 0 }, h("i", { class: "fl" }), live ? h("i", { class: "lv", "data-lv": live }) : null, h("b", { class: "ph" }));
    let v = v0;
    // 5 % per wheel notch on a percent; short ranges (the dial's 5 steps, degrees, seconds) move by their own step
    const notch = Math.max(step, Math.round((max - min) / 20 / step) * step);
    const draw = () => { const p = ((v - min) / (max - min)) * 100; el.querySelector(".fl").style.width = p + "%"; el.querySelector(".ph").style.left = p + "%"; };
    const from = (x, fine) => {
      const r = el.getBoundingClientRect(), s = fine ? 1 : step;
      v = clamp(Math.round((min + ((x - r.left) / r.width) * (max - min)) / s) * s, min, max); draw(); onInput && onInput(v);
    };
    el.addEventListener("pointerdown", (e) => { el.setPointerCapture(e.pointerId); from(e.clientX, e.shiftKey); el.onpointermove = (ev) => from(ev.clientX, ev.shiftKey); });
    for (const ev of ["pointerup", "pointercancel"]) el.addEventListener(ev, () => { el.onpointermove = null; });
    el.addEventListener("wheel", (e) => { e.preventDefault(); v = clamp(v + (e.deltaY < 0 ? notch : -notch), min, max); draw(); onInput && onInput(v); }, { passive: false });
    el.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
      if (d) { e.preventDefault(); v = clamp(v + d, min, max); draw(); onInput && onInput(v); }
    });
    el.set = (nv) => { v = nv; draw(); };
    draw();
    return el;
  }

  /** a row of short segments: something that happens (a live level), brighter to the right */
  const scan = (kind, id, n = 14, tall = false) => h("span", { class: "fscan" + (tall ? " tall" : ""), "data-scan": kind, "data-id": id, "data-n": n }, Array.from({ length: n }, () => h("i")));

  /** label + slider + number, as one settings row */
  function numRow(label, tip, v, min, max, step, unit, on) {
    const out = h("span", { class: "fnum mono", text: v + unit });
    const s = slider({ min, max, step, value: v, onInput: (x) => { out.textContent = x + unit; on(x); } });
    return h("div", { class: "srow", title: tip }, h("span", { class: "lb", text: label }), h("div", { class: "fval" }, s, out));
  }

  /* ───── curve graph: the set curve is a line, the live temperature a playhead marker ───── */

  function graph(host, cid, { w = 520, h: hh = 300, edit = false, compact = false, onEdit } = {}) {
    const c = curveOf(cid);
    if (!c) { host.replaceChildren(); return; }
    const L = compact ? 28 : 36, R = 12, Tp = 10, B = compact ? 20 : 26;
    const X = (t) => L + ((t - T0) / (T1 - T0)) * (w - L - R), Y = (p) => Tp + ((100 - p) / 100) * (hh - Tp - B);
    // imported curves may reach outside 30-90 °C: the axis grows to show every point
    const all = pointsOf(c), T0 = Math.min(30, ...all.map((p) => Math.floor(p[0] / 10) * 10)), T1 = Math.max(90, ...all.map((p) => Math.ceil(p[0] / 10) * 10));
    const pts = c.type === "flat" ? [[T0, c.pct], [T1, c.pct]] : all, editable = edit && (c.type === "graph" || c.type === "flat" || c.type === "linear");
    const line = pts.map(([t, p], i) => (i ? "L" : "M") + X(t).toFixed(1) + " " + Y(p).toFixed(1)).join(" ");
    let s = `<svg class="gsvg" viewBox="0 0 ${w} ${hh}" role="img" aria-label="${App.t("fans.type." + c.type)}"><defs><linearGradient id="gg-${host.id || "g"}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="s0"/><stop offset="1" class="s1"/></linearGradient></defs>`;
    for (let t = T0; t <= T1; t += 10) s += `<line class="gl" x1="${X(t)}" x2="${X(t)}" y1="${Tp}" y2="${hh - B}"/><text x="${X(t)}" y="${hh - 6}" text-anchor="middle">${t}°</text>`;
    for (let p = 0; p <= 100; p += 25) s += `<line class="gl" x1="${L}" x2="${w - R}" y1="${Y(p)}" y2="${Y(p)}"/><text x="${L - 6}" y="${Y(p) + 3}" text-anchor="end">${p}</text>`;
    if (pts.length) {
      s += `<path class="ga" d="${line} L${X(pts[pts.length - 1][0])} ${Y(0)} L${X(pts[0][0])} ${Y(0)}Z" fill="url(#gg-${host.id || "g"})"/><path class="gc" d="${line}"/>`;
      if (c.type !== "trigger" && c.type !== "auto") pts.forEach(([t, p], i) => { s += `<g class="pt" data-i="${i}"><circle class="hit" cx="${X(t)}" cy="${Y(p)}" r="16"/><circle class="dot" cx="${X(t)}" cy="${Y(p)}" r="${editable ? 5 : 3.2}"/></g>`; });
    }
    s += `<g class="live"><line y1="${Tp}" y2="${hh - B}"/><circle r="4.5"/><text class="lt" y="${Tp + 10}"></text></g></svg>`;
    host.innerHTML = s;
    const svg = host.querySelector("svg"), g = svg.querySelector(".live");
    const upd = () => {
      const t = liveTemp(c);
      g.style.display = t == null ? "none" : "";
      if (t == null) return;
      const x = X(clamp(t, T0, T1)), p = interp(pointsOf(c), t), tx = g.querySelector(".lt");
      g.querySelector("line").setAttribute("x1", x); g.querySelector("line").setAttribute("x2", x);
      g.querySelector("circle").setAttribute("cx", x); g.querySelector("circle").setAttribute("cy", Y(p));
      tx.textContent = `${t.toFixed(0)}° → ${Math.round(p)}%`; tx.setAttribute("x", x > w - 90 ? x - 6 : x + 6); tx.setAttribute("text-anchor", x > w - 90 ? "end" : "start");
    };
    upd.host = host;
    for (let i = liveFns.length - 1; i >= 0; i--) if (liveFns[i].host === host || !liveFns[i].host.isConnected) liveFns.splice(i, 1);
    liveFns.push(upd); upd();
    if (!editable) return;
    const toTP = (e) => { const r = svg.getBoundingClientRect(); return [((e.clientX - r.left) * w) / r.width, ((e.clientY - r.top) * hh) / r.height]; };
    const redraw = () => { graph(host, cid, { w, h: hh, edit, compact, onEdit }); onEdit && onEdit(); commit(); };
    svg.querySelectorAll(".pt").forEach((el) => el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const i = +el.dataset.i;
      const move = (ev) => {
        const r = host.querySelector("svg").getBoundingClientRect();
        const mx = ((ev.clientX - r.left) * w) / r.width, my = ((ev.clientY - r.top) * hh) / r.height, step = ev.shiftKey ? 1 : 5;
        const t = Math.round((T0 + ((mx - L) / (w - L - R)) * (T1 - T0)) / step) * step, p = Math.round((100 - ((my - Tp) / (hh - Tp - B)) * 100) / step) * step;
        if (c.type === "graph") {
          const lo = i ? c.points[i - 1][0] + 1 : T0, hi = i < c.points.length - 1 ? c.points[i + 1][0] - 1 : T1;
          c.points[i] = [clamp(t, lo, hi), clamp(p, 0, 100)];
        } else if (c.type === "flat") c.pct = clamp(p, 0, 100);
        else if (c.type === "linear") {
          if (i === 0) { c.tmin = clamp(t, T0, c.tmax - 1); c.pmin = clamp(p, 0, 100); } else { c.tmax = clamp(t, c.tmin + 1, T1); c.pmax = clamp(p, 0, 100); }
        }
        redraw();
      };
      const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); };
      addEventListener("pointermove", move); addEventListener("pointerup", up);
    }));
    if (c.type === "graph") svg.addEventListener("dblclick", (e) => {
      const hit = e.target.closest(".pt"), [mx] = toTP(e);
      if (hit) { if (c.points.length > 2) c.points.splice(+hit.dataset.i, 1); } else {
        const t = Math.round((T0 + ((mx - L) / (w - L - R)) * (T1 - T0)) / 5) * 5;
        if (t > c.points[0][0] && t < c.points[c.points.length - 1][0] && !c.points.some((q) => q[0] === t)) { c.points.push([t, Math.round(interp(c.points, t))]); c.points.sort((a, b) => a[0] - b[0]); }
      }
      redraw();
    });
  }

  /* ───── live updates (once a second, in place) ───── */

  function tick() {
    if (Date.now() - hist5.at > 900) {
      hist5.at = Date.now();
      for (const k of ["cpu", "gpu"]) { const v = temp(primary(k)); if (v != null) hist5[k].push(v); if (hist5[k].length > 300) hist5[k].shift(); }
    }
    $$("[data-temp]").forEach((e) => { const v = temp(e.dataset.temp); e.textContent = v == null ? "–" : v.toFixed(0); });
    $$("[data-scan]").forEach((e) => {
      const n = +e.dataset.n, k = e.dataset.scan, id = e.dataset.id;
      let p = 0;
      if (k === "temp") { const v = temp(id); p = v == null ? 0 : (v - T0) / (T1 - T0); } else { const c = control(id); p = c ? pctOf(c) / 100 : 0; }
      const lit = Math.round(clamp(p, 0, 1) * n);
      [...e.children].forEach((c, i) => { c.style.opacity = i < lit ? (0.38 + (0.62 * i) / Math.max(1, n - 1)).toFixed(2) : ""; });
    });
    setup.controls.forEach((c) => {
      const p = pctOf(c), r = rpmOf(c), gpu = /^Gpu/.test((sensorOf(c.id) || {}).hw_type || "");
      // a header with a fan that reads 0 rpm shows no signal (a card legitimately sits at 0 rpm in its zero-rpm mode)
      $$(`.frow[data-c="${CSS.escape(c.id)}"]`).forEach((e) => e.classList.toggle("nosig", !gpu && !!c.fan && r === 0));
      $$(`[data-pct="${CSS.escape(c.id)}"]`).forEach((e) => { e.textContent = p; });
      $$(`[data-rpm="${CSS.escape(c.id)}"]`).forEach((e) => { e.textContent = r == null ? "–" : r; });
      $$(`[data-lv="${CSS.escape(c.id)}"]`).forEach((e) => { e.style.width = p + "%"; });
      $$(`[data-dot="${CSS.escape(c.id)}"]`).forEach((e) => { e.className = "dot " + (c.mode === "auto" ? "off" : c.mode === "manual" ? "own" : driven(c) ? "" : "idle"); });
    });
    liveFns.forEach((f) => f());
    if (App.FansAdv && App.FansAdv.tick) App.FansAdv.tick();
    chip();
  }
  const $$ = (s) => page.querySelectorAll(s);

  /** engine state next to the title: ready, paused because another fan program is running, or gone */
  function chip() {
    if (!chipEl) return;
    if (!st.connected) {
      chipEl.hidden = false;
      chipEl.className = "chip warn"; chipEl.textContent = App.t("fans.reconnecting"); chipEl.title = st.error || "";
      if (closeEl) closeEl.hidden = true;
      return;
    }
    const cf = st.conflicts || [], all = cf.find((x) => !x.gpu_only), gpu = cf.find((x) => x.gpu_only);
    // all is well = nothing to say
    chipEl.hidden = !all && !gpu && !st.failed;
    chipEl.className = "chip warn";
    chipEl.textContent = all ? App.t("fans.paused", { name: all.name }) : gpu ? App.t("fans.pausedGpu", { name: gpu.name }) : App.t("fans.failsafe");
    chipEl.title = all || gpu ? App.t("fans.pausedTip") : App.t("fans.tip");
    // only FanControl can be closed from here (its hidden service is what keeps the conflict alive)
    if (closeEl) closeEl.hidden = !(all && all.name === "FanControl");
  }

  async function closeConflict() {
    closeEl.disabled = true;
    try { await api.invoke("fans_close_conflict", { name: "FanControl" }); App.toast(App.t("fans.closedOther", { name: "FanControl" })); }
    catch (e) { toast(e); }
    finally { closeEl.disabled = false; }
  }

  async function poll() {
    if (S.view !== "fans") return stop();
    try {
      const seen = edits, n = await api.invoke("fans_status");
      if (S.view !== "fans") return;
      // no answer from the recorder (restarting, or closed): keep the page for a moment, then say it is off
      if (n.recorder === false) {
        st = { ...st, connected: false, values: {}, outputs: {}, taken: [], error: "" };
        if (++gone >= 5) render(); else tick();
        return;
      }
      gone = 0;
      st = n;
      if (!st.enabled || !st.installed) { render(); return; }
      absorb(n.setup, seen);
      paintProfile();
      tick();
    } catch (_) { /* the recorder may be restarting: try again next second */ }
  }
  let gone = 0;
  function start() { stop(); gone = 0; timer = setInterval(poll, 1000); }
  function stop() { clearInterval(timer); timer = 0; }

  /* ───── gate and page ───── */

  /** set by the gate's "take over from FanControl": once the page is up, the import dialog opens by itself */
  let importAfter = false;
  function gate(msg, busy, error) {
    stop();
    const unavailable = !st.installed && !st.downloadable && !st.dev_build;
    const enable = async (andImport) => {
      importAfter = andImport; askSetup = !andImport;
      gate(App.t("fans.installing"), true);
      try {
        if (!st.installed) await api.invoke("fans_install");
        await api.invoke("fans_enable");
        await render();
      } catch (e) { importAfter = false; gate(null, false, App.installError(e) || null); }   // a declined UAC prompt: back to the gate, no error
    };
    page.replaceChildren(App.emptyState(App.t("fans.gate"), error || msg || (unavailable ? App.t("fans.noBuild") : App.t("fans.gateD")), busy || unavailable ? null : App.t("fans.enable"), () => enable(false)));
    const empty = page.querySelector(".empty");
    const b = empty && empty.querySelector("button");
    if (b) b.title = App.t("fans.tip");
    if (busy || unavailable || !empty) return;
    // FanControl on this PC: propose taking over from it (its curves come along) instead of only warning later
    const seq = ++gateSeq;
    api.invoke("fans_import_find").catch(() => []).then((paths) => {
      if (seq !== gateSeq || !empty.isConnected || !(paths && paths.length)) return;
      importPaths = paths;
      empty.append(h("div", { class: "gateother", title: App.t("fans.takeTip") },
        h("span", { class: "muted", text: App.t("fans.foundOther", { name: "FanControl" }) }),
        h("button", { class: "btn acc", text: App.t("fans.import"), onClick: () => enable(true) })));
    });
  }
  let gateSeq = 0;

  function noRecorder() {
    stop();
    page.replaceChildren(App.emptyState(App.t("st.off"), App.t("fans.noRecD"), App.t("st.start"), async () => {
      gate(App.t("fans.starting"), true);
      try { await api.invoke("recorder_launch"); } catch (e) { toast(e); }
      for (let i = 0; i < 10 && S.view === "fans"; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const n = await api.invoke("fans_status").catch(() => null);
        if (n && n.recorder !== false) break;
      }
      if (S.view === "fans") render();
    }));
  }

  async function render() {
    page = App.$("#v-fans");
    try { st = await api.invoke("fans_status"); } catch (_) { st = {}; }
    if (S.view !== "fans") return;
    // the recorder runs the fans: without it "Enable" would be the wrong offer
    if (st.installed && st.recorder === false) return noRecorder();
    if (!st.installed || !st.enabled) return gate();
    // the recorder starts the helper and reads the sensors; that takes a few seconds the first time
    for (let i = 0; !st.connected && i < 40; i++) {
      gate(App.t("fans.starting"), true);
      await new Promise((r) => setTimeout(r, 1000));
      try { st = await api.invoke("fans_status"); } catch (_) { /* retry */ }
      if (S.view !== "fans") return;
    }
    if (!st.connected) return gate(null, false, st.error || App.t("fans.noHelper"));
    try { importPaths = await api.invoke("fans_import_find"); } catch (_) { importPaths = []; }
    adopt(st.setup);
    App.FansAdv.bind(kit);
    if (!sel.ctl || !control(sel.ctl) || (control(sel.ctl).hidden && visible().length)) sel.ctl = (visible()[0] || setup.controls[0] || {}).id || null;
    if (!sel.curve || !curveOf(sel.curve)) sel.curve = (control(sel.ctl) || {}).curve || (setup.curves[0] || {}).id || null;
    // Laptops steer their fans through the embedded controller, which LibreHardwareMonitor cannot write: temperatures
    // are listed but there is nothing to control. Say so instead of showing an empty list.
    if (!setup.controls.length && !(st.sensors || []).some((x) => x.control)) {
      stop();
      importAfter = false;
      // "Turn off" leaves the elevated helper and its task installed; "Remove" takes them away too (same as Settings)
      const remove = App.ui.sure(App.t("fans.removeHelper"), App.t("fans.removeTip"), async (b) => {
        try { await api.invoke("fans_uninstall"); App.toast(App.t("fans.removed"), "ok"); } catch (err) { App.toast(App.t("fans.err", { err }), "err"); b.disabled = false; return; }
        render();
      });
      page.replaceChildren(App.emptyState(App.t("fans.noControl"), App.t("fans.noControlD"), App.t("fans.off"), turnOff, [remove]));
      return;
    }
    draw();
    start();
    if (importAfter) { importAfter = false; if (importPaths.length) openImport(); }
    else if (askSetup && App.FansSetup.needed(kit)) openSetup();
    askSetup = false;
  }

  const openSetup = (all) => App.FansSetup.open(kit, { askCase: all === true, setMode, adopt, redraw: () => draw(), modeCard });
  /** set when the fans were turned on just now: the few questions come by themselves, once */
  let askSetup = false;

  function head() {
    chipEl = h("span", { class: "chip warn", hidden: true });
    closeEl = h("button", { class: "chip warn", text: App.t("fans.closeOther", { name: "FanControl" }),
      title: App.t("fans.closeOtherTip"), hidden: true, onClick: closeConflict });
    // everything that is done once in a while lives in one menu, so the page shows only what is used every day
    const items = () => [
      [App.t("fans.su.card") + "…", () => openSetup(true)],
      [App.t("fans.detect") + "…", openDetect],
      [App.t("fans.wiz.open") + "…", () => App.FansWizard.open(kit, () => draw(), App.FansAdv.stage())],
      ...(importPaths.length ? [[App.t("fans.import") + "…", openImport]] : []),
      ...(pref().level === "adv" ? ["-", [App.t("fans.copyCode"), copyCode], [App.t("fans.pasteCode") + "…", pasteCode]] : []),
      "-", [App.t("fans.off"), turnOff]];
    return h("div", { class: "eqhead" }, h("h1", { text: App.t("nav.fans") }),
      App.ui.segc([["simple", App.t("rgb.simple")], ["adv", App.t("rgb.advanced")]], pref().level, (v) => { pref().level = v; App.persist(); draw(); }),
      chipEl, closeEl, h("span", { class: "sp" }),
      h("button", { class: "fico fmore", text: "⋯", title: App.t("fans.more"), "aria-label": App.t("fans.more"), onClick: (e) => App.ctxMenu(e, items()) }));
  }

  /** Detect: new controls first (the recorder's quick scan), then each board fan is spun up in turn and paired with the speed
      sensor that answers; the case schematic shows which fan is being tried. It is audible, so it starts only on a click. */
  async function openDetect() {
    try { await flush(); } catch (e) { return toast(e); }
    const busy = (st.conflicts || []).some((c) => !c.gpu_only);
    let tm = 0, running = false;
    // closing the window ends a running detection: the fan being tried goes back at once
    const close = async () => {
      clearInterval(tm); closeBtn.disabled = true;
      if (running) await api.invoke("fans_probe", { stop: true }).catch(() => {});
      stage.destroy(); ov.remove(); render();
    };
    const caseEl = h("div", { class: "fcase2" }), rows = h("div", { class: "fpairs" }), prog = scan("none", "", 24, true);
    const title = h("div", { class: "ftitle sm", text: App.t(busy ? "fans.det.busy" : "fans.det.intro") });
    const startBtn = h("button", { class: "btn acc", text: App.t("fans.det.start"), disabled: busy, onClick: go });
    const closeBtn = h("button", { class: "btn ghost", text: App.t("common.cancel"), onClick: close });
    // the RGB page's case, as on the Case view: the fan being tried spins and glows
    const stage = App.FansStage.mount(caseEl, kit, { compact: true });
    const fresh = () => stage.relayout();
    const nameOf = (id) => (control(id) || { name: id }).name;
    function update(p) {
      stage.setLit(p.current);
      const lit = p.total ? Math.round((p.index / p.total) * 24) : 0;
      [...prog.children].forEach((c, i) => { c.style.opacity = i < lit ? (0.38 + (0.62 * i) / 23).toFixed(2) : ""; });
      if (p.running) title.textContent = App.t("fans.det.step", { n: p.index + 1, total: p.total });
      for (let i = rows.children.length; i < p.results.length; i++) {
        const [cid, fan, rise] = p.results[i];
        rows.append(h("div", { class: "fpair" }, h("span", { text: nameOf(cid) }), fan ? h("b", { text: `${sensorName(fan)} · +${Math.round(rise)} rpm` }) : h("span", { class: "muted", text: App.t("fans.det.none") })));
      }
    }
    async function go() {
      startBtn.hidden = true; title.textContent = App.t("fans.starting");
      try {
        await api.invoke("fans_detect");
        st = await api.invoke("fans_status");
        st.setup.controls.forEach((c) => { const m = control(c.id); if (!m) setup.controls.push(c); });
        fresh();
        await api.invoke("fans_probe");
        running = true;
      } catch (e) { toast(e); title.textContent = String(e); return; }
      tm = setInterval(async () => {
        let s; try { s = await api.invoke("fans_status"); } catch (_) { return; }
        const p = s.probe || { results: [] };
        update(p);
        if (p.done) {
          clearInterval(tm); running = false; startBtn.remove(); closeBtn.textContent = App.t("common.close");
          title.textContent = p.error ? App.t("fans.det.err", { err: p.error }) : App.t("fans.det.done", { n: p.results.filter((r) => r[1]).length });
        }
      }, 700);
    }
    const ov = h("div", { class: "fov" }, h("div", { class: "card2 fpad fdlg wide", role: "dialog", "aria-label": App.t("fans.detect") },
      h("div", { class: "fdetl" }, caseEl), h("div", { class: "fstack" }, App.ui.cap(App.t("fans.detect")), title, prog, rows, h("div", { class: "rowflex" }, startBtn, closeBtn))));
    page.querySelector(".fans").append(ov);
  }

  async function turnOff() {
    try { await flush(); await api.invoke("fans_disable"); App.toast(App.t("fans.offDone"), "ok"); } catch (e) { toast(e); }
    render();
  }

  function draw() {
    liveFns.length = 0;
    bodyEl = h("div", { class: "fbody" });
    repaint = () => {};
    const adv = pref().level === "adv";
    page.replaceChildren(h("div", { class: "fans" + (adv ? "" : " simple") }, head(), adv ? h("div", { class: "fadvhead" }, App.FansAdv.switcher(kit), profileBar()) : null, bodyEl));
    if (adv) App.FansAdv.render(bodyEl, kit); else simple();
    tick();
  }

  /* ───── profiles and share codes ───── */

  let savedBar = null;
  const paintProfile = () => { if (savedBar) savedBar.setDirty(!!st.profile && !setup.preset && !!st.profile_changed); };
  /** saved copies of the whole setup; a share code carries only the curves and Mix sensors (the rest is this PC's hardware) */
  function profileBar() {
    const names = st.profiles || [], active = st.profile;
    const run = async (action, name) => { try { await flush(); await api.invoke("fans_profile", { action, name }); await render(); return true; } catch (e) { toast(e); return false; } };
    /** another profile replaces the setup: changes that were never saved into the old one can be brought back */
    const load = async (name) => {
      try { await flush(); st = await api.invoke("fans_status"); } catch (e) { return toast(e); }
      const lost = !setup.preset && (!active || st.profile_changed), prev = clone(setup);
      if (!(await run("load", name)) || !lost) return;
      App.toast(App.t("fans.profileLoaded", { name }), "ok", { label: App.t("ra.undo"), run: async () => {
        try { if (active) await api.invoke("fans_profile", { action: "load", name: active }); await api.invoke("fans_setup_set", { setup: prev }); } catch (e) { return toast(e); }
        dirty = false;
        if (S.view === "fans") render();
      } });
    };
    const save = (name) => run("save", name).then((ok) => ok && App.toast(App.t("fans.profileSaved", { name }), "ok"));
    savedBar = App.ui.saved({
      cap: App.t("fans.profiles"), active: setup.preset ? "" : active, items: names.map((n) => ({ id: n, name: n })),
      onPick: (n) => (n !== active || setup.preset) && load(n),
      saveTip: active && App.t("fans.profileUpdateTip", { name: active }), onSave: active ? () => save(active) : null,
      addTip: App.t("fans.profileNew"), placeholder: App.t("fans.profileName"), onAdd: save,
      delTip: App.t("fans.profileDel"), onDelete: active ? () => run("delete", active) : null,
    });
    paintProfile();
    return savedBar;
  }

  async function copyCode() {
    await App.share.copy(await App.share.encode("FAN", { curves: setup.curves.map((c) => ({ ...c, name: curveName(c) })), mixes: setup.mixes }));
    App.toast(App.t("fans.codeCopied"), "ok");
  }
  function pasteCode() {
    const close = () => ov.remove();
    const inp = h("input", { class: "field", placeholder: "BUF-FAN1.…", spellcheck: false });
    const go = async () => { if (await addFromCode(inp.value)) { close(); pref().adv = "curves"; draw(); } };
    inp.onkeydown = (e) => { if (e.key === "Enter") go(); if (e.key === "Escape") close(); };
    const ov = h("div", { class: "fov", onClick: (e) => e.target === ov && close() }, h("div", { class: "card2 fpad fdlg", role: "dialog", "aria-label": App.t("fans.pasteCode") },
      App.ui.cap(App.t("fans.pasteCode")), h("div", { class: "muted fhint", text: App.t("fans.codeTip") }), inp,
      h("div", { class: "rowflex" }, h("span", { class: "sp" }), h("button", { class: "btn ghost", text: App.t("common.cancel"), onClick: close }), h("button", { class: "btn acc", text: App.t("fans.codeAdd"), onClick: go }))));
    page.querySelector(".fans").append(ov); inp.focus();
  }

  /** A pasted code is untrusted text: only known curve types, numbers clamped to their ranges, sensors that exist here. */
  async function addFromCode(text) {
    const v = await App.share.decode("FAN", text);
    if (!v || !Array.isArray(v.curves)) { toast(App.t("fans.codeBad")); return 0; }
    const num = (x, a, b, d) => (typeof x === "number" && isFinite(x) ? clamp(x, a, b) : d);
    const known = new Set([...tempSensors().map((s) => s.id)]);
    const fallback = primary("cpu") || primary("gpu") || "";
    const ids = new Map(), mixes = [];
    for (const m of (v.mixes || []).slice(0, 8)) {
      const inputs = (Array.isArray(m.inputs) ? m.inputs : []).filter((i) => known.has(i));
      if (!inputs.length || typeof m.id !== "string") continue;
      const id = uid("s");
      ids.set("mix:" + m.id, "mix:" + id);
      mixes.push({ id, name: String(m.name || "Mix").slice(0, 40), func: ["max", "min", "avg", "sum", "sub"].includes(m.func) ? m.func : "max", inputs });
    }
    const src = (s) => (known.has(s) ? s : ids.get(s) || fallback);
    const curves = [];
    for (const c of v.curves.slice(0, 24)) {
      const base = { id: uid("s"), name: String(c.name || "").slice(0, 40) || App.t("fans.newCurveName", { n: setup.curves.length + curves.length + 1 }), hyst: num(c.hyst, 0, 10, 0), resp: num(c.resp, 0, 20, 0), skip_edges: c.skip_edges !== false };
      let kind = null;
      if (c.type === "graph" && Array.isArray(c.points)) {
        const pts = c.points.slice(0, 12).filter((p) => Array.isArray(p)).map((p) => [num(p[0], 20, 100, 50), num(p[1], 0, 100, 50)]).sort((a, b) => a[0] - b[0]);
        if (pts.length >= 2) kind = { type: "graph", src: src(c.src), points: pts };
      } else if (c.type === "linear") kind = { type: "linear", src: src(c.src), tmin: num(c.tmin, 20, 90, 40), tmax: num(c.tmax, 30, 100, 80), pmin: num(c.pmin, 0, 100, 30), pmax: num(c.pmax, 0, 100, 100) };
      else if (c.type === "flat") kind = { type: "flat", pct: num(c.pct, 0, 100, 40) };
      else if (c.type === "trigger") kind = { type: "trigger", src: src(c.src), idle_t: num(c.idle_t, 20, 90, 40), load_t: num(c.load_t, 30, 100, 70), idle_pct: num(c.idle_pct, 0, 100, 30), load_pct: num(c.load_pct, 0, 100, 80) };
      else if (c.type === "auto") kind = { type: "auto", src: src(c.src), idle_t: num(c.idle_t, 20, 90, 40), load_t: num(c.load_t, 30, 100, 70), min: num(c.min, 0, 100, 20), max: num(c.max, 0, 100, 100), step: num(c.step, 1, 20, 5), deadband: num(c.deadband, 1, 20, 6) };
      if (!kind) continue;
      if (c.id) ids.set(c.id, base.id);
      curves.push({ ...base, ...kind });
    }
    if (!curves.length) { toast(App.t("fans.codeBad")); return 0; }
    setup.mixes.push(...mixes); setup.curves.push(...curves);
    sel.curve = curves[0].id; commit();
    App.toast(App.t("fans.codeAdded", { n: curves.length }), "ok");
    return curves.length;
  }

  /* ───── import from FanControl ───── */

  async function openImport() {
    let r;
    try { r = await api.invoke("fans_import", { path: importPaths[0] }); } catch (e) { return toast(e); }
    const close = () => ov.remove();
    const chips = [["controls", r.controls], ["curves", r.curves], ["mixes", r.mixes], ["hidden", r.hidden]].filter(([, n]) => n);
    const ov = h("div", { class: "fov", onClick: (e) => e.target === ov && close() }, h("div", { class: "card2 fpad fdlg", role: "dialog", "aria-label": App.t("fans.imp.title") },
      App.ui.cap(App.t("fans.imp.title")),
      h("div", { class: "rowflex" }, chips.map(([k, n]) => h("span", { class: "chip on", text: App.t("fans.imp." + k, { n }) }))),
      h("div", { class: "muted fhint", text: App.t("fans.imp.note") }),
      r.notes.length ? h("div", { class: "fnotes mono" }, r.notes.map((n) => h("div", { text: n }))) : null,
      h("div", { class: "rowflex" }, h("button", { class: "btn acc", text: App.t("fans.imp.do"), onClick: () => {
        const prev = clone(setup);
        adopt({ ...r.setup, preset: undefined, own: {} });
        sel.ctl = (visible()[0] || setup.controls[0] || {}).id || null; sel.curve = (control(sel.ctl) || {}).curve || (setup.curves[0] || {}).id || null;
        commit(); close(); draw();
        undoable(App.t("fans.imp.done"), prev);
      } }),
      // FanControl still running would keep Buffer paused: offer to close it right here
      (st.conflicts || []).some((c) => c.name === "FanControl")
        ? h("button", { class: "btn", text: App.t("fans.closeOther", { name: "FanControl" }), title: App.t("fans.closeOtherTip"),
          onClick: async (e) => { e.currentTarget.disabled = true; await closeConflict(); } })
        : null,
      h("button", { class: "btn ghost", text: App.t("common.cancel"), onClick: close }))));
    page.querySelector(".fans").append(ov);
  }

  /* ───── Simple view: how should the PC sound? ─────
     For someone who knows nothing about fans: three modes in plain words (the recorder makes the curves, ml-fans preset.rs),
     how warm things are now, and a guided microphone tuning (fans-tune.js). A setup made on the Advanced view is the fourth
     choice and is never lost: the recorder keeps it while a mode is on. */

  const MODES = ["quiet", "normal", "performance"];
  /** which of the page's three tiles a control belongs to: by its places, else by its kind and name */
  function groupOf(c) {
    if (c.id.startsWith("/gpu") || /^Gpu/.test((sensorOf(c.id) || {}).hw_type || "")) return "gpu";
    const places = App.FansStage ? App.FansStage.parse(setup.layout && setup.layout[c.id]) : [];
    if (places.some((p) => p === "cpu" || p === "cpu2" || p === "pump")) return "cpu";
    if (places.length) return "case";
    if (/cpu|pump|aio|pompa/i.test(c.name)) return "cpu";
    return "case";
  }
  /** the user set something up by hand (or imported it): worth a button of its own */
  const hasOwn = () => (setup.preset ? Object.values(setup.own || {}).some((d) => d.mode !== "auto") : visible().some((c) => c.mode !== "auto"));
  const modeNow = () => setup.preset || (hasOwn() ? "own" : null);

  /** switches the mode; the recorder makes the curves and sends the setup back */
  let modeBusy = false;
  async function setMode(name) {
    if (modeBusy || name === modeNow()) return;
    modeBusy = true;
    try { await flush(); adopt(await api.invoke("fans_preset", { name })); st.profile_changed = false; } catch (e) { toast(e); } finally { modeBusy = false; }
    if (S.view === "fans") { repaint(); poll(); }
  }
  let repaint = () => {};

  const FAN_SVG = '<svg viewBox="-12 -12 24 24" aria-hidden="true"><circle r="11" class="ring"/><g class="bl">' + [0, 1, 2, 3, 4, 5, 6].map((i) => `<path transform="rotate(${(i * 360) / 7})" d="M0 -2 L-2.4 -9 Q0.4 -10.4 3.2 -8.4 L1.1 -1.7 Z"/>`).join("") + '</g><circle r="2.2" class="hub"/></svg>';
  /** how loud a mode is, in the scan-line language: more and taller bars = more sound */
  function modeIcon(m) {
    const hs = { quiet: [3, 5, 3], normal: [4, 8, 12, 8, 4], performance: [6, 11, 16, 20, 16, 11, 6], own: [10, 5, 14, 8, 12] }[m];
    return h("span", { class: "fm-ic", "aria-hidden": "true" }, hs.map((x) => h("i", { style: { height: x + "px" } })));
  }

  /** a control's name the way a person would say it: "NCT6797D · Fan #2" → "Fan 2", "Control 1 - NVIDIA GeForce RTX 3090 Near"
      → "GPU · Near"; names the user gave stay */
  const niceName = (c) => {
    let m = /^(?:\S+ · )?Fan #(\d+)$/.exec(c.name);
    if (m) return App.t("fans.fanN", { n: m[1] });
    m = /^(?:Control|GPU Fan) (\d+)(?: - (?:NVIDIA|AMD|Intel)\b.*?\d{3,4}(?: ?(?:Ti|SUPER|XTX|XT|GRE))*(?:\s+(.*))?)?$/i.exec(c.name);
    return m ? "GPU · " + (m[2] || App.t("fans.fanN", { n: m[1] })) : c.name;
  };
  /** since when each fan has read 0 rpm: only a long run of zeros marks a header without a fan, and never one that has turned
      since the app started or that the user placed in the case (some boards read 0 at random while the fan spins) */
  const zeroSince = new Map(), turned = new Set();
  const empty = (c) => {
    if (rpmOf(c)) turned.add(c.id);
    if (!c.fan || c.id.startsWith("/gpu") || rpmOf(c) !== 0 || turned.has(c.id) || (setup.layout || {})[c.id]) { zeroSince.delete(c.id); return false; }
    if (!zeroSince.has(c.id)) zeroSince.set(c.id, Date.now());
    return Date.now() - zeroSince.get(c.id) > 15000;
  };
  /** the last five minutes of the two temperatures (kept while the app runs) */
  const hist5 = { cpu: [], gpu: [], at: 0 };

  const modeCard = (m, pick) => h("button", { class: "fmode", "data-mode": m, role: "radio", onClick: () => (pick ? pick() : setMode(m)) },
    modeIcon(m), h("b", { text: App.t("fans.m." + m) }), h("span", { text: App.t("fans.m." + m + "D") }));
  /** the user's own setup: not a fourth loudness but another kind of thing, so it stands apart and looks different */
  function ownCard() {
    return h("div", { class: "fown" }, h("span", { class: "cap", text: App.t("fans.orOwn") }),
      h("div", { class: "rowflex" },
        h("button", { class: "fmode fmode-own", "data-mode": "own", role: "radio", onClick: () => setMode("own") }, modeIcon("own"), h("b", { text: st.profile || App.t("fans.own") }), h("span", { text: App.t("fans.m.ownD") })),
        h("button", { class: "linkbtn", text: App.t("fans.editOwn") + " →", onClick: () => { pref().level = "adv"; App.persist(); draw(); } })));
  }

  /** one part of the PC: how warm, in a word and a number, and its fans */
  function heatTile(g, members) {
    const src = g === "case" ? null : primary(g);
    const word = h("span", { class: "ft-word" }), line = document.createElementNS("http://www.w3.org/2000/svg", "polyline"), svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 300 40"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("class", "ft-chart"); svg.setAttribute("aria-hidden", "true"); svg.append(line);
    const spin = h("span", { class: "fsg-fan" }); spin.innerHTML = FAN_SVG;
    const rows = members.map((c) => h("div", { class: "ft-row", "data-row": c.id }, h("span", { class: "nm", text: niceName(c), title: c.name }), scan("ctl", c.id, 12), h("span", { class: "mono" }, h("span", { "data-rpm": c.id, text: "–" }), " rpm")));
    const none = h("div", { class: "muted fhint", text: App.t("fans.t.noFans"), hidden: true });
    const tile = h("section", { class: "card2 ftile" },
      h("div", { class: "ft-top" }, spin, h("b", { text: App.t("fans.g." + g) }), h("span", { class: "sp" }), src ? h("span", { class: "ft-deg mono", title: sensorName(src) }, h("span", { "data-temp": src, text: "–" }), "°") : null),
      src ? h("div", { class: "ft-mid", title: App.t("fans.h.ago") }, word, svg) : h("div", { class: "ft-mid" }, h("span", { class: "muted ft-say", text: App.t("fans.t.caseD") })),
      h("div", { class: "ft-rows" }, rows, none));
    const upd = () => {
      if (src) {
        const v = temp(src), [warm, hot] = g === "cpu" ? [70, 88] : [70, 83];
        const k = v == null ? "" : v >= hot ? "hot" : v >= warm ? "warm" : "cool";
        tile.dataset.heat = k; word.textContent = k ? App.t("fans.h." + k) : "";
        word.title = k ? App.t("fans.h." + k + "D") : "";
        const a = hist5[g], n = Math.max(60, a.length);
        line.setAttribute("points", a.map((t, i) => `${(300 - (a.length - 1 - i) * (300 / (n - 1))).toFixed(1)},${(38 - ((clamp(t, 25, 95) - 25) / 70) * 36).toFixed(1)}`).join(" "));
      }
      let p = 0, n = 0;
      members.forEach((c, i) => { const e = empty(c); rows[i].hidden = e; if (!e) { p += pctOf(c); n++; } });
      none.hidden = n > 0;
      p = n ? p / n : 0;
      spin.style.animationDuration = p > 1 ? (4.5 - 3.9 * (p / 100)).toFixed(2) + "s" : "0s"; spin.classList.toggle("still", p <= 1);
    };
    upd.host = tile; liveFns.push(upd);
    return tile;
  }

  /** the measurement that fits the modes to this PC: with a microphone or without, and what the last one found */
  function tuneCard() {
    const tu = setup.tuned;
    const way = (mic) => {
      const pic = h("span", { class: "ftc-pic" }); pic.innerHTML = mic ? App.FansTune.micSvg : FAN_SVG;
      return h("div", { class: "ftc-way" }, pic, h("div", { class: "ftc-txt" }, h("b", { text: App.t(mic ? "fans.tu.withMic" : "fans.tu.without") }), h("span", { class: "muted", text: App.t(mic ? "fans.tu.withMicD" : "fans.tu.withoutD") })),
        h("div", { class: "ftc-go" }, (mic ? [[true, tu ? "fans.tu.again" : "fans.tu.open"]] : [["quick", "fans.tu.quick"], [false, "fans.tu.full"]]).map(([v, k]) =>
          h("button", { class: "btn" + (mic && !tu ? " acc" : ""), text: App.t(k), title: v === true ? null : App.t(k + "D"), onClick: () => App.FansTune.open(kit, { setMode, adopt, redraw: () => draw(), mic: v }) }))));
    };
    return h("section", { class: "card2 ftunec" },
      h("div", { class: "ftc-head" }, h("div", { class: "ftc-txt" }, h("b", { text: tu ? App.t("fans.tu.did", { date: App.date(tu.at) }) : App.t("fans.tu.card") }),
        h("span", { class: "muted", text: tu ? App.FansTune.sentence(tu) : App.t("fans.tu.cardD") })),
        tu ? h("button", { class: "btn ghost", text: App.t("fans.tu.forget"), title: App.t("fans.tu.forgetTip"), onClick: () => { const prev = clone(setup); delete setup.tuned; commit(); draw(); undoable(App.t("fans.tu.forgotten"), prev); } }) : null),
      h("div", { class: "ftc-ways" }, way(true), way(false)));
  }
  /** nothing is known about this PC's fans yet: the way to the few questions, above everything else */
  const setupCard = () => h("section", { class: "card2 fsu-card" }, h("div", { class: "ftc-txt" }, h("b", { text: App.t("fans.su.card") }), h("span", { class: "muted", text: App.t("fans.su.cardD") })), h("button", { class: "btn acc", text: App.t("fans.su.open"), onClick: openSetup }));

  function simple() {
    const groups = { cpu: [], gpu: [], case: [] };
    visible().forEach((c) => groups[groupOf(c)].push(c));
    const say = h("p", { class: "muted fs-say" });
    const own = ownCard();
    const cards = h("div", { class: "fstack", role: "radiogroup", "aria-label": App.t("fans.ask") }, h("div", { class: "fmodes" }, MODES.map((m) => modeCard(m))), own);
    /** which mode is on, shown in place (a click must not rebuild the page) */
    const paint = () => {
      const now = modeNow();
      own.hidden = !hasOwn();
      cards.querySelectorAll(".fmode").forEach((b) => { const on = b.dataset.mode === now; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
      say.textContent = now ? App.t("fans.askD") : App.t("fans.askBios");
    };
    repaint = paint;
    paint();
    const keys = h("div", { class: "card2 sopts fs-opts" });
    App.RecUI.ensureLoaded().then(() => keys.append(App.RecUI.shortcutRow("fans.keyAsk", "key.fansTip", App.RecUI.cfg().fans_hotkey, true))).catch(() => {});
    const tiles = Object.entries(groups).filter(([g, m]) => m.length || (g !== "case" && primary(g))).map(([g, m]) => heatTile(g, m));
    bodyEl.append(h("div", { class: "fsimple2" }, App.FansSetup.needed(kit) ? setupCard() : null,
      h("div", { class: "fs-ask" }, h("h2", { text: App.t("fans.ask") }), say), cards, keys,
      h("div", { class: "ftiles" }, tiles), tuneCard()));
  }

  /** what fans-adv.js needs */
  const kit = {
    h, slider, scan, graph, numRow, row: (l, v, t) => h("div", { class: "srow", title: t || "" }, h("span", { class: "lb", text: l }), h("div", { class: "fval" }, v)),
    get st() { return st; }, get setup() { return setup; }, power, sel, pref, commit, control, curveOf, sensorName, tempSensors, temp, pctOf, rpmOf, driven, value,
    primary, uid, toast, tick, niceName, curveName, groupOf, setMode, modeNow, page: () => page, undoable, clone, redraw: () => draw(), pointsOf, interp, hwTag, curveSrc,
  };

  App.Fans = {
    kit,
    render,
    leave() { stop(); flush().catch(toast); },
  };
})();
