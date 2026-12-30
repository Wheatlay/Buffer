"use strict";
/* Fans, Advanced level: one setup, three views, each with one job.
   Panel: the fans (what drives each, how fast it turns) and where they are in the case.  Curves: one curve, its shape and
   settings.  Wiring: what follows what (sensors → curves → fans), Mix sensors.  What belongs to another view is a link to it.
   fans.js owns the data and the live loop; this file only draws (`kit` = its helpers). Design: DESIGN.md. */

(function () {
  const { h } = App;
  const TYPES = ["graph", "linear", "flat", "mix", "sync", "trigger", "auto"];
  const MIXFN = ["max", "min", "avg", "sum", "sub"];
  const SRC_TYPES = ["graph", "linear", "trigger", "auto"];
  let K = null, box = null, stageCtl = null, wireSel = null, modeBar = null;
  let wireKeep = new Set();   // curves shown in Wiring since it was opened: one whose last fan left can be connected again
  const hist = { cpu: [], gpu: [], fan: [] };
  const t = (k, v) => App.t(k, v);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* ───── curve type conversion: keep the shape where there is one ───── */

  /** What a curve looked like as each of its types (curve id -> type -> its fields). Going to another type and back gives the
      first one back untouched; a type seen for the first time starts from the shape that is there. Kept with the page's state. */
  const kinds = () => (K.pref().kinds ||= {});
  const COMMON = ["id", "name", "hyst", "resp", "skip_edges", "type"];
  function convert(c, type) {
    if (c.type === type) return;
    const mine = (kinds()[c.id] ||= {});
    mine[c.type] = Object.fromEntries(Object.entries(K.clone(c)).filter(([k]) => !COMMON.includes(k)));
    for (const id of Object.keys(kinds())) if (!K.curveOf(id)) delete kinds()[id];
    const old = K.pointsOf(c), src = c.src || K.primary("cpu") || K.primary("gpu"), keep = { id: c.id, name: c.name, hyst: c.hyst || 0, resp: c.resp || 0, skip_edges: c.skip_edges !== false };
    const others = K.setup.curves.filter((x) => x.id !== c.id), ctl = K.setup.controls.find((x) => x.curve !== c.id && !x.hidden);
    const known = mine[type] && K.clone(mine[type]);
    // the temperature it follows now counts, not the one of back then
    if (known && known.src && c.src) known.src = c.src;
    if (known && known.curves) known.curves = known.curves.filter((id) => others.some((x) => x.id === id && mixable(x)));
    const ends = old.length ? [Math.round(old[0][1]), Math.round(old[old.length - 1][1])] : [30, 80];
    const f = known || {
      graph: () => ({ src, points: old.length >= 2 ? old.map((p) => p.slice()) : [[40, 30], [55, 45], [70, 70], [85, 100]] }),
      linear: () => ({ src, tmin: old.length ? old[0][0] : 40, tmax: old.length ? old[old.length - 1][0] : 80, pmin: old.length ? old[0][1] : 30, pmax: old.length ? old[old.length - 1][1] : 100 }),
      flat: () => ({ pct: Math.round(K.interp(old, 50) / 5) * 5 || 40 }),
      mix: () => ({ func: "max", curves: others.filter(mixable).slice(0, 2).map((x) => x.id) }),
      sync: () => ({ control: ctl ? ctl.id : "", offset: 0, proportional: false }),
      trigger: () => ({ src, idle_t: 40, load_t: 70, idle_pct: ends[0], load_pct: ends[1] }),
      auto: () => ({ src, idle_t: 40, load_t: 70, min: 20, max: 100, step: 5, deadband: 6 }),
    }[type]();
    App.persist();
    for (const k of Object.keys(c)) delete c[k];
    Object.assign(c, keep, { type }, f);
    K.commit();
  }

  const typeSeg = (c, on) => h("div", { class: "seg", title: t("fans.typeTip") }, TYPES.map((x) => h("button", { class: c.type === x ? "on" : "", text: t("fans.type." + x), onClick: () => { convert(c, x); on(); } })));

  /** a Mix works on curves that have their own value: not on another Mix or a Sync */
  const mixable = (x) => x.type !== "mix" && x.type !== "sync";

  /* ───── what drives a control: the board, a fixed speed or a curve (shared by the views) ───── */

  function driveSelect(c, on) {
    return h("select", { class: "field", "aria-label": t("fans.curve"), title: c.mode === "auto" ? t("fans.autoD") : "", onClick: (e) => e.stopPropagation(), onChange: (e) => {
      const v = e.target.value;
      // Manual starts at the speed the fan has now, so picking it changes nothing by itself
      if (v === "manual") { if (c.mode !== "manual") c.manual = K.pctOf(c); c.mode = "manual"; } else if (v === "auto") c.mode = "auto"; else { c.curve = v; c.mode = "curve"; }
      K.commit(); on && on();
    } }, h("option", { value: "auto", text: t("fans.mode.auto"), selected: c.mode === "auto" }), h("option", { value: "manual", text: t("fans.mode.manual"), selected: c.mode === "manual" }),
      K.setup.curves.map((x) => h("option", { value: x.id, text: K.curveName(x), selected: c.mode === "curve" && c.curve === x.id })));
  }
  const manualRow = (c) => K.numRow(t("fans.speed"), "", Math.round(c.manual), 0, 100, 5, "%", (v) => { c.manual = v; K.commit(); });

  /** a curve goes away: its fans return to the board, Mix curves stop counting on it; one click brings it all back */
  function deleteCurve(c) {
    const S = K.setup, prev = K.clone(S);
    S.curves.splice(S.curves.indexOf(c), 1);
    S.controls.forEach((x) => { if (x.curve === c.id) { x.curve = null; if (x.mode === "curve") x.mode = "auto"; } });
    S.curves.forEach((x) => { if (x.type === "mix") x.curves = x.curves.filter((i) => i !== c.id); });
    K.sel.curve = (S.curves[0] || {}).id; K.commit(); K.redraw();
    K.undoable(t("fans.curveDeleted", { name: c.name }), prev);
  }

  /* ───── inspectors (shared by the three views) ───── */

  const sensorSelect = (c, on) => h("select", { class: "field", "aria-label": t("fans.source"), onChange: (e) => { c.src = e.target.value; K.commit(); on && on(); } },
    [...K.tempSensors().map((s) => [s.id, K.sensorName(s.id)]), ...K.setup.mixes.map((m) => ["mix:" + m.id, K.sensorName("mix:" + m.id)])].map(([v, n]) => h("option", { value: v, text: n, selected: c.src === v })));

  function curveFields(c, redraw) {
    const rows = [];
    const num = (label, tip, key, min, max, step, unit) => K.numRow(label, tip, Math.round(c[key]), min, max, step, unit, (v) => { c[key] = v; K.commit(); redraw && redraw(); });
    if (SRC_TYPES.includes(c.type)) rows.push(K.row(t("fans.source"), sensorSelect(c, redraw)));
    if (c.type === "linear") rows.push(num(t("fans.tmin"), "", "tmin", 20, 90, 1, "°"), num(t("fans.tmax"), "", "tmax", 20, 100, 1, "°"), num(t("fans.pmin"), "", "pmin", 0, 100, 5, "%"), num(t("fans.pmax"), "", "pmax", 0, 100, 5, "%"));
    if (c.type === "flat") rows.push(num(t("fans.speed"), "", "pct", 0, 100, 5, "%"));
    if (c.type === "trigger") rows.push(num(t("fans.idleT"), t("fans.idleTip"), "idle_t", 20, 90, 1, "°"), num(t("fans.loadT"), t("fans.loadTip"), "load_t", 30, 100, 1, "°"), num(t("fans.idleP"), "", "idle_pct", 0, 100, 5, "%"), num(t("fans.loadP"), "", "load_pct", 0, 100, 5, "%"));
    if (c.type === "auto") rows.push(num(t("fans.idleT"), t("fans.idleTip"), "idle_t", 20, 90, 1, "°"), num(t("fans.loadT"), t("fans.autoLoadTip"), "load_t", 30, 100, 1, "°"), num(t("fans.minimum"), "", "min", 0, 100, 5, "%"), num(t("fans.pmax"), "", "max", 0, 100, 5, "%"), num(t("fans.step"), t("fans.stepTip"), "step", 1, 20, 1, "%"), num(t("fans.deadband"), t("fans.deadbandTip"), "deadband", 1, 20, 1, "°"));
    if (c.type === "mix") {
      rows.push(K.row(t("fans.function"), App.ui.segc(MIXFN.map((f) => [f, t("fans.fn." + f)]), c.func, (v) => { c.func = v; K.commit(); redraw && redraw(); })));
      rows.push(K.row(t("fans.mixOf"), h("div", { class: "rowflex" }, K.setup.curves.filter((x) => x.id !== c.id && mixable(x)).map((x) => h("span", { class: "chip" + (c.curves.includes(x.id) ? " on" : ""), text: K.curveName(x),
        onClick: (e) => { const i = c.curves.indexOf(x.id); if (i < 0) c.curves.push(x.id); else c.curves.splice(i, 1); e.target.classList.toggle("on", i < 0); K.commit(); } })))));
    }
    if (c.type === "sync") {
      rows.push(K.row(t("fans.follow"), h("select", { class: "field", onChange: (e) => { c.control = e.target.value; K.commit(); } }, K.setup.controls.filter((x) => x.id === c.control || (!x.hidden && x.curve !== c.id)).map((x) => h("option", { value: x.id, text: K.niceName(x), selected: x.id === c.control })))));
      rows.push(K.numRow(t("fans.offset"), t("fans.syncOffsetTip"), Math.round(c.offset), -50, 50, 1, "%", (v) => { c.offset = v; K.commit(); }));
      rows.push(h("div", { class: "trow", onClick: (e) => { c.proportional = !c.proportional; e.currentTarget.querySelector(".toggle").classList.toggle("on", c.proportional); K.commit(); } },
        h("div", null, h("div", { class: "tt", text: t("fans.proportional") })), h("span", { class: "toggle lg" + (c.proportional ? " on" : "") })));
    }
    if (c.type === "graph" || c.type === "linear") {
      rows.push(K.numRow(t("fans.hyst"), t("fans.hystTip"), c.hyst || 0, 0, 10, 1, "°", (v) => { c.hyst = v; K.commit(); }));
      rows.push(K.numRow(t("fans.resp"), t("fans.respTip"), c.resp || 0, 0, 20, 1, " s", (v) => { c.resp = v; K.commit(); }));
      rows.push(h("div", { class: "trow", title: t("fans.edgesTip"), onClick: (e) => { c.skip_edges = !c.skip_edges; e.currentTarget.querySelector(".toggle").classList.toggle("on", c.skip_edges); K.commit(); } },
        h("div", null, h("div", { class: "tt", text: t("fans.edges") })), h("span", { class: "toggle lg" + (c.skip_edges ? " on" : "") })));
    }
    if (c.type === "auto") rows.push(K.numRow(t("fans.resp"), t("fans.respTip"), c.resp || 1, 1, 20, 1, " s", (v) => { c.resp = v; K.commit(); }));
    return rows;
  }

  function controlFields(c, redraw) {
    const tu = (c.tuning ||= { step_up: 100, step_down: 100, start: 0, stop: 0, minimum: 0, offset: 0, avoid: [] });
    const n = (label, tip, key, min, max, step, unit) => K.numRow(label, tip, Math.round(tu[key]), min, max, step, unit, (v) => { tu[key] = v; K.commit(); });
    const zones = h("div", { class: "fzones" });
    const drawZones = () => zones.replaceChildren(...tu.avoid.map((z, i) => h("div", { class: "rowflex" },
      ...[0, 1].map((k) => h("input", { class: "field fznum mono", type: "number", min: 0, max: 100, value: z[k], "aria-label": t("fans.avoid"), onChange: (e) => { z[k] = clamp(+e.target.value || 0, 0, 100); K.commit(); } })),
      h("span", { class: "muted", text: "%" }), h("button", { class: "fico", text: "✕", title: t("fans.remove"), onClick: () => { tu.avoid.splice(i, 1); K.commit(); drawZones(); } }))),
      h("button", { class: "chip", text: "+ " + t("fans.addZone"), onClick: () => { tu.avoid.push([40, 50]); K.commit(); drawZones(); } }));
    drawZones();
    return [
      n(t("fans.minimum"), t("fans.minimumTip"), "minimum", 0, 100, 5, "%"), n(t("fans.offset"), t("fans.offsetTip"), "offset", -20, 20, 1, "%"),
      h("details", { class: "fadvd", open: true }, h("summary", null, App.ui.cap(t("rgb.advanced"))),
        n(t("fans.stepUp"), t("fans.stepUpTip"), "step_up", 1, 100, 1, "%"), n(t("fans.stepDown"), t("fans.stepDownTip"), "step_down", 1, 100, 1, "%"),
        n(t("fans.start"), t("fans.startTip"), "start", 0, 100, 5, "%"), n(t("fans.stop"), t("fans.stopTip"), "stop", 0, 100, 5, "%"),
        K.row(t("fans.avoid"), zones, t("fans.avoidTip"))),
    ];
  }

  const usedBy = (cid) => K.setup.controls.filter((c) => c.mode === "curve" && c.curve === cid);

  function newCurve() {
    const c = { id: K.uid("c"), name: t("fans.newCurveName", { n: K.setup.curves.length + 1 }), type: "graph", src: K.primary("cpu") || K.primary("gpu"), points: [[40, 30], [55, 45], [70, 70], [85, 100]], hyst: 2, resp: 2, skip_edges: true };
    K.setup.curves.push(c); K.sel.curve = c.id; K.commit(); return c;
  }

  /** curves that drive a fan now (directly or through a Mix) */
  const inUse = (c) => usedBy(c.id).length > 0 || K.setup.curves.some((m) => m.type === "mix" && m.curves.includes(c.id) && usedBy(m.id).length);
  const inUseFirst = () => [...K.setup.curves.filter(inUse), ...K.setup.curves.filter((c) => !inUse(c))];
  /** a link to the view where something is edited */
  function goTo(view, set) { if (set) set(); K.pref().adv = view; App.persist(); K.redraw(); }

  /* ───── view: curves (one curve at a time) ───── */

  function viewCurves(el) {
    const S = K.setup;
    const list = h("div", { class: "flist" });
    const mid = h("div", { class: "fstack" }), insp = h("div", { class: "fpane fright" });
    const crow = (c) => {
      const n = usedBy(c.id).length;
      return h("button", { class: "fcurve" + (c.id === K.sel.curve ? " sel" : "") + (n ? "" : " idle"), "data-c": c.id, onClick: () => pickCurve(c.id) },
        h("span", { class: "fcv-top" }, h("b", { text: K.curveName(c) }), h("span", { class: "sp" }), h("span", { class: "mono muted", text: n ? t("fans.drives", { n }) : t("fans.unused") })),
        c.src ? h("span", { class: "mono fcv-src" }, K.sensorName(c.src) + " ", h("span", { "data-temp": c.src, text: "–" }), "°") : h("span", { class: "mono fcv-src", text: t("fans.type." + c.type) }),
        miniCurve(c));
    };
    const drawList = () => list.replaceChildren(App.ui.cap(t("fans.curves")), ...inUseFirst().map(crow),
      h("button", { class: "fcurve add", onClick: () => { newCurve(); drawList(); center(); K.tick(); } }, h("span", { text: "+ " + t("fans.newCurve") })));
    const pickCurve = (cid) => {
      K.sel.curve = cid;
      list.querySelectorAll("[data-c]").forEach((r) => r.classList.toggle("sel", r.dataset.c === cid));
      center(); K.tick();
    };
    /** the small picture and the counts in the list follow the editor, in place */
    const refreshRow = (c) => { const old = list.querySelector(`[data-c="${CSS.escape(c.id)}"]`); if (old) old.replaceWith(crow(c)); };
    const center = () => {
      const c = K.curveOf(K.sel.curve);
      if (!c) { mid.replaceChildren(h("div", { class: "muted", text: t("fans.noCurves") })); insp.replaceChildren(); return; }
      const again = () => { refreshRow(c); center(); };
      const name = h("input", { class: "field fname", value: K.curveName(c), maxlength: 40, "aria-label": t("fans.rename"), onChange: (e) => { c.name = e.target.value.trim() || c.name; K.commit(); refreshRow(c); K.tick(); } });
      const gh = h("div", { id: "fgraph" });
      const assign = h("select", { class: "field fassign", "aria-label": t("fans.assign"), onChange: (e) => { const x = K.control(e.target.value); if (x) { x.curve = c.id; x.mode = "curve"; K.sel.ctl = x.id; K.commit(); } drawList(); center(); K.tick(); } },
        h("option", { value: "", text: "+ " + t("fans.assign") }), S.controls.filter((x) => !x.hidden && !(x.mode === "curve" && x.curve === c.id)).map((x) => h("option", { value: x.id, text: K.niceName(x) })));
      const plain = c.type === "mix" || c.type === "sync", mine = usedBy(c.id);
      const body = plain ? h("div", { class: "card2 fpad" }, ...curveFields(c, again)) : h("div", { class: "card2 fgraphbox" }, gh);
      // the fine tuning of one of this curve's fans, picked by its chip
      if (!mine.some((x) => x.id === K.sel.ctl) && mine.length) K.sel.ctl = mine[0].id;
      const sc = mine.find((x) => x.id === K.sel.ctl);
      mid.replaceChildren(h("div", { class: "rowflex" }, name, h("span", { class: "sp" }), typeSeg(c, again), h("button", { class: "fico", text: "✕", title: t("fans.deleteCurve"), onClick: () => deleteCurve(c) })), body,
        ...(c.type === "graph" ? [h("div", { class: "muted fhint", text: t("fans.hint") })] : []),
        h("div", { class: "rowflex" }, h("span", { class: "cap", text: t("fans.usedBy") }), ...mine.map((x) => h("button", { class: "chip" + (x === sc ? " on" : ""), text: K.niceName(x), title: t("fans.tuneFan"), onClick: () => { K.sel.ctl = x.id; center(); K.tick(); } })), assign));
      if (!plain) K.graph(gh, c.id, { w: 620, h: 330, edit: true, onEdit: () => refreshRow(c) });
      insp.replaceChildren(...(plain ? [] : [App.ui.cap(t("fans.curveSet")), ...curveFields(c, again)]),
        ...(sc ? [h("div", { class: "finsp2" }, App.ui.cap(t("fans.onlyFan", { name: K.niceName(sc) })), ...controlFields(sc))] : []));
    };
    el.append(h("div", { class: "fa-lsi" }, h("div", { class: "fpane fleft" }, list), h("div", { class: "fpane" }, mid), insp));
    drawList(); center();
  }

  /* ───── view: wiring ───── */

  function viewWiring(el) {
    const S = K.setup, HH = 46, GAP = 10;
    // only what is connected: curves nobody follows are listed on the Curves view
    const curves = S.curves.some(inUse) ? S.curves.filter((c) => inUse(c) || wireKeep.has(c.id) || wireSel === "c:" + c.id) : S.curves.slice(), idle = S.curves.length - curves.length;
    curves.forEach((c) => wireKeep.add(c.id));
    const used = new Set(curves.map((c) => c.src).filter(Boolean));
    const sens = [...K.tempSensors().filter((s) => used.has(s.id) || s.id === K.primary("cpu") || s.id === K.primary("gpu")).map((s) => s.id), ...S.mixes.map((m) => "mix:" + m.id)];
    // each column in the order of what it hangs on, so that the lines hardly cross
    const by = (list, at) => list.map((x, i) => [x, at(x), i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]);
    const nth = (list, x) => { const i = list.indexOf(x); return i < 0 ? 99 : i; };
    curves.splice(0, curves.length, ...by(curves, (c) => nth(sens, c.src)));
    const ctls = by(S.controls.filter((c) => !c.hidden), (c) => (c.mode === "curve" ? nth(curves, K.curveOf(c.curve)) : 100));
    const rows = Math.max(sens.length, curves.length, ctls.length), tall = rows * (HH + GAP) - GAP, Y = (i) => 22 + i * (HH + GAP) + HH / 2;
    const si = Object.fromEntries(sens.map((s, i) => [s, i])), ci = Object.fromEntries(curves.map((c, i) => [c.id, i]));
    const e1 = curves.filter((c) => c.src && si[c.src] != null).map((c) => [si[c.src], ci[c.id], "s:" + c.src, "c:" + c.id]);
    const e2 = ctls.filter((c) => c.mode === "curve" && c.curve && ci[c.curve] != null).map((c, i) => [ci[c.curve], ctls.indexOf(c), "c:" + c.curve, "f:" + c.id]);
    const svg = (es) => {
      const ns = "http://www.w3.org/2000/svg", s = document.createElementNS(ns, "svg");
      s.setAttribute("class", "wsvg"); s.setAttribute("viewBox", `0 0 70 ${tall + 22}`); s.setAttribute("preserveAspectRatio", "none"); s.setAttribute("height", tall + 22);
      es.forEach(([a, b, na, nb]) => { const p = document.createElementNS(ns, "path"); p.setAttribute("d", `M0 ${Y(a)} C35 ${Y(a)} 35 ${Y(b)} 70 ${Y(b)}`); p.dataset.a = na; p.dataset.b = nb; s.append(p); });
      return s;
    };
    const node = (key, nameText, right, scanEl) => h("button", { class: "fnode", "data-n": key, title: t("fans.wireTip"), onClick: () => pick(key), onPointerdown: (e) => dragLink(e, key) }, h("span", { class: "nm", text: nameText }), scanEl, right);
    const again = () => { root.remove(); viewWiring(el); K.tick(); };
    /** connects two boxes: a temperature with a curve, or a curve with a fan */
    const pairOf = (a, b) => {
      const [x, y] = "scf".indexOf(a[0]) < "scf".indexOf(b[0]) ? [a, b] : [b, a], c = K.curveOf((x[0] === "c" ? x : y).slice(2));
      if (x[0] === "s" && y[0] === "c") return SRC_TYPES.includes(c.type) ? [x, y] : null;
      return x[0] === "c" && y[0] === "f" ? [x, y] : null;
    };
    function link(a, b) {
      const p = pairOf(a, b); if (!p) return;
      const prev = K.clone(S), preset = S.preset, [x, y] = p.map((k) => k.slice(2));
      if (p[0][0] === "s") { const c = K.curveOf(y); if (c.src === x) return pick(a); c.src = x; } else { const c = K.control(y); if (c.mode === "curve" && c.curve === x) return pick(a); c.mode = "curve"; c.curve = x; }
      const names = p[0][0] === "s" ? [K.curveName(K.curveOf(y)), K.sensorName(x)] : [K.niceName(K.control(y)), K.curveName(K.curveOf(x))];
      K.commit(); wireSel = a;
      if (!preset) K.undoable(t("fans.linked", { a: names[0], b: names[1] }), prev);
      again();
    }
    /** a line pulled from one box to another (pointer events: the window's file drop handling swallows HTML drag and drop) */
    function dragLink(e, key) {
      if (e.button !== 0) return;
      const from = e.currentTarget, x0 = e.clientX, y0 = e.clientY; let line = null, over = null;
      const move = (ev) => {
        if (!line) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
          const NS = "http://www.w3.org/2000/svg", sv = document.createElementNS(NS, "svg"); sv.setAttribute("class", "wdrag"); line = document.createElementNS(NS, "path"); sv.append(line); wire.append(sv);
          wire.classList.add("linking"); from.classList.add("from");
          wire.querySelectorAll(".fnode").forEach((n) => n.classList.toggle("can", n !== from && !!pairOf(key, n.dataset.n)));
        }
        const w = wire.getBoundingClientRect(), r = from.getBoundingClientRect(), right = ev.clientX > (r.left + r.right) / 2;
        const ax = (right ? r.right : r.left) - w.left, ay = (r.top + r.bottom) / 2 - w.top, bx = ev.clientX - w.left, bv = ev.clientY - w.top, m = (ax + bx) / 2;
        line.setAttribute("d", `M${ax} ${ay} C${m} ${ay} ${m} ${bv} ${bx} ${bv}`);
        const n = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".fnode.can") || null;
        if (n !== over) { if (over) over.classList.remove("drop"); over = n; if (over) over.classList.add("drop"); }
      };
      const up = (ev) => {
        window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
        if (!line) return;
        line.parentNode.remove(); wire.classList.remove("linking"); from.classList.remove("from"); wire.querySelectorAll(".can, .drop").forEach((n) => n.classList.remove("can", "drop"));
        if (over && ev.type === "pointerup") link(key, over.dataset.n);
      };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    }
    const wire = h("div", { class: "fwire" },
      h("div", { class: "fcol" }, App.ui.cap(t("fans.sensors")), ...sens.map((id) => node("s:" + id, K.sensorName(id), h("span", { class: "r" }, h("b", { "data-temp": id, text: "–" }), "°"), null)),
        h("button", { class: "fcurve add slim", title: t("fans.newMixTip"), onClick: () => { const m = { id: K.uid("m"), name: "Mix " + (S.mixes.length + 1), func: "max", inputs: [K.primary("cpu"), K.primary("gpu")].filter(Boolean) }; S.mixes.push(m); K.commit(); wireSel = "s:mix:" + m.id; K.redraw(); } }, "+ " + t("fans.newMix"))),
      svg(e1),
      h("div", { class: "fcol" }, App.ui.cap(t("fans.curves")), ...curves.map((c) => node("c:" + c.id, K.curveName(c), SRC_TYPES.includes(c.type) || c.type === "flat" ? h("span", { class: "r" }, h("span", { "data-cv": c.id, text: "–" }), "%") : h("span", { class: "r", text: t("fans.type." + c.type) }), K.pointsOf(c).length ? miniCurve(c) : null)),
        idle ? h("button", { class: "muted fwmore", text: t("fans.unusedN", { n: idle }) + " →", onClick: () => goTo("curves") }) : null),
      svg(e2),
      h("div", { class: "fcol" }, App.ui.cap(t("fans.fans")), ...ctls.map((c) => node("f:" + c.id, K.niceName(c), h("span", { class: "r" }, h("span", { "data-pct": c.id, text: "0" }), "%"), c.mode === "curve" ? K.scan("ctl", c.id, 8) : h("span", { class: "muted fn-free", text: t("fans.mode." + c.mode) })))));
    const drawer = h("div", { class: "fdrawer" });
    const chain = (key) => {
      const set = new Set([key]), [k, id] = [key[0], key.slice(2)];
      const addC = (cid) => { set.add("c:" + cid); const c = K.curveOf(cid); if (c && c.src) set.add("s:" + c.src); usedBy(cid).forEach((x) => set.add("f:" + x.id)); };
      if (k === "s") S.curves.filter((c) => c.src === id).forEach((c) => addC(c.id)); else if (k === "c") addC(id);
      else { const c = K.control(id); if (c && c.mode === "curve" && c.curve) { addC(c.curve); [...set].forEach((n) => n[0] === "f" && n !== key && set.delete(n)); } }
      return set;
    };
    const pick = (key) => {
      wireSel = key;
      const set = chain(key);
      wire.classList.add("focus");
      wire.querySelectorAll(".fnode").forEach((n) => n.classList.toggle("hl", set.has(n.dataset.n)));
      wire.querySelectorAll(".wsvg path").forEach((p) => p.classList.toggle("hl", set.has(p.dataset.a) && set.has(p.dataset.b)));
      const k = key[0], id = key.slice(2);
      if (k === "f") { K.sel.ctl = id; const c = K.control(id); if (c && c.curve) K.sel.curve = c.curve; }
      if (k === "c") K.sel.curve = id;
      drawerFill(k, id);
      K.tick();
    };
    /** only what connects: which curve a fan follows, which temperature a curve follows, what a Mix is made of */
    const drawerFill = (k, id) => {
      const say = (cap, name, ...rest) => drawer.replaceChildren(h("div", { class: "fwd" }, h("div", { class: "fwd-nm" }, App.ui.cap(cap), h("div", { class: "ftitle sm", text: name })), ...rest));
      if (k === "c") {
        const c = K.curveOf(id);
        say(t("fans.curve"), K.curveName(c), h("div", { class: "fwd-f" }, SRC_TYPES.includes(c.type) ? K.row(t("fans.follow"), sensorSelect(c, again)) : h("div", null, ...curveFields(c, null))),
          h("button", { class: "btn", text: t("fans.editCurve") + " →", onClick: () => goTo("curves", () => { K.sel.curve = id; }) }));
      } else if (k === "f") {
        const c = K.control(id);
        say(t("fans.fan"), K.niceName(c), h("div", { class: "fwd-f" }, K.row(t("fans.follow"), driveSelect(c, again)), c.mode === "manual" ? manualRow(c) : null),
          h("button", { class: "btn", text: t("fans.panel") + " →", onClick: () => goTo("panel") }));
      } else {
        const m = S.mixes.find((x) => "mix:" + x.id === id), s = K.tempSensors().find((x) => x.id === id);
        if (!m) return say(t("fans.sensor"), K.sensorName(id), h("div", { class: "muted", text: s ? s.hw : "" }));
        const used = S.curves.some((c) => c.src === id);
        say(t("fans.sensor"), K.sensorName(id), h("div", { class: "fwd-f" }, K.row(t("fans.function"), App.ui.segc(MIXFN.map((f) => [f, t("fans.fn." + f)]), m.func, (v) => { m.func = v; K.commit(); })),
          K.row(t("fans.mixOf"), h("div", { class: "rowflex" }, K.tempSensors().map((x) => h("button", { class: "chip" + (m.inputs.includes(x.id) ? " on" : ""), text: K.sensorName(x.id),
            onClick: (e) => { const i = m.inputs.indexOf(x.id); if (i < 0) m.inputs.push(x.id); else m.inputs.splice(i, 1); e.currentTarget.classList.toggle("on", i < 0); K.commit(); } }))))),
          h("button", { class: "btn ghost", text: t("fans.remove"), disabled: used, title: used ? t("fans.mixUsed") : "", onClick: () => { const prev = K.clone(S); S.mixes.splice(S.mixes.indexOf(m), 1); wireSel = null; K.commit(); K.redraw(); K.undoable(t("fans.mixGone", { name: m.name }), prev); } }));
      }
    };
    const root = h("div", { class: "fwiring" }, h("div", { class: "fpane" }, wire, h("div", { class: "muted fhint", text: t("fans.wireHint") })), drawer);
    el.append(root);
    const known = wireSel && wire.querySelector(`[data-n="${CSS.escape(wireSel)}"]`);
    pick(known ? wireSel : K.sel.ctl && K.control(K.sel.ctl) && !K.control(K.sel.ctl).hidden ? "f:" + K.sel.ctl : S.curves.length ? "c:" + S.curves[0].id : sens.length ? "s:" + sens[0] : null);
  }

  /* ───── view: the panel (the fans as cards, the case beside them) ───── */

  /** a control's fans in words: "3 × Front" */
  function placesText(ids, slots) {
    if (!ids || !ids.length) return t("fans.unplaced");
    // "3 × Front, Rear": places that differ only by their number count together
    const n = new Map();
    for (const id of ids) { const s = slots.find((x) => x.id === id), nm = s ? App.FansStage.slotLabel(s) : id, k = ids.length > 1 ? nm.replace(/\s*\d+$/, "") : nm; n.set(k, (n.get(k) || 0) + 1); }
    return [...n].map(([k, c]) => (c > 1 ? `${c} × ${k}` : k)).join(", ");
  }
  /** a curve's shape as a small line (graph and linear curves; the others show their type) */
  function miniCurve(c) {
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 120 40"); svg.setAttribute("preserveAspectRatio", "none"); svg.setAttribute("aria-hidden", "true"); svg.classList.add("fminicurve");
    const pts = (c.type === "graph" || c.type === "linear") ? K.pointsOf(c) : c.type === "flat" ? [[30, c.pct], [90, c.pct]] : null;
    if (pts && pts.length) {
      const full = [[30, pts[0][1]], ...pts, [90, pts[pts.length - 1][1]]];
      const pl = document.createElementNS(NS, "polyline");
      pl.setAttribute("points", full.map(([tt, p]) => `${(clamp(tt, 30, 90) - 30) * 2},${(38 - p * 0.36).toFixed(1)}`).join(" "));
      svg.appendChild(pl);
    }
    return svg;
  }

  function viewPanel(el) {
    const S = K.setup;
    let tabId = "place", opened = false;      // the picked fan's own settings: shown on a click, not all the time
    const cards = h("div", { class: "fp-cards" }), tab = h("div", { class: "fp-tab" });
    const stageHost = h("div", { class: "fcase2" }), title = h("div", { class: "fp-title" });
    const tabs = App.ui.segc([["place", t("fans.tabPlace")], ["hist", t("fans.history")]], tabId, (v) => show(K.sel.ctl, v));
    const stage = App.FansStage.mount(stageHost, K, {
      onPick: (id) => { opened = true; show(id); },
      // a click on a place: on the Placement tab it adds that place to the picked control or takes it away; elsewhere it picks
      onSlot: (slot, owner) => { if (opened && tabId === "place" && K.sel.ctl) toggleSlot(K.sel.ctl, slot); else if (owner) { opened = true; show(owner); } },
      onReady: () => { refreshCards(); if (K.control(K.sel.ctl)) show(K.sel.ctl, tabId); },
    });
    stageCtl = stage;

    const heat = [["CPU", K.primary("cpu")], ["GPU", K.primary("gpu")]].filter((x) => x[1]).map(([name, id]) => h("span", { class: "fheat", "data-heat": id, title: K.sensorName(id) },
      h("i", { class: "hd" }), h("span", { class: "cap", text: name }), h("b", { class: "mono" }, h("span", { "data-temp": id, text: "–" }), "°")));

    /* control cards: click picks (in place, no rebuild), the select picks the curve, drag reorders */
    const cardOf = (c) => {
      const sel = driveSelect(c, () => { if (c.mode === "manual") opened = true; show(c.id); });
      const tap = () => { opened = c.id === K.sel.ctl ? !opened : true; show(c.id); };
      const card = h("div", { class: "fcard" + (c.id === K.sel.ctl ? " sel" : ""), "data-card": c.id, tabindex: 0, role: "button", "aria-label": c.name, title: t("fans.dragTip"),
        onClick: tap, onKeydown: (e) => { if (e.target === card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); tap(); } } },
        h("div", { class: "fc-nm" }, h("b", { text: K.niceName(c), title: c.name }), h("span", { class: "muted fc-where" })), sel,
        K.scan("ctl", c.id, 10), h("span", { class: "mono fc-pct" }, h("span", { "data-pct": c.id, text: "0" }), "%"), h("span", { class: "mono muted fc-rpm" }, h("span", { "data-rpm": c.id, text: "–" }), " rpm"));
      // reordering by dragging (pointer events: the window's file drop handling swallows HTML drag and drop)
      card.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || e.target.closest("select")) return;
        const x0 = e.clientX, y0 = e.clientY;
        let moving = false;
        const move = (ev) => {
          if (!moving && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
          if (!moving) { moving = true; card.classList.add("drag"); edit.remove(); }
          const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest("[data-card]");
          if (!over || over === card || over.parentNode !== cards) return;
          const r = over.getBoundingClientRect(), after = ev.clientX > r.left + r.width / 2;
          cards.insertBefore(card, after ? over.nextSibling : over);   // moved, not redrawn
        };
        const up = () => {
          window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
          if (!moving) return;
          card.classList.remove("drag");
          card.addEventListener("click", (ev) => ev.stopImmediatePropagation(), { capture: true, once: true });   // the drop is not a click
          const order = [...cards.querySelectorAll("[data-card]")].map((x) => x.dataset.card);
          S.controls.sort((p, q) => { const i = order.indexOf(p.id), j = order.indexOf(q.id); return (i < 0 ? 1e9 : i) - (j < 0 ? 1e9 : j); });
          K.commit(); placeEdit();
        };
        // on the window: moving the card in the page would drop a pointer capture
        window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
      });
      return card;
    };
    const edit = h("div", { class: "fp-edit" }, title, tab);
    /** the settings stand right under their fan's line */
    function placeEdit() {
      const k = K.sel.ctl && cards.querySelector(`[data-card="${CSS.escape(K.sel.ctl)}"]`);
      if (!opened || !k) { edit.remove(); return; }
      if (k.nextSibling !== edit) k.after(edit);
    }
    let showHid = false;
    const visibleCtl = () => S.controls.filter((c) => !c.hidden);
    // hidden controls (empty headers, a pump you never touch) are listed only on request, dimmed
    const fillCards = () => { cards.replaceChildren(...S.controls.filter((c) => showHid || !c.hidden).map((c) => { const k = cardOf(c); k.classList.toggle("hid", !!c.hidden); return k; })); refreshCards(); placeEdit(); K.tick(); };
    const hidN = S.controls.filter((c) => c.hidden).length;
    const hidB = hidN ? h("button", { class: "chip", text: t("fans.hiddenN", { n: hidN }), onClick: () => { showHid = !showHid; hidB.classList.toggle("on", showHid); fillCards(); } }) : null;
    cards.append(...visibleCtl().map(cardOf));
    function refreshCards() {
      const lay = stage.layout || {}, slots = stage.slots || [];
      cards.querySelectorAll("[data-card]").forEach((card) => {
        const id = card.dataset.card, c = K.control(id); if (!c) return;
        card.querySelector(".fc-where").textContent = placesText(lay[id], slots);
      });
    }

    function syncTabs() { tabs.querySelectorAll("button").forEach((b, i) => b.classList.toggle("on", ["place", "hist"][i] === tabId)); }
    function placeTab(c) {
      const ids = stage.layout[c.id] || [], FS = App.FansStage;
      const rows = ids.map((sid) => {
        const s = stage.slots.find((x) => x.id === sid); if (!s) return null;
        const fl = stage.flowOf(s);
        return h("div", { class: "srow" }, h("span", { class: "lb", text: FS.slotLabel(s) }),
          h("div", { class: "rowflex fplace" }, fl === "in" || fl === "out"
            ? App.ui.segc([["in", t("fans.flowIn")], ["out", t("fans.flowOut")]], fl, (v) => { (S.flow ||= {})[sid] = v; K.commit(); stage.relayout(); })
            : h("span", { class: "muted", text: t(fl === "int" ? "fans.flowInt" : "fans.flowNone") }),
          h("button", { class: "chip", text: "✕", title: t("fans.placeDel"), onClick: () => toggleSlot(c.id, sid) })));
      }).filter(Boolean);
      return h("div", { class: "fstack" }, h("div", { class: "muted fhint", text: t("fans.placeHint") }), ...rows,
        h("div", { class: "rowflex" }, h("button", { class: "btn", text: t("fans.wiz.open"), title: t("fans.wiz.tip"), onClick: () => App.FansWizard.open(K, () => K.redraw(), stage) }),
          h("button", { class: "btn ghost", text: t("fans.caseInRgb"), title: t("fans.caseInRgbTip"), onClick: () => { App.RGBAdv.openCase(); App.go("rgb"); setTimeout(() => App.RGB && App.RGB.view("advanced"), 0); } })),
        K.row(t("fans.pair"), h("div", { class: "mono muted", text: c.fan ? K.sensorName(c.fan) : t("fans.unpaired") })));
    }
    /** adds a place to a control's fans or takes it away (a place belongs to one control: another one gives it up) */
    function toggleSlot(id, slot) {
      const FS = App.FansStage, cur = new Map(Object.entries(stage.layout));
      for (const [cid, list] of cur) if (cid !== id && list.includes(slot)) S.layout[cid] = list.filter((x) => x !== slot).join(",");
      const mine = (cur.get(id) || []).slice(), i = mine.indexOf(slot);
      if (i >= 0) mine.splice(i, 1); else mine.push(slot);
      S.layout[id] = mine.join(",");
      // controls that only had a guessed place keep it as their choice, so taking a place away does not move them about
      for (const [cid, list] of cur) if (!(cid in S.layout)) S.layout[cid] = list.join(",");
      K.commit(); stage.relayout(); refreshCards();
      if (id === K.sel.ctl && tabId === "place") tab.replaceChildren(placeTab(K.control(id)));
      void FS;
    }
    const show = (id, which = tabId) => {
      const c = K.control(id); if (!c) return;
      if (K.sel.ctl !== id) hist.fan.length = 0;
      K.sel.ctl = id; tabId = which; if (c.curve) K.sel.curve = c.curve;
      stage.select(id); stage.setEditing(opened && which === "place"); syncTabs(); placeEdit();
      cards.querySelectorAll("[data-card]").forEach((x) => x.classList.toggle("sel", x.dataset.card === id));
      const nameIn = h("input", { class: "field fname", value: c.name, maxlength: 40, "aria-label": t("fans.rename"), title: t("fans.rename"), onChange: (e) => {
        const v = e.target.value.trim(); if (!v) { e.target.value = c.name; return; }
        c.name = v; K.commit(); const b = cards.querySelector(`[data-card="${CSS.escape(c.id)}"] .fc-nm b`); if (b) b.textContent = K.niceName(c);
      } });
      const hideB = h("button", { class: "chip", text: t(c.hidden ? "fans.show" : "fans.hide"), title: t("fans.hideTip"), onClick: () => {
        c.hidden = !c.hidden; K.commit(); hideB.textContent = t(c.hidden ? "fans.show" : "fans.hide");
        const k = cards.querySelector(`[data-card="${CSS.escape(c.id)}"]`); if (k) { if (c.hidden && !showHid) k.remove(); else k.classList.toggle("hid", c.hidden); }
        stage.relayout();
      } });
      title.replaceChildren(nameIn, tabs, h("span", { class: "sp" }), hideB, ...(c.mode === "curve" && c.curve ? [h("button", { class: "btn", text: t("fans.editCurve") + " →", onClick: () => goTo("curves", () => { K.sel.curve = c.curve; }) })] : []));
      const top = c.mode === "manual" ? h("div", { class: "card2 fpad" }, manualRow(c)) : c.mode === "auto" ? h("div", { class: "muted fhint", text: t("fans.autoD") }) : null;
      const main = which === "place" ? placeTab(c)
        : h("div", { class: "card2 fpad" }, h("div", { class: "rowflex fhkeys" }, h("span", { class: "k cpu", text: "CPU" }), h("span", { class: "k gpu", text: "GPU" }), h("span", { class: "k fan", text: t("fans.thisFan") })), h("div", { "data-hist": 1 }));
      tab.replaceChildren(...[top, main].filter(Boolean));
      K.tick();
    };

    const fsafe = h("label", { class: "fsafe", title: t("fans.failsafeTip") }, h("span", { class: "muted", text: t("fans.failsafe2") }),
      h("select", { class: "field", onChange: (e) => { S.failsafe = +e.target.value; K.commit(); } }, [100, 90, 80, 70, 60].map((v) => h("option", { value: v, text: v + " %", selected: Math.round(S.failsafe ?? 100) === v }))));
    el.append(h("div", { class: "fpanel" },
      h("div", { class: "fp-main" },
        h("div", { class: "fp-left" },
          h("div", { class: "rowflex" }, ...heat, h("span", { class: "sp" }), fsafe), cards, hidB),
        h("div", { class: "fp-right" }, stageHost))));
    show(K.control(K.sel.ctl) && !K.control(K.sel.ctl).hidden ? K.sel.ctl : (visibleCtl()[0] || {}).id);
  }

  /* ───── live bits of the Case view ───── */

  function drawHist(host) {
    const w = 520, hh = 150, L = 30, B = 18, n = 60, X = (i) => L + (i / (n - 1)) * (w - L - 8), Yt = (v) => 8 + (1 - (v - 30) / 60) * (hh - B - 8), Yp = (p) => 8 + (1 - p / 100) * (hh - B - 8);
    const path = (a, Y) => a.map((v, i) => (i ? "L" : "M") + X(i + n - a.length).toFixed(1) + " " + Y(v).toFixed(1)).join(" ");
    host.innerHTML = `<svg class="hist" viewBox="0 0 ${w} ${hh}" role="img" aria-label="${t("fans.history")}">${[40, 60, 80].map((v) => `<line class="gl" x1="${L}" x2="${w - 8}" y1="${Yt(v)}" y2="${Yt(v)}"/><text x="${L - 5}" y="${Yt(v) + 3}" text-anchor="end">${v}°</text>`).join("")}
      <path class="h2" d="${path(hist.gpu, Yt)}"/><path class="h1" d="${path(hist.cpu, Yt)}"/><path class="h0" d="${path(hist.fan, Yp)}"/><text x="${L}" y="${hh - 4}">${t("fans.older")}</text><text x="${w - 8}" y="${hh - 4}" text-anchor="end">${t("fans.now")}</text></svg>`;
  }

  function tick() {
    if (!K || !box || !box.isConnected) return;
    const cpu = K.temp(K.primary("cpu")), gpu = K.temp(K.primary("gpu")), c = K.control(K.sel.ctl);
    hist.cpu.push(cpu == null ? 30 : cpu); hist.gpu.push(gpu == null ? 30 : gpu); hist.fan.push(c ? K.pctOf(c) : 0);
    Object.values(hist).forEach((a) => a.length > 60 && a.shift());
    box.querySelectorAll("[data-hist]").forEach(drawHist);
    // what each curve asks for at this moment (Wiring)
    box.querySelectorAll("[data-cv]").forEach((e) => { const x = K.curveOf(e.dataset.cv), p = x && K.pointsOf(x), v = x && x.src ? K.temp(x.src) : 50; e.textContent = p && p.length && v != null ? Math.round(x.type === "flat" ? x.pct : K.interp(p, v)) : "–"; });
    // the heat strip glows with the temperature (35 °C cold, 85 °C fully lit)
    box.querySelectorAll(".fheat[data-heat]").forEach((e) => { const v = K.temp(e.dataset.heat); e.style.setProperty("--w", v == null ? 0 : clamp((v - 35) / 50, 0, 1).toFixed(2)); });
  }

  function render(el, kit) {
    K = kit; box = el;
    if (stageCtl) { stageCtl.destroy(); stageCtl = null; }
    wireKeep = new Set();
    let v = K.pref().adv || "panel";
    if (v === "case") v = K.pref().adv = "panel";   // the Case view became the panel
    // a mode is on: say that these curves are its own and what a change does
    const mode = K.setup.preset;
    modeBar = mode ? h("div", { class: "fmodebar" }, h("b", { text: t("fans.modeOn", { name: t("fans.m." + mode) }) }), h("span", { class: "muted", text: t("fans.modeOnD") })) : null;
    if (modeBar) el.append(modeBar);
    ({ panel: viewPanel, curves: viewCurves, wiring: viewWiring }[v] || viewPanel)(el);
  }

  /** the view switch, drawn in the page's header row */
  const switcher = (kit) => App.ui.segc([["panel", t("fans.panel")], ["curves", t("fans.curves")], ["wiring", t("fans.wiring")]], kit.pref().adv === "case" ? "panel" : kit.pref().adv || "panel", (x) => { kit.pref().adv = x; App.persist(); kit.redraw(); });

  App.FansAdv = { render, tick, switcher, bind: (kit) => { K = kit; }, stage: () => (box && box.isConnected ? stageCtl : null),
    modeChanged() { if (modeBar) { modeBar.remove(); modeBar = null; } } };
})();
