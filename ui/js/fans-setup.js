"use strict";
/* Fans: "Set up your fans", a few questions for someone who has just turned the fans on (or whose hardware changed).
   0 which case (only when none was ever chosen, on the RGB page or here) → 1 what cools the processor → 2 how many fans
   the graphics card has → 3 find the fans (the recorder spins each one up)
   → 4 which fan is which → a mode. Without it the modes guess by names like "Fan #3"; above all, a water pump on such a
   header would be slowed down like a fan. Nobody has to know anything: "I don't know" is always an answer and leaves that
   fan with the motherboard. Placing every single fan is still "Assign fans" (fans-wizard.js). */

(function () {
  const { h, api } = App;
  const t = (k, v) => App.t(k, v);
  const pics = {
    one: '<rect class="l" x="34" y="18" width="26" height="50" rx="2"/><path class="l" d="M39 18v50M44 18v50M49 18v50M54 18v50M40 68v10h14V68"/><rect class="a2" x="22" y="20" width="8" height="46" rx="3"/><path class="w" d="M4 34h12M4 52h12M68 34h16M68 52h16"/>',
    two: '<rect class="l" x="20" y="18" width="20" height="50" rx="2"/><rect class="l" x="54" y="18" width="20" height="50" rx="2"/><path class="l" d="M25 18v50M30 18v50M35 18v50M59 18v50M64 18v50M69 18v50M32 68v10h30V68"/><rect class="a2" x="43" y="20" width="8" height="46" rx="3"/><path class="w" d="M4 43h10M80 43h10"/>',
    down: '<rect class="a2" x="24" y="26" width="46" height="10" rx="3"/><path class="l" d="M26 40h42v20H26zM33 40v20M40 40v20M47 40v20M54 40v20M61 40v20M38 60v8h18v-8M12 70h70"/><path class="w" d="M36 8v10M47 8v10M58 8v10"/>',
    waterTop: '<rect class="l" x="14" y="12" width="66" height="14" rx="2"/><path class="l" d="M22 12v14M30 12v14M38 12v14M46 12v14M54 12v14M62 12v14M70 12v14M36 26q0 22 6 26M58 26q0 22-6 26"/><circle class="a2" cx="47" cy="62" r="12"/><path class="w" d="M30 8V2M47 8V2M64 8V2"/>',
    waterFront: '<rect class="l" x="14" y="12" width="14" height="66" rx="2"/><path class="l" d="M14 20h14M14 28h14M14 36h14M14 44h14M14 52h14M14 60h14M14 68h14M28 34q22 0 28 6M28 56q22 0 28-6"/><circle class="a2" cx="66" cy="45" r="12"/><path class="w" d="M2 30h8M2 45h8M2 60h8"/>',
  };
  const gpuPic = (n) => `<rect class="l" x="8" y="28" width="78" height="34" rx="4"/>` + Array.from({ length: n }, (_, i) => { const x = 47 + (i - (n - 1) / 2) * 25; return `<circle class="a2" cx="${x}" cy="45" r="11"/><circle class="a2" cx="${x}" cy="45" r="2"/>`; }).join("");
  const art = (body) => { const e = h("span", { class: "fsu-pic" }); e.innerHTML = `<svg viewBox="0 0 94 84" aria-hidden="true" class="ftp">${body}</svg>`; return e; };

  /** a case from the side, in its real proportions */
  function casePic(k) {
    const c = App.RGBAdv.geom.CASES[k]; if (!c) return '<path class="l" d="M8 66h78M14 66v12M80 66v12"/><rect class="l" x="30" y="30" width="34" height="36" rx="2"/><circle class="a2" cx="47" cy="44" r="7"/>';
    const w = c.d * 1.35, hh = c.h * 1.35, x = 47 - w / 2, y = 80 - hh, n = hh > 60 ? 3 : 2, r = Math.min(8, hh / n / 2 - 2);
    return `<rect class="l" x="${x}" y="${y}" width="${w}" height="${hh}" rx="${k === "open" ? 0 : 3}"${k === "open" ? ' stroke-dasharray="5 5"' : ""}/>` + (k === "dual" ? `<path class="l" d="M${x} ${y + hh * 0.72}h${w}"/>` : "")
      + Array.from({ length: n }, (_, i) => `<circle class="a2" cx="${x + w - r - 3}" cy="${y + (hh / n) * (i + 0.5)}" r="${r}"/>`).join("") + `<circle class="a2" cx="${x + r + 3}" cy="${y + r + 5}" r="${r}"/>`;
  }

  /** the places a fan can be in, in plain words; a second click on one that can hold several says "two of them" */
  const PLACES = [["cpu", ["cpu", "cpu2"]], ["front", ["front1", "front2", "front3"]], ["rear", ["rear1"]], ["top", ["top1", "top2", "top3"]], ["bottom", ["bottom1", "bottom2", "bottom3"]], ["side", ["side1", "side2"]], ["pump", ["pump"]]];

  /** nobody has told Buffer anything about this PC's fans yet */
  const needed = (K) => !K.pref().setupDone && !K.setup.preset && !K.setup.tuned && !Object.values(K.setup.layout || {}).some(Boolean) && !K.setup.controls.some((c) => c.mode !== "auto");

  async function open(K, page) {
    const sv = await App.FansStage.loadCase(), askCase = !sv.chosen || page.askCase;
    let tpl = sv.chosen ? sv.cs.tpl : "";
    const pref = K.pref(), pane = h("div", { class: "ftu-body" });
    const isGpu = (c) => c.id.startsWith("/gpu") || /^Gpu/.test(((K.st.sensors || []).find((s) => s.id === c.id) || {}).hw_type || "");
    const gpus = K.setup.controls.filter((c) => !c.hidden && isGpu(c));
    let cooler = pref.cooler || "", cards = Math.min(3, Math.max(gpus.length, gpus.flatMap((c) => App.FansStage.parse((K.setup.layout || {})[c.id])).length)), over = false, probing = false, timer = 0, held = 0;
    const where = new Map();     // control id -> { place: how many }
    const STEPS = [...(askCase ? ["case"] : []), "cool", ...(gpus.length ? ["gpu"] : []), "find", "which", "mode"];
    const dots = h("div", { class: "ftu-steps" }, STEPS.map((s, i) => h("span", { "data-s": s }, h("i", { text: i + 1 }), t("fans.su.s." + s))));
    const ov = h("div", { class: "fov" }, h("div", { class: "card2 fpad fdlg ftu fsu", role: "dialog", "aria-label": t("fans.su.card") }, dots, pane));
    const at = (s) => dots.querySelectorAll("span").forEach((e, i) => { const k = STEPS.indexOf(s); e.className = i < k ? "past" : i === k ? "now" : ""; });
    const release = () => { clearTimeout(held); held = 0; api.invoke("fans_boost", { id: null }).catch(() => {}); };
    const close = async () => {
      over = true; clearInterval(timer); if (held) release(); ov.remove();
      if (probing) { probing = false; await api.invoke("fans_probe", { stop: true }).catch(() => {}); }
    };
    const foot = (back, ...b) => h("div", { class: "rowflex ftu-foot" }, back ? h("button", { class: "btn ghost", text: t("fans.wiz.back"), onClick: back }) : h("button", { class: "btn ghost", text: t("common.cancel"), onClick: close }), h("span", { class: "sp" }), ...b);
    const choice = (pic, text, on, go) => h("button", { class: "fsu-c" + (on ? " on" : ""), onClick: go }, pic, h("b", { text }));

    /* 0: decides which places exist and how the picture and the airflow look */
    function whichCase() {
      at("case");
      pane.replaceChildren(h("h2", { text: t("fans.su.case") }), h("p", { class: "muted", text: t("fans.su.caseD") }),
        h("div", { class: "fsu-cs" }, Object.keys(App.RGBAdv.geom.CASES).filter((k) => k !== "none").map((k) => choice(art(casePic(k)), t("ra.tpl." + k), tpl === k, () => { tpl = k; cool(); }))),
        foot(null, h("button", { class: "btn", text: t("fans.su.unsure"), onClick: () => { tpl = ""; cool(); } })));
    }
    /* 1 */
    function cool() {
      at("cool");
      const pick = (v) => () => { cooler = v; gpus.length ? gpu() : find(); };
      pane.replaceChildren(h("h2", { text: t("fans.su.cool") }), h("p", { class: "muted", text: t("fans.su.coolD") }),
        h("div", { class: "fsu-cs" }, ["one", "two", "down", "waterTop", "waterFront"].map((k) => choice(art(pics[k]), t("fans.cool." + k), cooler === k, pick(k)))),
        foot(askCase ? whichCase : null, h("button", { class: "btn", text: t("fans.su.unsure"), onClick: pick("auto") })));
    }
    /* 2: the driver often shows two channels for a card with three fans */
    function gpu() {
      at("gpu");
      pane.replaceChildren(h("h2", { text: t("fans.su.gpu") }), h("p", { class: "muted", text: t("fans.su.gpuD") }),
        h("div", { class: "fsu-cs" }, [1, 2, 3].map((n) => choice(art(gpuPic(n)), String(n), cards === n, () => { cards = n; find(); }))), foot(cool));
    }
    /* 3 */
    function find() {
      at("find"); clearInterval(timer);
      const busy = (K.st.conflicts || []).find((c) => !c.gpu_only);
      const say = h("p", { class: "muted", text: busy ? t("fans.wiz.blocked", { name: busy.name }) : t("fans.su.findD") }), prog = h("div", { class: "ftu-prog" }, Array.from({ length: 48 }, () => h("i"))), got = h("div", { class: "fsu-got" });
      const go = h("button", { class: "btn acc", text: t("fans.su.findGo"), disabled: !!busy, onClick: run }), skip = h("button", { class: "btn", text: t("fans.wiz.skip"), onClick: which });
      pane.replaceChildren(h("h2", { text: t("fans.su.find") }), say, prog, got, foot(gpus.length ? gpu : cool, skip, go));
      async function run() {
        go.disabled = skip.disabled = true; say.textContent = t("fans.starting");
        try {
          await api.invoke("fans_detect");
          await api.invoke("fans_probe");
        } catch (e) { K.toast(e); go.disabled = skip.disabled = false; say.textContent = t("fans.su.findD"); return; }
        if (over) { api.invoke("fans_probe", { stop: true }).catch(() => {}); return; }
        probing = true;
        timer = setInterval(async () => {
          let s; try { s = await api.invoke("fans_status"); } catch (_) { return; }
          if (over || !probing) return;
          const p = s.probe || { results: [] };
          say.textContent = t("fans.det.step", { n: Math.min(p.index + 1, p.total || 1), total: p.total || "?" });
          const lit = p.total ? Math.round((p.index / p.total) * 48) : 0;
          [...prog.children].forEach((e, i) => { e.style.opacity = i < lit ? (0.4 + (0.6 * i) / 47).toFixed(2) : ""; });
          got.replaceChildren(...p.results.filter((r) => r[1]).map((r) => h("span", { class: "chip on", text: K.niceName(K.control(r[0]) || s.setup.controls.find((c) => c.id === r[0]) || { id: r[0], name: r[0] }) })));
          if (!p.done) return;
          clearInterval(timer); probing = false;
          // what the recorder learned (new headers, which speed sensor belongs to which) goes into the page's copy
          for (const c of s.setup.controls) { const m = K.control(c.id); if (!m) K.setup.controls.push(c); else { if (c.fan) m.fan = c.fan; m.hidden = c.hidden; } }
          // no answer is not proof of an empty header (a board that hides the speed, a fan at full speed already): the
          // recorder hides the ones it is sure about, the rest are asked about

          if (p.error) { say.textContent = t("fans.det.err", { err: p.error }); go.disabled = skip.disabled = false; return; }
          which();
        }, 700);
      }
    }
    /* 4 */
    function which() {
      at("which");
      const water = cooler.startsWith("water"), list = K.setup.controls.filter((c) => !isGpu(c) && !c.hidden);
      if (!list.length) return mode();
      const row = (c) => {
        let mine = where.get(c.id);
        if (!mine) {
          // what was said before, else the names many boards give: good first guesses
          mine = {}; const n = c.name.toLowerCase(), was = App.FansStage.parse((K.setup.layout || {})[c.id]);
          if (was.length) for (const [k, ids] of PLACES) { const m = was.filter((x) => ids.includes(x)).length; if (m) mine[k] = m; }
          else if (/pump|aio|pompa/.test(n)) mine.pump = 1; else if (/cpu/.test(n) && !water) mine.cpu = 1;
          where.set(c.id, mine);
        }
        const none = h("button", { class: "chip", text: t("fans.su.unsure"), onClick: () => { for (const k in mine) delete mine[k]; paint(); } });
        const chips = PLACES.filter(([k]) => k !== "pump" || water || mine.pump).map(([k, ids]) => h("button", { class: "chip", "data-k": k, onClick: () => { mine[k] = ((mine[k] || 0) + 1) % (ids.length + 1); if (!mine[k]) delete mine[k]; paint(); } }));
        const paint = () => { chips.forEach((b) => { const n = mine[b.dataset.k]; b.classList.toggle("on", !!n); b.textContent = t("fans.su.w." + b.dataset.k) + (n > 1 ? " ×" + n : ""); }); none.classList.toggle("on", !Object.keys(mine).length); };
        const stopB = h("button", { class: "btn ra-sm", text: t("fans.su.stop"), onClick: async () => {
          release(); pane.querySelectorAll(".fsu-row").forEach((r) => r.classList.remove("held"));
          try { await api.invoke("fans_boost", { id: c.id, pct: 0, secs: 8 }); } catch (e) { K.toast(e); return; }
          el.classList.add("held"); stopB.textContent = t("fans.wiz.stopped");
          held = setTimeout(() => { held = 0; el.classList.remove("held"); stopB.textContent = t("fans.su.stop"); }, 8000);
        } });
        const el = h("div", { class: "fsu-row" }, h("div", { class: "fsu-nm" }, h("b", { text: K.niceName(c) }), h("span", { class: "mono muted" }, h("span", { "data-rpm": c.id, text: "–" }), " rpm")), stopB, h("div", { class: "rowflex" }, chips, none));
        paint();
        return el;
      };
      pane.replaceChildren(h("h2", { text: t("fans.su.which") }), h("p", { class: "muted", text: t("fans.su.whichD") }), ...(water ? [h("div", { class: "fwarn", text: t("fans.su.pump") })] : []), h("div", { class: "fsu-rows" }, list.map(row)),
        foot(find, h("button", { class: "btn acc", text: t("fans.wiz.next"), onClick: mode })));
      K.tick();
    }
    /* 5 */
    function mode() {
      at("mode"); if (held) release();
      let pick = "normal";
      const cardsEl = h("div", { class: "fmodes" }, ["quiet", "normal", "performance"].map((m) => { const b = page.modeCard(m, () => { pick = m; paint(); }); return b; }));
      const paint = () => cardsEl.querySelectorAll(".fmode").forEach((b) => b.classList.toggle("on", b.dataset.mode === pick));
      paint();
      const done = h("button", { class: "btn acc", text: t("fans.su.done"), onClick: async () => { done.disabled = true; await save(pick); } });
      pane.replaceChildren(h("h2", { text: t("fans.ask") }), h("p", { class: "muted", text: t("fans.su.modeD") }), cardsEl, foot(where.size ? which : find, done));
    }
    async function save(pick) {
      const S = K.setup, prev = K.clone(S), old = { cooler: pref.cooler, setupDone: pref.setupDone };
      pref.cooler = cooler || "auto"; pref.setupDone = true; App.persist();
      if (askCase && tpl) try { await App.FansStage.setCase(tpl); } catch (e) { K.toast(e); }
      const used = new Set(), have = new Set(App.FansStage.buildSlots(await App.FansStage.loadCase()).map((s) => s.id));
      const was = S.layout || {}; S.layout = {};
      for (const c of S.controls) {
        const w = where.get(c.id);
        if (!w || c.hidden) { if (was[c.id] && !isGpu(c)) { S.layout[c.id] = was[c.id]; App.FansStage.parse(was[c.id]).forEach((x) => used.add(x)); } continue; }
        const ids = [];
        for (const [k, all] of PLACES) for (let n = w[k] || 0; n > 0; n--) { const id = all.find((x) => have.has(x) && !used.has(x)); if (id) { used.add(id); ids.push(id); } }
        if (ids.length) S.layout[c.id] = ids.join(",");
        // with water cooling an unknown fan may be the pump: it stays with the motherboard
        else if (cooler.startsWith("water")) c.hidden = true;
      }
      // more fans than channels: the last channel drives the rest
      for (let i = 0; i < cards; i++) { const c = gpus[Math.min(i, gpus.length - 1)]; if (c) S.layout[c.id] = [S.layout[c.id], "gpuf" + (i + 1)].filter(Boolean).join(","); }
      K.commit(); await close();
      await page.setMode(pick); page.redraw();
      App.toast(t("fans.su.saved"), "ok", { label: t("ra.undo"), run: () => { Object.assign(pref, old); App.persist(); page.adopt(prev); K.commit(); page.redraw(); } });
    }

    K.page().querySelector(".fans").append(ov);
    const gone = setInterval(() => { if (over) clearInterval(gone); else if (!ov.isConnected || App.S.view !== "fans") { clearInterval(gone); close(); } }, 1000);
    askCase ? whichCase() : cool();
  }

  App.FansSetup = { open, needed };
})();
