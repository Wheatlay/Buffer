"use strict";
/* OC page, the Simple view: what the card should be good at, and the search that finds it out on this very card.
   Every step is only a trial of the recorder (20 s, renewed while the search runs), so whatever goes wrong ends in what was
   set before. The search raises the clock per voltage step by step under full load, compares the card's results, and stops at the
   first mistake; what it keeps is two steps below that and has to pass a longer run. Too much offset on the graphics memory
   shows as less speed, not as mistakes, so there the speed decides. */

(function () {
  const { h, api } = App, STEP = 15, SAFETY = 30;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const GOALS = ["quiet", "same", "max"];

  /** What the search turns until the card makes a mistake, by what the card has: an NVIDIA card more clock at the same voltage, an AMD one less
      voltage at the same clock, an Intel one its clock offset. `make(off, cap, goal, mem)` = the settings for "off" steps of it. */
  function lever(K) {
    const g = K.st().info.gpu;
    if (!g) return null;
    if (!g.knobs) return g.core[1] > 0 ? { step: 30, from: 45, top: Math.min(240, g.core[1]), max: 240, tag: (off) => `+${off}`, unit: " MHz", clock: true, make: (core, cap, goal, mem = 0) => K.tidy({ gpu: { core, mem, cap, power: goal === "max" && g.power[2] > g.power[1] ? g.power[2] : null } }) } : null;
    const of = (k) => g.knobs.find((x) => x.k === k), volt = of("volt"), clock = of("clock"), power = of("power"), offset = clock && clock.lo <= 0 && clock.own === 0, down = volt && volt.lo < volt.own;
    if (!down && !(offset && clock.hi > 0)) return null;
    const q = down ? volt : clock, grid = (v) => Math.max(1, Math.round(v / q.step)) * q.step, step = grid(down ? 15 : 25), top = down ? Math.min(q.own - q.lo, 200) : q.hi;
    return { step, from: Math.min(step * 2, top), top, max: top, tag: (off) => (down ? "−" : "+") + off, unit: " " + q.unit, clock: false, make: (off, cap, goal) => {
      const set = off ? { [q.k]: down ? q.own - off : off } : {}, most = power && power.own;
      // cooler: a tenth less clock where the card has a highest one, else less power
      if (goal === "quiet") { if (clock && !offset) set.clock = Math.max(clock.lo, Math.round(clock.own * 0.9 / clock.step) * clock.step); else if (power) set.power = power.unit === "%" && most === 0 ? Math.max(power.lo, -15) : Math.max(power.lo, Math.round(most * 0.82)); }
      if (goal === "max" && power && power.hi > most) set.power = power.hi;
      return K.tidy({ gpu: { set } });
    } };
  }

  /* ───── the load ───── */

  /** The card works the same pictures out again and again and compares them; `mode` = "core" (arithmetic) or "mem" (reads all over
      a large picture). Runs in a worker, away from the page, and is turned into text: it must not use anything from outside. */
  function work(mode) {
    // large enough that a fast card is never done before the next picture comes (an RTX 3090 was 77 % busy with 1024)
    const MAX = 3072, gl = new OffscreenCanvas(16, 16).getContext("webgl2", { powerPreference: "high-performance", antialias: false });
    if (!gl) return postMessage({ none: 1 });
    const V = "#version 300 es\nvoid main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0,1);}", F = "#version 300 es\nprecision highp float;precision highp int;precision highp sampler2D;uniform float s;uniform sampler2D t;out vec4 o;void main(){";
    const program = (body) => {
      const p = gl.createProgram(); [[gl.VERTEX_SHADER, V], [gl.FRAGMENT_SHADER, F + body + "}"]].forEach(([type, code]) => { const x = gl.createShader(type); gl.shaderSource(x, code); gl.compileShader(x); gl.attachShader(p, x); });
      gl.linkProgram(p); gl.useProgram(p); return p;
    };
    const target = (size) => {
      const tx = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tx); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, size, size);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tx, 0);
      return tx;
    };
    let big = null;
    if (mode === "mem") {
      big = target(8192); program("uvec2 q=uvec2(gl_FragCoord.xy);uint x=q.x*1664525u+q.y*1013904223u;x^=x>>15;x*=2246822519u;x^=x>>13;o=vec4(uvec4(x,x>>8,x>>16,x>>24)&255u)/255.;");
      gl.viewport(0, 0, 8192, 8192); gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    const p = program(mode === "mem"
      ? "uvec2 q=uvec2(gl_FragCoord.xy);uint x=q.x*747796405u+q.y*2891336453u+uint(s*50.)*277803737u;vec4 a=vec4(0);for(int i=0;i<48;i++){x=x*1664525u+1013904223u;uint y=(x^(x>>16))*2246822519u;a+=texelFetch(t,ivec2(y&8191u,(y>>13)&8191u),0);}o=fract(a*3.7);"
      : "vec4 a=vec4(gl_FragCoord.xy*.37,1.3,.7)*.001+s;for(int i=0;i<400;i++){a=sin(a*1.7+a.yzwx*2.3+float(i)*.01)*1.1+a.zwxy*.3;a=a*(a.wxyz*.5+.5)+a*.1;}o=fract(a*7.);");
    target(MAX); if (big) gl.bindTexture(gl.TEXTURE_2D, big);
    const u = gl.getUniformLocation(p, "s"), ch = new MessageChannel(), px = new Uint8Array(64 * 64 * 4), want = {}, pack = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack); gl.bufferData(gl.PIXEL_PACK_BUFFER, px.length, gl.STREAM_READ);
    const done = (s) => { const w = gl.clientWaitSync(s, 0, 0); if (w !== gl.ALREADY_SIGNALED && w !== gl.CONDITION_SATISFIED) return false; gl.deleteSync(s); return true; };
    let look = null, side = 256, flying = [], n = 0, bad = 0, checks = 0, made = 0, stop = false, told = 0, last = 0;
    self.onmessage = () => { stop = true; };
    const pump = () => {
      if (stop) { gl.getExtension("WEBGL_lose_context")?.loseContext(); return; }
      if (gl.isContextLost()) return postMessage({ lost: 1 });
      flying = flying.filter((f) => {
        if (!done(f.sync)) return true;
        made += f.side * f.side / 1e6;
        const ms = (performance.now() - f.at) / 2;
        if (ms < 20 && side < MAX) side = Math.min(MAX, Math.round(side * 1.15)); else if (ms > 32 && side > 64) side = Math.round(side * 0.85);
        return false;
      });
      if (look && done(look.sync)) {
        const { seed } = look; look = null;
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
        if (gl.isContextLost()) return postMessage({ lost: 1 });
        let x = 0; for (let i = 0; i < px.length; i++) x = (Math.imul(x, 31) + px[i]) | 0;
        if (want[seed] === undefined) want[seed] = x; else { checks++; if (want[seed] !== x) bad++; }
      }
      while (flying.length < 3) {
        const seed = ++n % 5;
        gl.viewport(0, 0, side, side); gl.uniform1f(u, seed / 5); gl.drawArrays(gl.TRIANGLES, 0, 3);
        flying.push({ sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), at: performance.now(), side }); gl.flush();
        // a corner of the picture does not depend on how large the whole is. It is fetched when it is ready, so the card does not wait
        if (!look && n % 7 === 0) { gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, 0); look = { seed, sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) }; gl.flush(); }
      }
      if (performance.now() - told > 250) { told = performance.now(); postMessage({ checks, bad, made, t: told }); }
      ch.port2.postMessage(0);
    };
    ch.port1.onmessage = () => { const t = performance.now(); if (t - last < 1) setTimeout(pump, 1); else pump(); last = t; };
    pump();
  }

  /** starts the load; `on` gets its messages ({checks, bad, made, t} | {lost} | {none}) */
  App.TuneLoad = (mode, on) => {
    const url = URL.createObjectURL(new Blob([`(${work})(${JSON.stringify(mode)})`], { type: "text/javascript" })), w = new Worker(url);
    URL.revokeObjectURL(url); w.onmessage = (e) => on(e.data);
    return { end() { w.onmessage = null; w.postMessage("stop"); setTimeout(() => w.terminate(), 500); } };
  };

  /* ───── the search ───── */

  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0), snap = (v, s = STEP) => Math.round(v / s) * s;
  let run = null;

  /** `K` = what tune.js lends: { st(), call, refresh(), repaint(), tidy } ; opt.top = highest offset to try, opt.quick = short steps (tests) */
  async function search(K, goal, opt = {}) {
    const me = run = { goal, phase: "base", pct: 0, at: 0, steps: [], base: null, stop: false, over: false, why: "" };
    let load = null, mode = "", msg = {}, sent = 0;
    const g = K.st().info.gpu, lv = lever(K), SAFE = lv.clock ? SAFETY : lv.step * 2, unit = opt.quick || 1000, HOT = g.vendor === "amd" ? 108 : 100;
    if (g.waiver && !K.agreed({ gpu: { set: { any: 1 } } }) && !(await K.agree())) { me.over = true; return K.repaint(); }
    const drop = () => { if (load) load.end(); load = null; mode = ""; };
    const guard = async (tune, off) => {
      // written down first: a PC that freezes now knows at the next start how far it was
      App.P.tune.search = { goal, at: off, good: me.good || 0, cap: me.cap || null }; await api.invoke("save_state", { state: App.P }).catch(() => {});
      await K.call("tune-try", { tune, search: true }); sent = performance.now();
    };
    /** sets `tune`, loads the card for `secs` and tells how it went */
    const hold = async (tune, off, secs, kind = "core") => {
      me.at = off;
      await guard(tune, off);
      if (mode !== kind) { drop(); msg = {}; mode = kind; load = App.TuneLoad(kind, (m) => { msg = m.lost || m.none ? { ...msg, ...m } : m; }); await wait(1.5 * unit); }
      await wait(0.8 * unit);
      const seen = [], t0 = performance.now(), from = { ...msg };
      while (performance.now() - t0 < secs * unit) {
        await wait(0.5 * unit);
        if (me.stop) throw new Error("stop");
        if (msg.none) throw new Error("none");
        if (performance.now() - sent > 9000) { await K.call("tune-try", { tune, search: true }); sent = performance.now(); }
        await K.refresh();
        const l = (K.st().live || {}).gpu || {};
        if (msg.lost || K.st().held || K.st().trial == null) { drop(); return { ok: false, why: "lost" }; }
        if ((msg.bad || 0) > 0) { drop(); return { ok: false, why: "bad" }; }
        if ((l.hot || l.temp || 0) >= HOT || (l.vram || 0) >= 104) return { ok: false, why: "heat" };
        seen.push(l); me.live = l; K.repaint();
      }
      const half = seen.slice(Math.floor(seen.length / 2)), avg = (k) => mean(half.map((x) => x[k]).filter((x) => x != null));
      const rate = msg.t > (from.t || 0) ? (msg.made - (from.made || 0)) / (msg.t - (from.t || 0)) * 1000 : 0;
      return { ok: true, rate, w: avg("w"), mhz: avg("mhz"), mv: avg("mv"), hot: Math.max(...seen.map((x) => x.hot || x.temp || 0)), fan: avg("fan") };
    };
    const show = (phase, pct) => { me.phase = phase; me.pct = pct; K.repaint(); };
    try {
      const make = (off, mem = 0) => lv.make(off, me.cap || null, goal, mem);
      show("base", 2);
      // warm first, so the comparison is fair
      const base = me.base = await hold(K.tidy({}), 0, 15);
      if (!base.ok) throw new Error(base.why === "heat" ? "heat" : "stock");
      // stock runs into its power limit: what it really holds is the clock to beat
      me.cap = goal === "max" || !lv.clock ? null : snap(base.mhz * (goal === "quiet" ? 0.9 : 1));
      const top = Math.min(opt.top || lv.max, lv.top), from = opt.from || lv.from;
      let good = opt.from ? opt.from - lv.step : 0, end = "";
      if (!opt.verify) for (let off = from; off <= top; off += lv.step) {
        show("core", 8 + 52 * (off - lv.from) / Math.max(1, top - lv.from));
        const r = await hold(make(off), off, 7);
        me.steps.push({ off, ...r }); K.repaint();
        if (!r.ok) { end = r.why; if (r.why !== "heat") await wait(3 * unit); break; }
        good = me.good = off;
      } else good = opt.verify + SAFE;
      let core = Math.max(0, snap(good - SAFE, lv.clock ? STEP : lv.step)), mem = 0;
      if (goal === "max" && end !== "heat" && g.memory && g.memory[1] > 0 && !opt.verify) {
        const first = await hold(make(core), core, 7, "mem");
        let best = first.ok ? first.rate : Infinity, worse = 0;
        for (let m = 200; first.ok && m <= Math.min(opt.mem || 2000, g.memory[1]) && worse < 2; m += 200) {
          show("mem", 60 + 18 * m / 2000);
          const r = await hold(make(core, m), core, 6, "mem");
          me.steps.push({ mem: m / 2, ...r });
          if (!r.ok) { if (r.why !== "heat") await wait(3 * unit); break; }
          if (r.rate > best * 1.004) { best = r.rate; mem = m; worse = 0; } else worse++;
        }
        mem = Math.max(0, mem - 200);
      }
      let last = null;
      for (let i = 0; i < 4; i++) {
        show("check", 80 + i * 4);
        last = await hold(make(core, mem), core, 25);
        if (last.ok || last.why === "heat" || !core) break;
        core = Math.max(0, core - SAFE); mem = Math.round(mem / 2); await wait(3 * unit);
      }
      if (!last.ok) throw new Error(last.why);
      const old = K.st().profiles.find((p) => p.made && p.made.goal === goal), name = old ? old.name : freeName(K, App.t("oc.g." + goal));
      const cut = (r) => Object.fromEntries(["rate", "w", "mhz", "mv", "hot", "fan"].map((k) => [k, Math.round(r[k] * 10) / 10]));
      await K.call("tune-keep", "false");
      await K.call("tune-store", { name, tune: make(core, mem), made: { goal, at: Date.now(), base: cut(base), got: cut(last), good, end } });
      me.why = "done";
    } catch (e) { me.why = String(e.message || e); await K.call("tune-keep", "false").catch(() => {}); }
    drop();
    delete App.P.tune.search; App.persist();
    me.over = true; await K.refresh(); K.repaint();
  }
  const freeName = (K, n) => { let name = n, i = 2; while (K.st().profiles.some((p) => p.name === name)) name = n + " " + i++; return name; };

  /* ───── the view ───── */

  const pctOf = (a, b) => (b ? Math.round((a / b - 1) * 100) : 0), sign = (v, u) => (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v) + u;

  /** the card's own curve and what the goal makes of it, small */
  function mini(K, goal) {
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"), b = (K.st().info.gpu.curve || []).filter((p) => p[0] >= 650);
    svg.setAttribute("viewBox", "0 0 200 86"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", "ocmini");
    if (b.length < 2) return svg;
    const lo = b[0][1], hi = b[b.length - 1][1] + 230, x = (i) => 6 + 188 * i / (b.length - 1), y = (v) => 80 - 74 * (v - lo) / (hi - lo);
    const p = K.st().profiles.find((q) => q.made && q.made.goal === goal), t = p ? K.tidy(p.tune).gpu : null, cap = t && t.cap;
    if (goal && !t) return svg;               // nothing measured, nothing drawn: the shape would only be a guess
    const line = (f, c) => { const e = document.createElementNS(NS, "path"); e.setAttribute("d", b.map((q, i) => (i ? "L" : "M") + x(i).toFixed(1) + " " + y(f(q)).toFixed(1)).join("")); e.setAttribute("class", c); svg.append(e); };
    line((q) => q[1], goal ? "own" : "mine");
    if (goal) line((q) => Math.min(cap || 9999, q[1] + t.core), "mine");
    return svg;
  }

  function card(K, goal) {
    const title = h("b", { text: App.t(goal ? "oc.g." + goal : "tune.stock") }), text = h("span"), tag = h("div", { class: "octags" });
    const el = h("button", { class: "fmode occard" + (goal ? "" : " first"), "data-goal": goal || "stock", role: "radio", onClick: () => {
      if (run && !run.over) return;
      const p = goal && K.st().profiles.find((q) => q.made && q.made.goal === goal);
      if (!goal) K.apply(K.tidy({}), null); else if (p) { K.apply(p.tune, p.name); K.pick(goal); } else K.pick(goal);
    } }, h("div", { class: "ochead" }, App.icon(goal || "stock", 34), mini(K, goal)), title, tag, text);
    let was = "";
    el.paint = () => {
      const p = goal && K.st().profiles.find((q) => q.made && q.made.goal === goal), kept = K.tidy(K.st().kept || {}), on = goal ? !!p && K.st().active === p.name : JSON.stringify(kept) === JSON.stringify(K.tidy({}));
      el.classList.toggle("on", on); el.setAttribute("aria-checked", on); el.classList.toggle("picked", K.picked() === goal && !!goal && !on);
      const m = p && p.made, sig = JSON.stringify([m, p && p.tune]);
      if (sig === was) return;
      was = sig;
      text.textContent = App.t(goal ? "oc.g." + goal + "D" : "tune.stockTip");
      tag.replaceChildren(...(m ? [[pctOf(m.got.rate, m.base.rate), "%", App.t("oc.speed")], [Math.round(m.got.w) - Math.round(m.base.w), " W", ""], [Math.round(m.got.hot) - Math.round(m.base.hot), " °C", ""]].map(([v, u, w]) => h("span", { class: "mono", text: sign(v, u) + (w ? " " + w : "") })) : goal ? [h("span", { class: "chip hot", text: App.t("oc.find", { n: goal === "max" ? 4 : 2 }) })] : []));
      tag.title = m ? App.t("oc.measured", { d: App.date(m.at / 1000) }) : "";
      if (m) el.firstChild.replaceChild(mini(K, goal), el.firstChild.lastChild);
    };
    return el;
  }

  /** what it changed: one large number each, before and after in small */
  function compare(m) {
    const tile = (label, icon, big, small, good) => h("div", { class: "ocnum" + (good ? " good" : "") }, h("span", { class: "oclb" }, App.icon(icon, 18), label), h("b", { class: "mono", text: big }), h("span", { class: "muted", text: small }));
    const num = (label, icon, k, unit) => { const a = Math.round(m.base[k]), b = Math.round(m.got[k]); return tile(label, icon, sign(b - a, " " + unit), `${a} → ${b} ${unit}`, b < a); }, pc = pctOf(m.got.rate, m.base.rate);
    return h("div", { class: "ocnums" }, tile(App.t("oc.speed"), "fps", sign(pc, "%"), `${Math.round(m.base.mhz)} → ${Math.round(m.got.mhz)} MHz`, pc > 0), num(App.t("tune.power"), "power", "w", "W"), num(App.t("tune.hot"), "temp", "hot", "°C"), num(App.t("tune.volt"), "volt", "mv", "mV"));
  }

  /** the panel under the cards: start, progress, result */
  function panel(K) {
    const el = h("section", { class: "card2 ocpanel" });
    let was = "", bar = [], num = null, steps = null;
    el.paint = () => {
      const s = App.P.tune.search, busy = run && !run.over, goal = busy ? run.goal : K.picked(), p = goal && K.st().profiles.find((q) => q.made && q.made.goal === goal);
      const sig = busy ? "run" + run.phase : JSON.stringify([s && !busy ? s : null, goal, p && p.made.at, p && K.st().active === p.name, run && run.why]);
      el.hidden = !busy && !s && !goal;
      if (sig !== was) {
        was = sig; bar = []; num = steps = null;
        if (busy) {
          bar = Array.from({ length: 40 }, () => h("i")); num = h("span", { class: "mono" }); steps = h("div", { class: "ocsteps" });
          el.replaceChildren(h("div", { class: "hd" }, h("b", { text: App.t("oc.p." + run.phase) }), num, h("span", { class: "sp" }), h("button", { class: "btn", text: App.t("tune.stop"), onClick: () => { run.stop = true; } })), h("div", { class: "tscan" }, bar), steps, h("p", { class: "muted", text: App.t("oc.leave") }));
        } else if (s) {
          const lv = lever(K) || { step: 30, clock: true, tag: (n) => "+" + n, unit: " MHz" }, from = Math.max(0, snap(s.at - 2 * (lv.clock ? SAFETY : lv.step), lv.clock ? STEP : lv.step));
          el.replaceChildren(h("div", { class: "hd" }, h("b", { text: App.t("oc.broke", { n: lv.tag(s.at) + lv.unit }) })), h("p", { class: "muted", text: App.t("oc.brokeD", { n: lv.tag(from) + lv.unit }) }), h("div", { class: "tgo" }, h("button", { class: "btn acc", text: App.t("oc.goOn"), onClick: () => { K.pick(s.goal); search(K, s.goal, { verify: from || (lv.clock ? 15 : lv.step) }); } }), h("button", { class: "btn ghost", text: App.t("oc.forget"), onClick: () => { delete App.P.tune.search; App.persist(); K.repaint(); } })));
        } else if (p) {
          const on = K.st().active === p.name;
          el.replaceChildren(h("div", { class: "hd" }, h("b", { text: App.t("oc.found", { name: p.name }) }), h("span", { class: "muted", text: K.about(p.tune) }), h("span", { class: "sp" }), on ? h("span", { class: "chip on", text: App.t("oc.inUse") }) : h("button", { class: "btn acc", text: App.t("oc.use"), onClick: () => K.apply(p.tune, p.name) }), h("button", { class: "btn", text: App.t("oc.again"), onClick: () => search(K, goal) })), compare(p.made), h("p", { class: "muted", text: App.t("oc.games") }));
        } else if (goal) {
          const bad = run && run.goal === goal && !["done", "stop", ""].includes(run.why);
          el.replaceChildren(h("div", { class: "hd" }, h("b", { text: App.t("oc.ask", { name: App.t("oc.g." + goal) }) }), h("span", { class: "sp" }), h("button", { class: "btn acc", text: App.t("oc.start"), onClick: () => search(K, goal) })), h("p", { class: "muted", text: App.t(lever(K).clock ? "oc.how" : "oc.howV") }), bad ? h("p", { class: "tbad", text: App.t(["heat", "lost", "none", "bad", "stock"].includes(run.why) ? "oc.f." + run.why : "oc.f.none") }) : "");
        }
      }
      if (busy && num) {
        bar.forEach((x, i) => { x.style.opacity = i / 40 < run.pct / 100 ? 0.4 + 0.6 * i / 40 : 0.1; });
        num.textContent = run.phase === "base" ? "" : (run.phase === "mem" ? "" : lever(K).tag(run.at) + lever(K).unit);      // the rest is in the tiles below
        if (steps.children.length !== run.steps.length) steps.replaceChildren(...run.steps.map((x) => h("span", { class: "chip mono" + (x.ok ? " on" : " warn"), text: (x.ok ? "✓ " : "× ") + (x.mem ? "VRAM +" + x.mem : lever(K).tag(x.off)) })));
      }
    };
    return el;
  }

  App.TuneAuto = {
    can: (K) => !!lever(K), busy: () => !!run && !run.over, stop: () => { if (run) run.stop = true; }, search, GOALS,
    view(K) {
      const cards = [null, ...GOALS].map((g) => card(K, g)), p = panel(K), own = K.profiles(), row = h("div", { class: "fmodes occards", role: "radiogroup", "aria-label": App.t("oc.q") }, cards[0], h("i", { class: "ocsep", "aria-hidden": "true" }), cards.slice(1));
      return [[h("div", { class: "fs-ask" }, h("h2", { text: App.t("oc.q") }), h("p", { class: "muted fs-say", text: App.t("oc.qD") })), row, p, own], [...cards, own, p]];
    },
  };
})();
