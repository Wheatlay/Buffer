"use strict";
/* OC page: what is seen of the hardware while it runs. The device cards (they are also the tabs of the Advanced view), the
   readings with their last two minutes, and the estimate of what a setting comes to at full load.
   Everything here is read, four times a second for the card and once for the processor; only `fit` works something out. */

App.TuneView = (function () {
  const { h } = App;
  const KEEP = 120000, SEG = 24;
  const num = (v, u) => (v == null ? "–" : Math.round(v) + " " + u);

  /** the last two minutes: { t, gpu, cpu, memory } */
  const hist = [], peak = {};
  function note(l, memory) {
    if (!l || !(l.gpu || l.cpu)) return;
    const t = performance.now();
    hist.push({ t, gpu: l.gpu || {}, cpu: l.cpu || {}, memory });
    while (hist.length && t - hist[0].t > KEEP) hist.shift();
    for (const [d, k] of [["gpu", "temp"], ["gpu", "w"], ["cpu", "temp"], ["cpu", "w"]]) { const v = (l[d] || {})[k]; if (v != null) peak[d + k] = Math.max(peak[d + k] || 0, v); }
  }
  /** the limits a processor has come up against: [[name, now, limit]], the closest first; [] = it does not tell */
  const near = (c) => Object.entries((c || {}).limits || {}).map(([k, [v, max]]) => [k, v, max]).sort((a, b) => b[1] / b[2] - a[1] / a[2]);
  const held = (c) => { const n = near(c)[0]; return n && n[1] >= n[2] * 0.97 ? n[0] : ""; };

  /* ───── the estimate ───── */

  /** A chip under full load takes own + by · MHz · V² watts. Both come from full loads measured on this very card: the searches
      and the stability test. With only one of them the constant part is taken as 18 % of the card's limit (an RTX 3090: 63 of
      350 W). Nothing measured = no estimate, never a guess. */
  function fit(st) {
    const g = (st.info || {}).gpu; if (!g || !g.power) return null;
    const s = [...(st.profiles || []).flatMap((p) => (p.made && p.made.base ? [p.made.base, p.made.got] : [])), ...((App.P.tune || {}).cal || []).filter((c) => c.id === g.id)]
      .map((m) => ({ x: m.mhz * (m.mv / 1000) ** 2, w: m.w })).filter((m) => m.x > 100 && m.w > 20);
    if (!s.length) return null;
    const mean = (f) => s.reduce((a, m) => a + f(m), 0) / s.length, x = mean((m) => m.x), w = mean((m) => m.w), v = mean((m) => (m.x - x) ** 2), xs = s.map((m) => m.x);
    const by = v > 0 ? mean((m) => (m.x - x) * (m.w - w)) / v : 0, own = w - by * x, limit = g.power[1] || w;
    if ((Math.max(...xs) - Math.min(...xs)) / x > 0.12 && by > 0 && own > 0 && own < limit * 0.45) return { own, by };
    return { own: 0.18 * limit, by: Math.max(0.01, (w - 0.18 * limit) / x) };
  }
  /** where the card ends up at full load with these settings: the highest clock its power limit allows */
  function land(st, g, clock) {
    const m = fit(st), i = st.info.gpu, b = i.curve || [], limit = g.power || i.power[1];
    if (!m || !b.length) return null;
    let best = null;
    b.forEach((p, k) => { const mhz = Math.min(g.cap || Infinity, clock(k)), w = m.own + m.by * mhz * (p[0] / 1000) ** 2; if ((!best || mhz > best.mhz) && (w <= limit || !best)) best = { mhz, mv: p[0], w }; });
    return best;
  }

  /* ───── device cards ───── */

  /** a live level: short segments, brighter to the right (DESIGN.md: a scan) */
  function scan(n = SEG) {
    const el = h("div", { class: "tscan", "aria-hidden": "true" }, Array.from({ length: n }, () => h("i")));
    el.set = (p, hot) => { const on = Math.round(Math.max(0, Math.min(1, p || 0)) * n); if (el.on === on && el.hot === hot) return; el.on = on; el.hot = hot; el.classList.toggle("hot", !!hot); [...el.children].forEach((x, i) => { x.style.opacity = i < on ? 0.4 + 0.6 * i / n : 0.1; }); };
    return el;
  }

  /** [label, () => [text, share of the scale, too much, highest so far], tip] */
  function meters(list) {
    const parts = list.map(([label, , tip]) => { const b = h("b", { class: "mono" }), s = scan(); return { b, s, el: h("div", { class: "ocm", title: tip || null }, h("span", { text: label }), b, s) }; });
    const el = h("div", { class: "ocms" }, parts.map((p) => p.el));
    el.paint = () => list.forEach(([, f], i) => { const [t, p, hot, top] = f(); parts[i].b.replaceChildren(t, ...(top ? [h("i", { class: "pk", text: App.t("oc.peak", { n: Math.round(top) }), title: App.t("oc.peakTip") })] : [])); parts[i].b.classList.toggle("warm", !!hot); parts[i].s.set(p, hot); });
    return el;
  }

  function stateOf(l) {
    if (l.temp == null && l.mhz == null) return "";
    return l.why === "heat" ? "heat" : l.why === "power" ? "power" : l.why === "limit" ? "limit" : (l.load || 0) < 15 ? "idle" : "work";
  }

  /** graphics card, processor, memory, drives: what each does now. `cur` = the picked one (Advanced), `on` = a click */
  function devices(st, cur, on) {
    const g = () => (st().live || {}).gpu || {}, c = () => (st().live || {}).cpu || {}, i = () => st().info || {};
    const of1 = (dev, ks) => { const k = ((i()[dev] || {}).knobs || []).find((q) => ks.includes(q.k) && q.unit === "W"); return k ? (((st().now || {})[dev] || {}).set || {})[k.k] || (k.own <= 1000 ? k.own : null) : null; };
    const ppt = () => of1("cpu", ["ppt", "pl1"]), limit = () => (g().state || {}).power || ((i().gpu || {}).power || [])[1] || of1("gpu", ["power"]), topMhz = (dev, k, or) => { const q = ((i()[dev] || {}).knobs || []).find((x) => x.k === k); return q && q.hi > 1000 ? q.hi : or; };
    const of = (v, max, u) => (v == null ? "–" : max ? `${Math.round(v)} / ${Math.round(max)} ${u}` : num(v, u));
    const ram = () => { const r = st().ram || []; return r.length ? `${r.reduce((a, x) => a + x.gb, 0)} GB ${r[0].kind || ""}`.trim() : ""; };
    const list = [
      ["gpu", () => ((i().gpu || {}).name || "").replace(/^(NVIDIA GeForce|AMD Radeon|Intel\(R\) Arc\(TM\)|Intel) /, "") || App.t("tune.noGpu"), () => stateOf(g()), meters([
        [App.t("tune.temp"), () => [num(g().temp, "°C"), g().temp / 95, g().temp >= 83, peak.gputemp]], [App.t("tune.power"), () => [of(g().w, limit(), "W"), g().w / (limit() || 300), false, peak.gpuw], App.t("oc.powerTip")], [App.t("tune.clock"), () => [num(g().mhz, "MHz"), g().mhz / ((i().gpu || {}).top || topMhz("gpu", "clock", 3000)), false]]])],
      ["cpu", () => ((i().cpu || {}).name || App.t("tune.cpu")).replace(/^(AMD|Intel) /, ""), () => stateOf({ ...c(), why: c().temp >= 89 ? "heat" : held(c()) ? "limit" : "" }), meters([
        [App.t("tune.temp"), () => [num(c().temp, "°C"), c().temp / 95, c().temp >= 88, peak.cputemp]], [App.t("tune.power"), () => [of(c().w, ppt(), "W"), c().w / (ppt() || 142), false, peak.cpuw], App.t("oc.powerTip")], [App.t("tune.clock"), () => [num(c().mhz, "MHz"), c().mhz / topMhz("cpu", "mhz", 5000), false]]])],
      ["ram", ram, () => "", meters([
        [App.t("oc.m.used"), () => { const m = st().memory || []; return [m[1] ? `${m[0].toFixed(1)} / ${Math.round(m[1])} GB` : "–", m[0] / m[1], false]; }], [App.t("oc.m.speed"), () => { const r = (st().ram || [])[0] || {}; return [r.speed ? r.speed + " MT/s" : "–", r.speed / Math.max(r.speed, r.rated), false]; }, App.t("oc.m.speedTip")]])],
      ["drives", () => ["NVMe", "SSD", "HDD"].map((k) => [k, disks.filter((d) => d.kind === k).length]).filter((x) => x[1]).map(([k, n]) => `${n} ${k}`).join(" · ") || "–", () => "", meters([
        [App.t("tune.temp"), () => { const t = Math.max(...disks.map((d) => d.temp || 0)); return [t > 0 ? t + " °C" : "–", t / 80, disks.some(hotDrive)]; }, App.t("oc.d.warmest")],
        [App.t("oc.d.ok"), () => { const l = disks.filter((d) => d.bad != null), n = l.filter((d) => !d.bad).length; return [l.length ? `${n} / ${l.length}` : "–", n / l.length, n < l.length]; }]])],
    ];
    const cards = list.map(([k, name, state, m]) => {
      const n = h("b"), s = h("span", { class: "ocstate" });
      const el = h("button", { class: "card2 ocdev" + (cur === k ? " on" : ""), "data-dev": k, "aria-pressed": cur === k, title: cur ? null : App.t("oc.toAdv"), onClick: () => on(k) }, h("div", { class: "hd" }, App.icon(k === "gpu" ? "card" : k === "cpu" ? "tune" : k === "ram" ? "ram" : "drive", 24), h("div", { class: "ocn" }, h("span", { class: "muted", text: App.t("tune." + k) }), n), h("span", { class: "sp" }), s), m);
      el.paint = () => { n.textContent = name(); const x = state(); s.textContent = x ? App.t("oc.s." + x) : ""; s.classList.toggle("warm", x === "heat"); m.paint(); };
      return el;
    });
    const el = h("div", { class: "ocdevs" + (cur ? " tabs" : "") }, cards);
    el.paint = () => cards.forEach((x) => x.paint());
    return el;
  }

  /* ───── drives ───── */

  /** a drive as it looks: a stick or a box whose chips light up as far as its life goes, or a disk with its ring */
  function drivePic(d) {
    const e = h("div", { class: "ocdpic", "aria-hidden": "true" }), left = d.life == null ? 100 : d.life, n = 6;
    const chips = (x0, y, w, hh, gap) => Array.from({ length: n }, (_, i) => `<rect x="${x0 + i * (w + gap)}" y="${y}" width="${w}" height="${hh}" rx="1.500" class="${d.life != null && i < Math.ceil(left / 100 * n - 0.001) ? "lit" : "dim"}"/>`).join("");
    e.innerHTML = d.kind === "HDD"
      ? '<svg viewBox="0 0 96 40"><rect x="14" y="1" width="68" height="38" rx="4" class="body"/><circle cx="40" cy="20" r="16.500" class="plate"/><circle cx="40" cy="20" r="16.500" class="ring"/><circle cx="40" cy="20" r="11.500" class="dimline"/><circle cx="40" cy="20" r="4" class="lit"/><path d="M73 31L49 23.500" class="arm"/><circle cx="73" cy="31" r="3.500" class="pivot"/></svg>'
      : d.kind === "NVMe" ? `<svg viewBox="0 0 96 40"><path d="M3 9h90v22H3v-7h4v-4H3z" class="body"/>${chips(16, 14, 10, 12, 3)}</svg>`
        : `<svg viewBox="0 0 96 40"><rect x="14" y="2" width="68" height="36" rx="4" class="body"/>${chips(22, 13, 6, 14, 3.200)}</svg>`;
    return e;
  }

  /** as last read, for the card on top */
  let disks = [];
  const hotDrive = (d) => d.temp >= (d.kind === "HDD" ? 55 : 75);

  /** all drives in a row, read when the page opens and every half minute */
  function drives(call) {
    const row = h("div", { class: "ocdrives" }), el = h("section", { class: "card2 ocdrv", hidden: true }, h("div", { class: "hd" }, h("b", { text: App.t("oc.d.title") })), row);
    let was = "", at = 0;
    const size = (gb) => (gb >= 1000 ? (gb / 1000).toLocaleString(App.i18n.META[App.i18n.current()].tag, { maximumFractionDigits: 1 }) + " TB" : gb + " GB");
    const used = (d) => [d.written != null ? App.t("oc.d.written", { n: Math.round(d.written) }) : "", d.hours != null ? App.t("oc.d.hours", { n: d.hours.toLocaleString(App.i18n.META[App.i18n.current()].tag) }) : ""].filter(Boolean).join(" ");
    function show(list) {
      const sig = JSON.stringify(list); if (sig === was) return;
      was = sig; disks = list; el.hidden = !list.length;
      row.replaceChildren(...list.map((d) => {
        const [text, cls] = d.bad ? [App.t("oc.d.bad"), "bad"] : d.asleep ? [App.t("oc.d.asleep"), ""] : d.life != null ? [App.t("oc.d.left", { n: d.life }), d.life <= 10 ? "warm" : ""] : d.bad === false ? [App.t("oc.d.ok"), ""] : ["–", ""];
        const tip = [d.bad ? App.t("oc.d.badTip") : d.asleep ? App.t("oc.d.asleepTip") : d.life != null ? App.t("oc.d.leftTip") : d.bad == null ? App.t("oc.d.noneTip") : "", used(d)].filter(Boolean).join(" ");
        return h("div", { class: "ocdrive " + cls + (d.asleep ? " asleep" : ""), title: tip }, drivePic(d), h("div", { class: "ocn" }, h("b", { text: d.name || d.kind }), h("span", { class: "muted", text: `${d.kind} · ${size(d.gb)}` }), h("span", { class: "say" }, text, d.temp != null ? h("span", { class: "mono" + (hotDrive(d) ? " warm" : ""), text: d.temp + " °C" }) : null), used(d) ? h("span", { class: "muted", text: used(d) }) : null));
      }));
    }
    el.paint = (ready) => {
      // once more when the helper is there: it knows the SATA drives
      const now = performance.now(), key = ready ? 1 : 0; if (el.key === key && now - at < 30000 && at) return;
      el.key = key; at = now;
      call("tune-drives").then((r) => show(r.drives || [])).catch(() => {});
    };
    if (disks.length) show(disks);
    return el;
  }

  /* ───── readings and their last two minutes ───── */

  /** `rows`: [id, icon, label, sample -> value, unit, top of the scale, too much from, tip, () => a line to draw in] */
  function readings(rows, kind, tip) {
    const pref = App.P.tune, key = "row" + kind, cur = () => (rows.some((r) => r[0] === pref[key]) ? pref[key] : rows[0][0]);
    const list = rows.map((r) => {
      const v = h("b", { class: "mono" }), s = scan(20), lh = h("span", { class: "mono muted lh" });
      return { r, v, s, lh, el: h("button", { class: "ocrow", title: r[7] || null, onClick: () => { pref[key] = r[0]; App.persist(); el.paint(); } }, App.icon(r[1], 17), h("span", { class: "lb", text: r[2] }), s, v, lh) };
    });
    const cv = h("canvas", { class: "ocgraph", role: "img" }), title = h("b"), say = h("span", { class: "mono muted" });
    let mouse = null;
    cv.addEventListener("pointermove", (e) => { mouse = e.offsetX; draw(); }); cv.addEventListener("pointerleave", () => { mouse = null; draw(); });
    const el = h("section", { class: "card2 ocread" }, h("div", { class: "ocrows" }, h("div", { class: "hd" }, h("b", { text: App.t("oc.now") }), h("span", { class: "muted", text: App.t("oc.nowD"), title: tip })), list.map((x) => x.el)), h("div", { class: "ochist" }, h("div", { class: "hd" }, title, h("span", { class: "muted", text: App.t("oc.last2") }), h("span", { class: "sp" }), say), cv));
    function draw() {
      const W = cv.clientWidth, H = cv.clientHeight; if (!W || !H) return;
      const r = rows.find((x) => x[0] === cur()), of = r[3], unit = r[4], line = r[8] ? r[8]() : null, dpr = window.devicePixelRatio || 1, g = cv.getContext("2d"), css = getComputedStyle(cv), col = (n) => css.getPropertyValue(n).trim();
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); g.scale(dpr, dpr);
      const end = hist.length ? hist[hist.length - 1].t : 0, pts = hist.map((q) => [q.t, of(q)]).filter((p) => p[1] != null), vals = pts.map((p) => p[1]);
      let lo = Math.min(...vals), hi = Math.max(...vals, line || 0); if (!pts.length) { lo = 0; hi = 1; }
      // a readable step, and never so close that noise looks like a storm
      const span = Math.max(hi - lo, r[5] * 0.12), step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => span / s <= 4) || 2000;
      lo = Math.max(0, Math.floor((lo - span * 0.1) / step) * step); hi = Math.ceil((Math.max(hi, lo + span) + span * 0.05) / step) * step;
      const L = 48, B = 20, x = (t) => W - 6 - (end - t) / KEEP * (W - L - 6), y = (v) => 8 + (hi - v) / (hi - lo) * (H - B - 8);
      g.font = '11px "JetBrains Mono", monospace'; g.fillStyle = col("--muted"); g.strokeStyle = col("--line"); g.lineWidth = 1;
      for (let v = lo; v <= hi; v += step) { g.beginPath(); g.moveTo(L, y(v) + 0.5); g.lineTo(W - 6, y(v) + 0.5); g.stroke(); g.textAlign = "right"; g.fillText(v, L - 8, y(v) + 4); }
      g.textAlign = "center"; for (const s of [120, 90, 60, 30]) g.fillText(`−${s} s`, Math.max(L + 18, x(end - s * 1000)), H - 4);
      const acc = col("--acc");
      if (line) { g.save(); g.setLineDash([3, 5]); g.strokeStyle = acc; g.globalAlpha = 0.6; g.beginPath(); g.moveTo(L, y(line)); g.lineTo(W - 6, y(line)); g.stroke(); g.restore(); }
      if (pts.length > 1) {
        g.beginPath(); pts.forEach((p, k) => (k ? g.lineTo(x(p[0]), y(p[1])) : g.moveTo(x(p[0]), y(p[1]))));
        g.strokeStyle = acc; g.lineWidth = 2; g.lineJoin = "round"; g.stroke();
        g.lineTo(x(pts[pts.length - 1][0]), y(lo)); g.lineTo(x(pts[0][0]), y(lo)); g.globalAlpha = 0.09; g.fillStyle = acc; g.fill(); g.globalAlpha = 1;
      }
      let p = pts[pts.length - 1];
      if (p && mouse != null) p = pts.reduce((a, q) => (Math.abs(x(q[0]) - mouse) < Math.abs(x(a[0]) - mouse) ? q : a));
      if (p) { g.fillStyle = col("--text"); g.beginPath(); g.arc(x(p[0]), y(p[1]), 4, 0, 7); g.fill(); }
      title.textContent = r[2]; say.textContent = p ? (mouse != null ? `−${Math.round((end - p[0]) / 1000)} s: ` : "") + num(p[1], unit) : "";
      cv.setAttribute("aria-label", r[2]);
    }
    el.paint = () => {
      const last = hist[hist.length - 1];
      list.forEach(({ r, v, s, lh, el: b }) => {
        const x = last ? r[3](last) : null, all = hist.map(r[3]).filter((q) => q != null), hot = r[6] && x >= r[6];
        v.textContent = num(x, r[4]); v.classList.toggle("warm", !!hot); s.set(x / (r[8] && r[8]() || r[5]), hot);
        lh.textContent = all.length ? `${Math.round(Math.min(...all))}–${Math.round(Math.max(...all))}` : "";
        b.classList.toggle("on", r[0] === cur()); b.setAttribute("aria-pressed", r[0] === cur());
      });
      draw();
    };
    return el;
  }

  return { hist, note, fit, land, scan, meters, near, held, drives, devices, readings, num };
})();
