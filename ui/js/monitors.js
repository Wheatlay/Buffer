"use strict";
/* Monitors page: brightness, picture mode, input and off for every monitor; Advanced: everything else the monitor offers.
   The recorder talks to the monitors (ml-recorder/src/monitors.rs) and answers every `mon-` command with the whole state.
   What a setting is called comes from the open database monitors-db/; one nobody has seen working on this model says
   "untested", and after its first use the page asks whether it did what it says. */

App.Mon = (function () {
  const { h, S, api } = App;
  const GROUPS = ["picture", "game", "oled", "lights", "usb", "audio", "other"];
  // shown on the cards already, or not a setting of the picture on the desk
  const MAIN = ["10"];
  // names of the standard's codes in the user's language; the makers' own keep the names of their menus
  const OWN = { 10: "bright", 12: "contrast", 14: "colour", 60: "input", 62: "volume", 72: "gamma", 87: "sharp", "8D": "mute", DC: "mode" };
  const KEYS = { bright_up_hotkey: "Ctrl+Alt+PgUp", bright_down_hotkey: "Ctrl+Alt+PgDn", mon_mode_hotkey: "Ctrl+Alt+Home", mon_off_hotkey: "Ctrl+Alt+End" };
  /** its shortcuts: [text, setting] (also a group in Settings → Shortcuts) */
  const HOT = [["mon.keyUp", "bright_up_hotkey"], ["mon.keyDown", "bright_down_hotkey"], ["mon.keyMode", "mon_mode_hotkey"], ["mon.keyOff", "mon_off_hotkey"]];
  let page = null, st = {}, timer = 0, lost = 0, askInput = null, fullAt = 0, repaint = () => {}, asked = 0, waiting = 0, told = 0, lastKey = "";
  const probing = {};                       // "key/code": an untested setting was just used, its row asks whether it worked

  const call = async (cmd, args) => {
    const r = await api.invoke("recorder_cmd", { cmd: args ? `${cmd} ${JSON.stringify(args)}` : cmd });
    if (r && r.ok === false) throw new Error(r.error || cmd);
    return r;
  };
  const toast = (e) => App.toast(App.t("err.ui", { err: String((e && e.message) || e) }), "err");
  const pref = () => (App.P.mon ||= { level: "simple" });
  const mon = (key) => (st.monitors || []).find((m) => m.key === key);
  const of = (key, code) => mon(key)?.settings.find((s) => s.code === code);
  const pct = (s) => (s && s.now != null ? Math.round(s.now * 100 / (s.max || 100)) : 0);
  const label = (s) => (OWN[s.code] && s.common ? App.t("mon.s." + OWN[s.code]) : s.name);
  /** what a value is called: its name, On / Off for a plain switch, else its number */
  const named = (s, c) => c.name || (s.choices.length === 2 && s.choices.every((x) => !x.name && x.v < 2) ? App.t(c.v ? "mon.onV" : "mon.offV") : App.t("mon.nr", { n: c.v }));

  /** Sends a wish; the newest answer wins, and an answer never undoes a click made after it was asked for. */
  async function send(cmd, args) {
    const mine = ++asked;
    waiting++;
    try { const r = await call(cmd, args); if (mine === asked) { st = r; repaint(); } } catch (e) { toast(e); }
    waiting--;
  }
  /** one value per monitor and setting on its way; while a slider moves only the last one is sent next */
  const lanes = new Map();
  async function set(key, code, value) {
    const lane = key + "/" + code, s = of(key, code);
    if (s) s.now = value;
    if (s && !s.standard && !s.confirmed && s.tried == null && !s.long) probing[lane] = true;
    repaint();
    if (lanes.has(lane)) { lanes.set(lane, value); return; }
    lanes.set(lane, null);
    for (let v = value; v != null; v = lanes.get(lane)) { lanes.set(lane, null); await send("mon-set", { key, code, value: v }); }
    lanes.delete(lane);
  }
  /** where the linked ones would stand if the scale had no ends (the recorder counts the same way) */
  const level = {};
  let brightTo = null, brightBusy = false;
  async function bright(key, to) {
    // the linked ones move on the screen right away too, each as far as the one that is dragged
    const s = of(key, "10"), by = to - pct(s);
    for (const m of st.monitors) { const o = of(m.key, "10"); if (o && o.now != null && (m.key === key || st.link)) { const at = pct(o), l = level[m.key], from = m.key !== key && l != null && Math.max(0, Math.min(100, l)) === at ? l : at; level[m.key] = from + by; o.now = Math.round(Math.max(0, Math.min(100, from + by)) * (o.max || 100) / 100); } }
    repaint();
    brightTo = { key, value: to };
    if (brightBusy) return;
    brightBusy = true;
    while (brightTo) { const a = brightTo; brightTo = null; await send("mon-bright", a); }
    brightBusy = false;
  }

  /* ───── parts ───── */

  const range = (get, max, on, name, step = 1) => {
    const el = h("input", { type: "range", class: "rline", min: 0, max: 100, step, "aria-label": name, onInput: () => on(+el.value) });
    el.paint = () => { const v = get(), top = typeof max === "function" ? max() : max; el.disabled = !top; el.max = top || 100; if (document.activeElement !== el || !el.matches(":active")) el.value = v; el.style.setProperty("--p", v * 100 / (top || 100) + "%"); };
    return el;
  };
  /** the values as chips; `only` = which of them to show */
  const chips = (key, code, only, show) => {
    const s = of(key, code), list = s.choices.filter((c) => !only || only(c));
    // a long tail of numbers nobody has a name for stays folded
    const plain = (c) => !c.name && named(s, c) === App.t("mon.nr", { n: c.v }), tail = list.filter(plain).length, fold = !show && tail > 3 && tail < list.length;
    let open = !fold;
    const more = fold ? h("button", { class: "chip monmore", text: "+" + tail, title: App.t("mon.more"), "aria-label": App.t("mon.more"), onClick: () => { open = true; more.remove(); el.paint(); } }) : null;
    const el = h("div", { class: "monchips", role: "group", "aria-label": label(s) }, list.map((c) => h("button", { class: "chip", title: App.t("mon.renameTip"), onContextmenu: (e) => nameMenu(e, key, code, c.v), onClick: () => { if (of(key, code)?.now !== c.v) (code === "60" ? input : (k, x) => set(k, code, x.v))(key, c); } })), more);
    el.paint = () => { const now = of(key, code); if (now) [...el.children].slice(0, list.length).forEach((b, i) => { const c = now.choices.find((x) => x.v === list[i].v), on = now.now === c.v; b.textContent = named(now, c); b.classList.toggle("on", on); const num = plain(c); b.classList.toggle("blank", num && !on); b.hidden = !on && (num && !open || !!show && !show(c)); b.setAttribute("aria-pressed", on); }); };
    return el;
  };
  /** Puts a text field in the place of `el` until Enter, Esc or a click elsewhere; `save` gets the new text. */
  function rename(el, now, save, max = 24) {
    const inp = h("input", { class: "field monname", maxlength: max, spellcheck: false, placeholder: App.t("mon.namePh"), "aria-label": App.t("mon.rename"), value: now });
    let done = false;
    const end = (ok) => { if (done) return; done = true; const v = inp.value.trim(); const kept = document.activeElement === inp; inp.replaceWith(el); if (kept) el.focus?.(); if (ok && v !== now) save(v); };
    inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") end(true); if (e.key === "Escape") end(false); };
    inp.onblur = () => end(true);
    el.replaceWith(inp); inp.focus(); inp.select();
  }
  /** right click on a value: a name of the user's own, or the one it came with */
  const nameMenu = (e, key, code, v) => {
    const el = e.currentTarget, c = of(key, code)?.choices.find((x) => x.v === v), save = (name) => send("mon-name", { key, code, value: v, name });
    if (c) App.ctxMenu(e, [[App.t("mon.rename"), () => rename(el, c.name || "", save)], c.own && [App.t("mon.nameBack"), () => save("")]].filter(Boolean));
  };
  const retitle = (key, el) => rename(el, mon(key).name, (name) => send("mon-title", { key, name: name === mon(key).model ? "" : name }), 32);
  /** Another input: with a single monitor the way back would be on the picture that just went away, so it is asked before. */
  const input = (key, c) => { if (st.monitors.length === 1) { askInput = { key, value: c.v, name: named(of(key, "60"), c) }; repaint(); } else set(key, "60", c.v); };

  const off = (key, cls) => h("button", { class: "btn " + (cls || ""), text: "⏻ " + App.t("mon.off"), title: App.t("mon.offTip"), onClick: () => send("mon-off", { key }) });

  const away = (key) => {
    if (st.monitors.length < 2) return null;
    const el = h("button", { class: "btn ghost", text: App.t("mon.away"), title: App.t("mon.awayTip"), onClick: () => send("mon-away", { key }) });
    el.paint = () => { el.disabled = st.trial?.what === "away"; };
    return el;
  };
  /** Plugged in, but Windows does not use it: only a way back. */
  const idleCard = (m) => {
    let sent = 0, seen = 0;
    const b = h("button", { class: "btn acc", onClick: () => { sent = Date.now(); seen = st.refused?.n || 0; send("mon-back", { path: m.path }); el.paint(); } });
    const el = h("section", { class: "card2 moncard monidle", "aria-label": m.name }, h("div", { class: "monhd" }, screen({ rect: [0, 0, 16, 9] }), h("div", null, h("b", { text: m.name }), h("span", { class: "muted", text: App.t("mon.idle") })), h("span", { class: "sp" }),
    b));
    // it takes the monitor a few seconds; refused, it can be tried again
    el.paint = () => { const busy = Date.now() - sent < 9000 && !(st.refused?.key === m.path && st.refused.n !== seen); b.disabled = busy; b.textContent = App.t(busy ? "mon.connecting" : "mon.connect"); };
    el.paint();
    return el;
  };

  /** A monitor as it stands on the desk. */
  function screen(m) {
    const [l, t, r, b] = m.rect, tall = b - t > r - l, wide = (r - l) / (b - t) > 2;
    return h("div", { class: "monpic" + (tall ? " tall" : wide ? " wide" : ""), "aria-hidden": "true" }, h("i"), h("s"));
  }

  /** Refresh rate and HDR: Windows' settings, here because they belong to the same monitor. */
  function rate(key) {
    const list = mon(key).rates, name = (hz) => App.t("mon.hz", { n: hz });
    if (list.length > 2) {
      // slow to fast, only what the monitor has; it switches when the slider is let go, as the screen goes black for a moment each time
      const up = [...list].reverse(), num = h("b", { class: "mono monhz" });
      let wish = null, later = 0;
      const show = () => { const i = wish ?? Math.max(0, up.indexOf(mon(key)?.hz)); el.value = i; el.style.setProperty("--p", i * 100 / (up.length - 1) + "%"); num.textContent = name(up[i]); el.setAttribute("aria-valuetext", name(up[i])); };
      const el = h("input", { type: "range", class: "rline", min: 0, max: up.length - 1, step: 1, "aria-label": App.t("mon.s.hz"), onInput: () => { wish = +el.value; clearTimeout(later); show(); },
        // a moment later: the arrow keys come here with every step
        onChange: () => { clearTimeout(later); later = setTimeout(() => { const hz = up[wish ?? +el.value]; wish = null; go(hz); show(); }, 400); } });
      const row = h("div", { class: "monbr monrate" }, el, num);
      row.paint = show;
      return row;
    }
    const el = h("div", { class: "monchips", role: "group", "aria-label": App.t("mon.s.hz") }, list.map((hz) => h("button", { class: "chip", text: name(hz), onClick: () => go(hz) })));
    el.paint = () => [...el.children].forEach((b, i) => { const on = mon(key)?.hz === list[i]; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
    return el;
    function go(hz) { const m = mon(key); if (m && m.hz !== hz) { m.hz = hz; send("mon-rate", { key, value: hz }); } }
  }
  function hdr(key) {
    const el = h("button", { class: "toggle lg", role: "switch", title: App.t("mon.hdrTip"), "aria-label": "HDR", onClick: () => send("mon-hdr", { key, on: !mon(key).hdr }) });
    el.paint = () => { const on = !!mon(key)?.hdr; el.classList.toggle("on", on); el.setAttribute("aria-checked", on); };
    return el;
  }
  const line = (name, ctl) => h("div", { class: "monrow" }, h("span", { class: "lb", text: App.t("mon.s." + name) }), ctl);

  function card(m, adv) {
    const paints = [], put = (x) => { if (x) paints.push(x); return x; };
    const s = of(m.key, "10");
    const num = h("b", { class: "mono monnum" }), pic = screen(m);
    num.paint = () => { num.textContent = pct(of(m.key, "10")) + "%"; };
    const mode = m.mode && of(m.key, m.mode), inp = of(m.key, "60");
    const known = mode ? mode.choices.filter((c) => c.name).length : 0;
    // the shortcut's modes are the ones the user cares about
    const modes = known && !adv ? put(chips(m.key, m.mode, null, (c) => (mon(m.key)?.cycle || []).includes(c.v))) : null;
    const inputs = inp && inp.choices.some((c) => c.name) ? put(chips(m.key, "60", (c) => adv || c.name)) : null;
    const nm = h("b"), edit = h("button", { class: "fico", text: "✎", title: App.t("mon.rename"), "aria-label": App.t("mon.rename"), onClick: () => retitle(m.key, nm) });
    nm.paint = () => { const n = mon(m.key); if (n) { nm.textContent = n.name; nm.title = n.model === n.name ? n.name : n.name + " (" + n.model + ")"; } };
    put(nm);
    const menu = (e) => { const n = mon(m.key); App.ctxMenu(e, [[App.t("mon.rename"), () => retitle(m.key, nm)], n.name !== n.model && [App.t("mon.nameBack"), () => send("mon-title", { key: m.key, name: "" })]].filter(Boolean)); };
    const el = h("section", { class: "card2 moncard", "aria-label": m.name },
      h("div", { class: "monhd", onContextmenu: menu }, pic, h("div", null, h("div", { class: "monttl" }, nm, edit), h("span", { class: "muted", text: m.main ? App.t("mon.main") : "" })), h("div", { class: "monbtns" }, put(away(m.key)), m.off ? off(m.key) : null)),
      s && s.now != null
        ? line("bright", h("div", { class: "monbr" }, put(range(() => pct(of(m.key, "10")), 100, (v) => bright(m.key, v), App.t("mon.s.bright"), 5)), put(num)))
        : m.error === "internal" ? h("p", { class: "muted monno", text: App.t("mon.internal") })
          : h("div", { class: "monno" }, h("p", null, App.t("mon.silent"), h("span", { class: "muted", text: App.t("mon.silentTip") })), h("button", { class: "btn", text: App.t("mon.again"), onClick: () => send("mon-again") })),
      modes ? line("mode", modes) : null,
      inputs ? line("input", inputs) : null,
      m.rates.length > 1 ? line("hz", put(rate(m.key))) : null,
      m.hdr != null ? line("hdr", put(hdr(m.key))) : null);
    el.paint = () => paints.forEach((p) => p.paint());
    return el;
  }

  /** what belongs to all monitors: moving together, the shortcuts */
  function options(adv) {
    const link = st.monitors.length > 1 ? h("button", { class: "trow monlink", role: "switch", onClick: () => send("mon-config", { link: !st.link }) }, h("div", null, h("div", { class: "tt", text: App.t("mon.link") }), h("div", { class: "ds" })), h("span", { class: "toggle lg" })) : null;
    const step = adv ? App.ui.segc([[5, "5%"], [10, "10%"], [20, "20%"]], st.step, (v) => send("mon-config", { step: v })) : null;
    const stay = adv && st.monitors.length > 1 ? h("div", { class: "monchips" }, st.monitors.map((m) => h("button", { class: "chip", text: m.name, onClick: () => send("mon-stay", { key: m.key, on: !mon(m.key).stays }) }))) : null;
    const keys = h("div");
    App.RecUI.ensureLoaded().then(() => keys.append(...HOT.map(([t, k]) => App.RecUI.shortcutRow(t, t + "Tip", k)))).catch(() => {});
    const el = h("div", { class: "card2 sopts fpsopts monopts" }, link, keys, step ? App.ui.srow(App.t("mon.step"), step) : null, stay ? App.ui.srow(App.t("mon.stay"), stay) : null);
    el.paint = () => {
      if (link) { link.lastChild.classList.toggle("on", !!st.link); link.setAttribute("aria-checked", !!st.link); link.querySelector(".ds").textContent = App.t(st.link ? "mon.linkTip" : "mon.linkD"); }
      if (step) [...step.children].forEach((b, i) => b.classList.toggle("on", [5, 10, 20][i] === st.step));
      if (stay) [...stay.children].forEach((b, i) => { const on = !(st.monitors[i] || {}).stays; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
    };
    return el;
  }

  /** "keep this input?": it goes back by itself, or somebody could lose the picture for good */
  function trial() {
    const text = h("span"), done = (keep) => { const a = askInput; if (!a) return send("mon-keep", { keep }); askInput = null; el.paint(); const s = of(a.key, "60"); if (s) s.now = a.value; send("mon-set", { key: a.key, code: "60", value: a.value, keep }); };
    const yes = h("button", { class: "btn acc", onClick: () => done(true) }), no = h("button", { class: "btn", onClick: () => done(false) }), never = h("button", { class: "btn ghost", text: App.t("common.cancel"), onClick: () => { askInput = null; el.paint(); } });
    // said once, not every second
    const el = h("div", { class: "montrial", role: "status", "aria-live": "off", hidden: true }, text, h("span", { class: "sp" }), yes, no, never);
    el.paint = () => { const a = askInput; if (el.hidden && (a || st.trial)) el.setAttribute("aria-live", "polite"); else el.setAttribute("aria-live", "off"); el.hidden = !(a || st.trial); never.hidden = !a; yes.textContent = App.t(a ? "mon.switch" : "mon.keep"); no.textContent = App.t(a ? "mon.try" : "mon.back"); if (a) text.textContent = App.t("mon.askInput", { name: a.name }); else if (st.trial) text.textContent = App.t({ hz: "mon.keepHz", away: "mon.keepAway" }[st.trial.what] || "mon.keepQ", { n: st.trial.left }); };
    return el;
  }

  /* ───── Advanced ───── */

  /** Asks how a value looked, once; the answer stays on this PC unless the user shares (see `share`). */
  async function answer(key, s, works) {
    delete probing[key + "/" + s.code];
    await send("mon-tried", { key, code: s.code, works });
    if (works && st.can_share && st.share == null) share();
  }

  function row(m, code) {
    const s = of(m.key, code), paints = [], put = (x) => { paints.push(x); return x; };
    const lane = m.key + "/" + code;
    const tag = h("button", { class: "chip montag", onClick: () => { if (of(m.key, code)?.tried != null) { probing[lane] = true; repaint(); } } }), num = h("span", { class: "mono" });
    let ctl;
    if (s.long) {
      const start = s.choices.find((c) => c.v === 1);
      ctl = start ? h("div", { class: "pathrow" }, App.ui.sure(App.t("mon.start"), App.t("mon.longTip"), async (b) => { await send("mon-set", { key: m.key, code, value: 1 }); b.disabled = false; }), h("span", { class: "muted", text: App.t("mon.longS") })) : null;
    } else if (!s.choices.length) {
      ctl = h("div", { class: "pathrow" }, put(range(() => of(m.key, code)?.now || 0, () => of(m.key, code)?.max || 0, (v) => set(m.key, code, v), label(s))), num);
    } else if (s.choices.length > 24) {
      // a list this long is what the maker knows, not what this model has
      const sel = h("select", { class: "field", "aria-label": label(s), onChange: () => set(m.key, code, +sel.value) }, s.choices.map((c) => h("option", { value: c.v, text: named(s, c) })));
      sel.paint = () => { if (document.activeElement !== sel) sel.value = String(of(m.key, code)?.now ?? ""); };
      ctl = put(sel);
    } else ctl = put(chips(m.key, code));
    // a name for the value that is on now: many menus have modes no list describes
    const blank = () => { const n = of(m.key, code), c = n && n.choices.find((x) => x.v === n.now); return c || null; };
    const pen = s.choices.length > 2 && !s.long ? h("button", { class: "fico", text: "✎", title: App.t("mon.nameTip"), "aria-label": App.t("mon.nameTip"), onClick: () => {
      const c = blank(); if (!c) return;
      rename(pen, c.name || "", (name) => send("mon-name", { key: m.key, code, value: c.v, name }));
    } }) : null;
    const ask = h("div", { class: "monask", hidden: true }, h("span", { text: App.t("mon.did", { name: label(s) }) }),
      h("button", { class: "btn sm", text: App.t("mon.yes"), onClick: () => answer(m.key, s, true) }), h("button", { class: "btn sm", text: App.t("mon.no"), onClick: () => answer(m.key, s, false) }), h("button", { class: "btn sm ghost", text: App.t("mon.unsure"), onClick: () => answer(m.key, s, null) }));
    // which modes the shortcut goes through
    const cyc = code === m.mode ? h("div", { class: "monrow" }, h("span", { class: "lb", text: App.t("mon.cycle"), title: App.t("mon.cycleTip") }), h("div", { class: "monchips" }, s.choices.map((c) => h("button", { class: "chip", onClick: () => {
      const now = mon(m.key).cycle, values = now.includes(c.v) ? now.filter((v) => v !== c.v) : [...now, c.v];
      if (values.length) send("mon-cycle", { key: m.key, values });
    } })))) : null;
    const el = h("div", { class: "monset" }, h("div", { class: "hd" }, h("b", { text: label(s) }), tag, h("span", { class: "sp" }), pen), ctl, ask, cyc);
    el.paint = () => {
      const n = of(m.key, code);
      if (!n) return;
      paints.forEach((p) => p.paint());
      num.textContent = n.now == null ? "–" : n.max === 100 ? n.now + "%" : String(n.now);
      el.hidden = n.now == null && mon(m.key).full;           // listed, but it does not answer
      // the standard is the same everywhere; only a maker's own code can be something else than it is called
      tag.hidden = n.standard || n.confirmed;
      tag.textContent = n.tried === true ? App.t("mon.works") : n.tried === false ? App.t("mon.worksNot") : App.t("mon.untested");
      tag.classList.toggle("on", n.tried === true); tag.title = App.t(n.tried == null ? "mon.untestedTip" : "mon.triedTip");
      ask.hidden = !probing[m.key + "/" + code];
      if (pen) pen.disabled = !blank();
      if (cyc) [...cyc.lastChild.children].forEach((b, i) => { const c = n.choices[i], on = mon(m.key).cycle.includes(c.v); b.hidden = !c.name && !on; b.textContent = (on ? "✓ " : "") + named(n, c); b.classList.toggle("ticked", on); b.setAttribute("aria-pressed", on); });
    };
    return el;
  }

  function advanced() {
    const m = mon(pref().key) || st.monitors[0];
    const pick = st.monitors.length > 1 ? App.ui.segc(st.monitors.map((x) => [x.key, x.name]), m.key, (k) => { pref().key = k; App.persist(); draw(); }) : null;
    const paints = [], put = (x) => { paints.push(x); return x; };
    const cards = GROUPS.map((g) => {
      const list = m.settings.filter((s) => s.group === g && s.code !== "D6" && s.code !== "60" && !MAIN.includes(s.code)).sort((a, b) => (b.code === m.mode) - (a.code === m.mode));
      return list.length ? h("section", { class: "card2 mongrp" }, h("div", { class: "cap", text: App.t("mon.g." + g) }), list.map((s) => put(row(m, s.code)))) : null;
    }).filter(Boolean);
    const twins = st.monitors.filter((x) => x.pnp === m.pnp).length > 1, reading = h("p", { class: "muted", role: "status", text: App.t("mon.reading") }), cols = h("div", { class: "moncols" }, cards);
    const el = h("div", { class: "monadv" }, pick ? h("div", { class: "phead2" }, pick) : null, h("div", { class: "moncards" }, put(card(m, true)), (st.idle || []).map((x) => put(idleCard(x)))),
      m.deep || m.error ? null : h("p", { class: "muted", text: App.t(twins ? "mon.twins" : "mon.shallow"), title: twins ? "" : App.t("mon.shallowTip") }),
      m.error ? null : reading, cols, put(options(true)));
    el.paint = () => {
      const full = mon(m.key)?.full;
      // read when it is opened, and again after "Look again" or another start of the monitor
      if (!full && !m.error && Date.now() - fullAt > 3000) { fullAt = Date.now(); send("mon-full", { key: m.key }); }
      reading.hidden = cols.hidden = false; reading.hidden = !!full; cols.classList.toggle("busy", !full);
      paints.forEach((p) => p.paint());
    };
    return el;
  }

  /* ───── sharing what works ───── */

  /** The one question about sharing, over the whole window. Nothing is sent before a yes; ⋯ changes it later. */
  function share() {
    const close = () => { document.removeEventListener("keydown", esc); ov.remove(); };
    const esc = (e) => { if (e.key === "Escape") close(); };
    const say = async (on) => { close(); await send("mon-share", { on }); if (on) App.toast(App.t("mon.shared"), "ok"); };
    const ov = h("div", { class: "wz monshare", role: "dialog", "aria-modal": "true", "aria-label": App.t("mon.shareQ") }, h("div", { class: "wzcard" }, h("div", { class: "monsharebody" },
      h("h2", { text: App.t("mon.shareQ") }), h("p", { text: App.t("mon.shareD") }),
      h("div", { class: "monwhat" }, h("div", null, h("b", { text: App.t("mon.sent") }), h("span", { class: "muted", text: App.t("mon.sentD") })), h("div", null, h("b", { text: App.t("mon.notSent") }), h("span", { class: "muted", text: App.t("mon.notSentD") }))),
      h("div", { class: "between" }, h("button", { class: "btn ghost", text: App.t("mon.shareNo"), onClick: () => say(false) }), h("button", { class: "btn acc", text: App.t("mon.shareYes"), onClick: () => say(true) })))));
    document.addEventListener("keydown", esc);
    document.body.append(ov);
    ov.querySelector(".btn.acc").focus();
  }

  /* ───── page ───── */

  /** what the page is built from: monitors, where they stand, and whether each answers */
  const shape = () => (st.monitors || []).map((m) => m.key + (pref().level === "adv" ? m.name : "") + m.rect + m.error + (of(m.key, "10")?.now != null) + m.rates + (m.hdr != null)).join() + (st.idle || []).map((m) => m.path + m.name) + st.ready;

  function draw() {
    const adv = pref().level === "adv", list = st.monitors || [];
    lastKey = shape();
    const menu = () => [[App.t("mon.again"), () => send("mon-again")], st.can_share && [App.t(st.share ? "mon.shareStop" : "mon.shareStart"), () => (st.share ? send("mon-share", { on: false }) : share())], "-", [App.t("mon.offAll"), turnOff]].filter(Boolean);
    const head = h("div", { class: "eqhead" }, h("h1", { text: App.t("nav.mon") }), App.ui.segc([["simple", App.t("rgb.simple")], ["adv", App.t("rgb.advanced")]], pref().level, (v) => { pref().level = v; App.persist(); draw(); }), h("span", { class: "sp" }),
      h("button", { class: "fico fmore", text: "⋯", title: App.t("fans.more"), "aria-label": App.t("fans.more"), onClick: (e) => App.ctxMenu(e, menu()) }));
    let parts, body;
    if (!st.ready) { parts = []; body = [App.emptyState(App.t("mon.looking"), App.t("mon.lookingD"))]; }
    else if (!list.length) { parts = []; body = [App.emptyState(App.t("mon.none"), App.t("mon.noneD"), App.t("mon.again"), () => send("mon-again"))]; }
    else if (adv) { parts = [trial(), advanced()]; body = parts; }
    else {
      const cards = list.map((m) => card(m)), idle = (st.idle || []).map(idleCard), opts = options(false), t = trial();
      parts = [t, ...cards, ...idle, opts];
      body = [t, h("div", { class: "moncards" }, cards, idle), opts];
    }
    page.replaceChildren(h("div", { class: "fans simple" }, head, h("div", { class: "fbody" }, h("div", { class: "fsimple2" + (adv ? " fpsadv" : "") }, body))));
    repaint = () => {
      const now = shape();
      if (now !== lastKey) return draw();                    // a monitor came or went
      parts.forEach((p) => p.paint());
      const no = st.refused ? st.refused.n : 0;
      if (no && no !== told) { delete probing[st.refused.key + "/" + st.refused.code]; const s = of(st.refused.key, st.refused.code); App.toast(st.refused.code === "back" ? App.t("mon.refusedBack", { name: (st.idle || []).find((x) => x.path === st.refused.key)?.name || "" }) : st.refused.code === "away" ? App.t("mon.refusedWin", { name: App.t("mon.away") }) : st.refused.code === "hz" || st.refused.code === "hdr" ? App.t("mon.refusedWin", { name: App.t("mon.s." + st.refused.code) }) : App.t("mon.refused", { name: s ? label(s) : "" }), "err"); }
      if (told !== no) { told = no; parts.forEach((p) => p.paint()); }
    };
    repaint();
  }

  async function poll() {
    if (S.view !== "mon") return stop();
    const before = asked;
    try {
      const n = await call("mon-get");
      lost = 0;
      if (S.view !== "mon" || waiting || before !== asked) return;
      st = n;
      if (!st.enabled) return render();
      repaint();
    } catch { if (++lost > 4 && S.view === "mon") { lost = 0; render(); } /* a restart takes a few seconds; after that the page says so */ }
  }
  function start() { stop(); timer = setInterval(poll, 1000); }
  function stop() { clearInterval(timer); timer = 0; }

  async function turnOff() { await send("mon-config", { enabled: false }); App.toast(App.t("mon.offDone"), "ok"); if (S.view === "mon") render(); }
  async function turnOn() {
    await call("mon-config", { enabled: true });
    await App.RecUI.ensureLoaded();
    const c = App.RecUI.cfg(), used = Object.entries(c).filter(([k]) => k.endsWith("hotkey")).flatMap(([, v]) => String(v).toLowerCase().split(",").map((x) => x.trim()));
    // only when the module has none yet, and none that something else in Buffer uses
    if (Object.keys(KEYS).every((k) => !c[k])) await App.RecUI.save(Object.fromEntries(Object.entries(KEYS).filter(([, v]) => !used.includes(v.toLowerCase()))));
  }

  async function render() {
    page = App.$("#v-mon");
    try { st = await call("mon-get"); } catch {
      if (S.view !== "mon") return;
      stop();
      page.replaceChildren(App.emptyState(App.t("st.off"), App.t("mon.noRecD"), App.t("st.start"), async (e) => {
        e.currentTarget.disabled = true;
        try { await api.invoke("recorder_launch"); } catch (err) { toast(err); }
        for (let i = 0; i < 10 && S.view === "mon"; i++) { await new Promise((r) => setTimeout(r, 1000)); if (await call("mon-get").catch(() => null)) break; }
        if (S.view === "mon") render();
      }));
      return;
    }
    if (S.view !== "mon") return;
    // what was refused before the page was opened is old news
    told = st.refused?.n || 0; askInput = null; fullAt = 0;
    if (!st.enabled) {
      stop();
      page.replaceChildren(App.emptyState(App.t("mon.gate"), App.t("mon.gateD"), App.t("fps.on"), async (e) => { e.currentTarget.disabled = true; try { await turnOn(); } catch (err) { toast(err); } render(); }));
      return;
    }
    draw();
    start();
  }

  return { render, leave: stop, KEYS: HOT };
})();
