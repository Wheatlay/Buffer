"use strict";
/* OC page, Advanced: the processor (a voltage margin per core, power limits, the core check) and the memory (what it runs at,
   how fast that is, how to turn its profile on). `K` = what tune.js lends. */

(function () {
  const { h, api } = App, V = App.TuneView;
  const hd = (t, d, ...more) => h("div", { class: "hd" }, h("b", { text: t }), d ? h("span", { class: "muted", text: d }) : null, h("span", { class: "sp" }), more);

  /* ───── processor ───── */

  /** AMD's own steps below the 105 W class; what a processor has by itself is the BIOS's */
  const ECO = [["65", { ppt: 88, tdc: 60, edc: 90 }], ["45", { ppt: 61, tdc: 45, edc: 65 }]];

  App.TuneCpu = (K) => {
    const st = K.st, c = (st().info || {}).cpu, l = () => (st().live || {}).cpu || {}, bios = st().bios || {}, d = K.d, list = K.knobs("cpu");
    // the limit on its watts, whatever this maker calls it
    const watts = list.find((k) => k.k === "ppt" || k.k === "pl1"), limit = () => { const w = watts && K.knob("cpu", watts.k); return w ? d().cpu.set[w.k] || (w.own <= 1000 ? w.own : null) : null; }, topMhz = (K.knob("cpu", "mhz") || { hi: 5000 }).hi;
    const read = V.readings([["w", "power", App.t("tune.power"), (q) => q.cpu.w, "W", limit() || 142, 0, null, limit], ["temp", "temp", App.t("tune.temp"), (q) => q.cpu.temp, "°C", 95, 88], ["mhz", "clock", App.t("tune.clock"), (q) => q.cpu.mhz, "MHz", topMhz, 0], ["load", "load", App.t("tune.load"), (q) => q.cpu.load, "%", 100, 0]], "cpu", App.t("oc.nowCpuTip"));
    const check = coreCheck(K), limits = limitCard(K, list, !(c && c.co));
    if (!c || !c.co) return { els: [h("div", { class: "tcols" }, limits, check), read], paints: [limits, check, read] };
    const [LO, HI] = c.range || [-30, 10], SPAN = HI - LO;

    const own = bios.co && bios.co.length ? bios.co : c.co, co = () => (d().cpu.co.length ? d().cpu.co : own), all = () => K.pref().cores !== "each";
    const put = (v) => K.edit((t) => { t.cpu.co = K.same(v, own) ? [] : v; });
    const setCore = (i, v) => { v = Math.max(LO, Math.min(HI, Math.round(v))); put(co().map((x, k) => (all() || k === i ? v : x))); };
    const link = h("div", { class: "seg" }, [["all", "tune.coAll"], ["each", "oc.each"]].map(([k, t]) => h("button", { "data-k": k, text: App.t(t), onClick: () => { K.pref().cores = k; App.persist(); K.repaint(); } })));
    const cols = own.map((_, i) => {
      const r = h("input", { type: "range", class: "ocv", min: LO, max: HI, step: 1, "aria-label": App.t("tune.coreN", { n: i + 1 }), onInput: () => setCore(i, +r.value) });
      const v = h("input", { class: "mono tnum", spellcheck: false, title: App.t("oc.typeTip"), "aria-label": App.t("tune.coreN", { n: i + 1 }), onFocus: () => v.select(), onKeydown: (e) => { if (e.key === "Enter") v.blur(); }, onBlur: () => { const x = parseFloat(v.value.replace("−", "-")); if (isFinite(x) && x !== co()[i]) setCore(i, x); el.paint(); } });
      const g = h("span", { class: "mono" }), s = V.scan(10);
      const el = h("div", { class: "occol" }, h("span", { class: "lb", text: App.t("tune.coreN", { n: i + 1 }) }), v, r, g, s);
      el.paint = () => {
        const x = co()[i], m = (l().cores || [])[i];
        if (+r.value !== x) r.value = x;
        if (document.activeElement !== v) v.value = K.signed(x) || "0";
        // lime from 0 down to the margin: how much voltage it does without
        r.style.setProperty("--a", (HI - Math.max(0, x)) / SPAN * 100 + "%"); r.style.setProperty("--z", (HI - Math.min(0, x)) / SPAN * 100 + "%");
        g.textContent = m ? (m / 1000).toFixed(2) + " GHz" : "–"; s.set((m || 0) / topMhz);
        el.classList.toggle("bad", ((st().check || {}).bad || []).includes(i));
      };
      return el;
    });
    const biosText = own.every((v) => v === own[0]) ? K.signed(own[0]) || "0" : own.map((v) => K.signed(v) || "0").join(" ");
    const scale = h("div", { class: "ocscale mono muted", "aria-hidden": "true" }, h("span", { text: K.signed(HI) }), h("span", { text: "0", style: { top: HI / SPAN * 100 + "%" } }), h("span", { text: K.signed(LO) }));
    const back = h("button", { class: "btn sm ghost", text: App.t("oc.toBios", { v: biosText }), onClick: () => put(own) });
    const margins = h("section", { class: "card2 tleft" }, hd("Curve Optimizer", "", K.fresh("cpu"), link, back), h("p", { class: "muted", text: App.t("oc.coD") }), h("div", { class: "tcores" }, scale, cols), h("div", { class: "ocends muted" }, h("span", { text: App.t("oc.up") }), h("span", { text: App.t("oc.down") })));
    margins.paint = () => { [...link.children].forEach((b) => b.classList.toggle("on", (b.dataset.k === "all") === all())); cols.forEach((x) => x.paint()); back.style.visibility = K.same(co(), own) ? "hidden" : ""; };

    return { els: [h("div", { class: "tcols" }, margins, h("div", { class: "tstack" }, limits, check)), read], paints: [margins, limits, check, read] };
  };

  /** What it may draw and how fast it may get: whatever this processor lists, and the two settings Windows has for any. */
  function limitCard(K, list, wide) {
    const { d } = K, first = (k) => { const q = K.knob("cpu", k); return Math.min(q.own, q.hi); }, has = (k) => list.some((q) => q.k === k);
    // AMD's own steps on a desktop Ryzen, a share of the maker's limit anywhere else
    const share = (p) => Object.fromEntries(["pl1", "pl2"].filter(has).map((k) => [k, Math.max(K.knob("cpu", k).lo, Math.round(first(k) * p))]));
    const steps = has("ppt") ? ECO.filter(([, e]) => first("ppt") > e.ppt).map(([n, e]) => [`Eco ${n} W`, e, e.ppt]) : has("pl1") ? [["75 %", share(0.75)], ["50 %", share(0.5)]].map(([n, e]) => [n, e, e.pl1]) : [];
    const keys = ["ppt", "tdc", "edc", "pl1", "pl2"].filter(has), fit = (e, k) => Math.min(e[k], first(k));
    const setAll = (e) => K.edit((t) => keys.forEach((k) => { if (e && fit(e, k) < first(k)) t.cpu.set[k] = fit(e, k); else delete t.cpu.set[k]; }));
    const mode = () => { const t = d().cpu.set; if (keys.every((k) => t[k] == null)) return "bios"; const e = steps.find(([, v]) => keys.every((k) => (t[k] ?? first(k)) === fit(v, k))); return e ? e[0] : ""; };
    const modes = h("div", { class: "seg" }, [["bios", App.t("oc.full"), null], ...steps.map(([n, e, w]) => [n, n, e, w])].map(([k, t, e, w]) => h("button", { "data-k": k, text: t, title: e ? App.t("oc.ecoTip", { w }) : null, onClick: () => setAll(e) })));
    const own = list.filter((k) => k.k !== "mhz" && k.k !== "boost"), win = list.filter((k) => !own.includes(k)), rows = [...own, ...win].map((k) => K.knobRow("cpu", k));
    // how close it is to each of them right now, and which one holds it back
    const live = () => (K.st().live || {}).cpu || {}, name = (k) => App.t(k === "pl1" || k === "pl2" ? "oc.k." + k : "tune." + k), held = h("span", { class: "muted" });
    const now = V.meters(["ppt", "tdc", "edc", "pl1", "pl2"].filter(has).map((k) => [name(k), () => { const x = (live().limits || {})[k]; return x ? [`${Math.round(x[0])} / ${Math.round(x[1])} ${k === "tdc" || k === "edc" ? "A" : "W"}`, x[0] / x[1], x[0] >= x[1] * 0.97] : ["–", 0, false]; }]));
    const near = h("div", { class: "ocnear", hidden: true }, h("div", { class: "hd" }, h("b", { text: App.t("oc.now") }), h("span", { class: "sp" }), held), now);
    const el = h("section", { class: "card2 " + (wide ? "tleft" : "tside") }, hd(App.t(wide ? "oc.settings" : "tune.powerLimit"), "", wide ? K.fresh("cpu") : null, wide ? K.back("cpu") : null), steps.length ? modes : null, h("p", { class: "muted", text: App.t(own.length ? "oc.limD" : "tune.noCpu") }), near,
      rows.slice(0, own.length), win.length ? h("div", { class: "ocwin" }, h("span", { class: "muted", text: App.t("oc.win"), title: App.t("oc.winTip") })) : null, rows.slice(own.length));
    el.paint = () => { const m = mode(); [...modes.children].forEach((b) => b.classList.toggle("on", b.dataset.k === m)); rows.forEach((x) => x.paint()); near.hidden = !live().limits; if (!near.hidden) { now.paint(); const k = V.held(live()); held.textContent = k ? App.t("oc.held", { name: name(k) }) : App.t("oc.heldNo"); held.className = k ? "warm" : "muted"; } };
    return el;
  }

  function coreCheck(K) {
    const st = K.st;
    const b = h("button", { class: "btn", onClick: () => K.send("tune-check", String(!(st().check || {}).running)) });
    // the usual advice for a core that fails: a little less undervolt on that one only
    const fix = h("button", { class: "btn acc", hidden: true, title: App.t("oc.fixTip"), onClick: () => { const c = st().check || {}, own = (st().bios || {}).co || [], co = K.d().cpu.co.length ? K.d().cpu.co : own; K.edit((t) => { t.cpu.co = co.map((v, i) => (c.bad.includes(i) ? Math.min(10, v + 5) : v)); }); K.apply(K.tidy(K.d())); } });
    const row = h("div", { class: "tcorechips" }), text = h("p", { class: "muted" });
    const el = h("section", { class: "card2 tside" }, hd(App.t("tune.check"), "", b), h("p", { class: "muted", text: App.t("oc.checkD") }), row, text, fix);
    el.paint = () => {
      const c = st().check || {}, seen = c.running || c.done || (c.bad || []).length;
      b.textContent = App.t(c.running ? "tune.stop" : "tune.checkGo");
      if (row.children.length !== (c.cores || 0)) row.replaceChildren(...Array.from({ length: c.cores || 0 }, (_, i) => h("span", { class: "chip mono", text: i + 1 })));
      row.hidden = !seen;
      [...row.children].forEach((x, i) => { x.classList.toggle("warn", c.bad.includes(i)); x.classList.toggle("on", !c.bad.includes(i) && (c.running ? c.core === i || c.core === c.cores : c.done)); });
      const bad = (c.bad || []).map((i) => i + 1).join(", ");
      text.textContent = bad ? App.t("tune.checkBad", { n: bad }) : c.running ? App.t("tune.checking", { n: c.pct }) : c.done ? App.t("tune.checkOk") : "";
      text.hidden = !text.textContent; text.classList.toggle("tbad", !!bad);
      fix.hidden = !bad || c.running || !((st().info || {}).cpu || {}).co; fix.textContent = App.t("oc.fix", { n: bad });
    };
    return el;
  }

  /* ───── memory ───── */

  App.TuneRam = (K) => {
    const st = K.st, s = st().ram || [];
    // the maker's number says what the stick was sold as (…C3200C16: 3200 MT/s, CL 16); the BIOS often knows only the safe speed
    const sold = s.map((x) => { const m = /(\d{4,5})[CJ](\d{2})/i.exec(x.part || ""); return m && +m[1] >= 1600 && +m[1] <= 12000 ? { mt: +m[1], cl: +m[2] } : null; });
    const can = Math.max(0, ...s.map((x, i) => Math.max(x.rated || 0, sold[i] ? sold[i].mt : 0))), run = Math.min(...s.map((x) => x.speed || 0)), slow = s.length > 0 && run > 0 && run < can * 0.98;
    const lanes = new Set(s.map((x) => (/^([A-Z]) · /.exec(x.slot) || [])[1]).filter(Boolean)).size, gb = s.reduce((a, x) => a + x.gb, 0), most = lanes ? run * 8 * lanes / 1000 : 0;
    // many boards leave the maker out; the part number tells it
    const maker = (x) => (x.maker && !/unknown|undefined|not spec|^0/i.test(x.maker) ? x.maker : (/^(CM|VS)/.test(x.part) ? "Corsair" : /^F[345]-/.test(x.part) ? "G.Skill" : /^(KF|HX|KVR)/.test(x.part) ? "Kingston" : /^(BL|CT)/.test(x.part) ? "Crucial" : ""));
    const fact = (label, v, tip) => h("div", { class: "ocfact", title: tip || null }, h("span", { class: "muted", text: label }), h("b", { class: "mono", text: v }));
    // who made the chips on the stick, read from the stick itself once the helper is there. The sticks answer in the order of the slots
    const chipEls = s.map(() => h("span", { class: "muted", title: App.t("oc.m.chipsTip"), hidden: true }));
    let asked = false;
    // what the memory controller runs with now; only a Ryzen tells
    const cell = (label, tip) => { const b = h("b", { class: "mono" }); return { b, el: h("div", { class: "ocfact", title: App.t(tip) }, h("span", { class: "muted", text: App.t(label) }), b) }; };
    const tim = cell("oc.m.timings", "oc.m.timingsTip"), clk = cell("oc.m.clock", "oc.m.clockTip"), fab = cell("oc.m.fabric", "oc.m.fabricTip"), sync = h("span", { class: "chip" }), facts2 = h("div", { class: "ocfacts", hidden: true }, tim.el, clk.el, fab.el, sync);
    const running = () => {
      const m = ((st().live || {}).cpu || {}).mem; facts2.hidden = !m; if (!m) return;
      tim.b.textContent = `${m.cl}-${m.rcd}-${m.rp}-${m.ras} ${m.rate}`; clk.b.textContent = m.mclk + " MHz";
      fab.el.hidden = sync.hidden = !m.fclk; if (!m.fclk) return;
      // DDR5 is too fast for the fabric to follow: there only the controller has to
      const same = Math.abs(m.uclk - m.mclk) < 20 && (m.ddr === 5 || Math.abs(m.fclk - m.mclk) < 20);
      fab.b.textContent = m.fclk + " MHz"; sync.textContent = App.t(same ? "oc.m.sync" : "oc.m.unsync"); sync.title = App.t("oc.m.syncTip"); sync.className = "chip " + (same ? "on" : "warn");
    };
    const chips = () => {
      const c = st().chips;
      if (!c && st().ready && !asked) { asked = true; K.call("tune-ram").catch(() => {}); }
      if (!c || c.length !== s.length) return;
      chipEls.forEach((el, i) => { el.textContent = [c[i].chips && App.t("oc.m.chips", { name: c[i].chips }), c[i].made].filter(Boolean).join(" · "); el.hidden = !el.textContent; });
    };
    const sum = h("section", { class: "card2 tleft" }, hd(App.t("oc.m.have"), "", h("span", { class: "chip " + (slow ? "warn" : "on"), text: slow ? App.t("oc.m.slow", { a: run, b: can }) : App.t("oc.m.full") })),
      h("div", { class: "ocfacts" }, fact(App.t("oc.m.size"), `${gb} GB`), fact(App.t("oc.m.kind"), (s[0] || {}).kind || "–"), fact(App.t("oc.m.runs"), run ? run + " MT/s" : "–", App.t("oc.m.speedTip")), fact(App.t("oc.m.sold"), can ? can + " MT/s" + (sold[0] && sold[0].cl ? " CL" + sold[0].cl : "") : "–", App.t("oc.m.soldTip")), fact(App.t("oc.m.lanes"), lanes || "–", App.t("oc.m.lanesTip"))), facts2,
      h("div", { class: "ocsticks" }, s.map((x, i) => h("div", { class: "ocstick" }, h("div", { class: "pic", "aria-hidden": "true" }, Array.from({ length: 8 }, () => h("i"))), h("b", { text: x.slot || "–" }), h("span", { class: "mono", text: `${x.gb} GB · ${x.speed || "–"} MT/s` }), h("span", { class: "muted", text: [maker(x), x.part].filter(Boolean).join(" "), title: x.part || null }), chipEls[i]))));

    const go = App.ui.sure(App.t("oc.m.bios"), App.t("oc.m.biosTip"), async (b) => { try { await api.invoke("restart_to_bios"); App.toast(App.t("oc.m.going")); } catch (e) { const m = String((e && e.message) || e); if (m !== "uac_declined") App.toast(App.t("oc.m.noBios"), "err"); } b.disabled = false; });
    if (slow) go.classList.add("acc");
    const set = h("section", { class: "card2 tside" }, hd(App.t("oc.m.quick")), h("p", { class: slow ? "tbad" : "muted", text: App.t(slow ? "oc.m.off" : "oc.m.on") }),
      slow ? h("ol", { class: "ocol" }, ["oc.m.s1", "oc.m.s2", "oc.m.s3"].map((k) => h("li", { text: App.t(k) }))) : null, h("p", { class: "muted", text: App.t((st().battery || {}).has && slow ? "oc.m.laptop" : "tune.ramD") }), h("div", null, go));

    const bar = (label, tip) => { const b = h("b", { class: "mono" }), x = V.scan(30), n = h("span", { class: "muted" }); return { b, x, n, el: h("div", { class: "ocm", title: tip }, h("span", { text: label }), b, x, n) }; };
    const rd = bar(App.t("oc.m.read"), App.t("oc.m.readTip")), wr = bar(App.t("oc.m.write"), App.t("oc.m.readTip")), ns = bar(App.t("oc.m.ns"), App.t("oc.m.nsTip"));
    const start = (what) => () => K.send("tune-memory", (st().bench || {}).running ? "stop" : what);
    const b1 = h("button", { class: "btn", onClick: start("speed") }), b2 = h("button", { class: "btn", onClick: start("errors") }), say = h("p", { class: "muted" }), prog = V.scan(40);
    const speed = h("section", { class: "card2 tleft" }, hd(App.t("oc.m.test"), "", b1), h("p", { class: "muted", text: App.t("oc.m.testD") }), h("div", { class: "ocms" }, rd.el, wr.el, ns.el));
    const err = h("section", { class: "card2 tside" }, hd(App.t("oc.m.err"), "", b2), h("p", { class: "muted", text: App.t("oc.m.errD") }), prog, say);
    const paint = () => {
      chips(); running();
      const b = st().bench || {}, sp = b.running && b.what === "speed", er = b.running && b.what === "errors";
      b1.textContent = sp ? `${App.t("tune.stop")} · ${b.pct}%` : App.t("oc.m.measure"); b2.textContent = App.t(er ? "tune.stop" : "tune.checkGo"); b1.disabled = er; b2.disabled = sp;
      [[rd, b.read], [wr, b.write]].forEach(([x, v]) => { x.b.textContent = v ? v.toFixed(1) + " GB/s" : "–"; x.x.set(v ? v / (most || v * 1.2) : 0); x.n.textContent = x === rd && v && most ? App.t("oc.m.of", { n: Math.round(v / most * 100), max: most.toFixed(1) }) : ""; });
      ns.b.textContent = b.ns ? Math.round(b.ns) + " ns" : "–"; ns.x.set(b.ns ? b.ns / 150 : 0); ns.n.textContent = b.ns ? App.t("oc.m.less") : "";
      prog.hidden = !er; if (er) prog.set(b.pct / 100);
      const done = b.what === "errors" && (b.done || b.bad);
      say.hidden = !er && !done; say.classList.toggle("tbad", !!b.bad);
      say.textContent = b.bad ? App.t("oc.m.bad", { n: b.bad }) : er ? App.t("oc.m.seen", { n: Math.round(b.gb || 0) }) : done ? App.t("oc.m.ok", { n: Math.round(b.gb) }) : "";
    };
    return { els: [h("div", { class: "tcols" }, h("div", { class: "tstack" }, sum, speed), h("div", { class: "tstack" }, set, err))], paints: [{ paint }] };
  };
})();
