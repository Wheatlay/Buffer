"use strict";
/* Fans: "Fit the modes to this PC", the guided microphone tuning (recorder: crates/ml-recorder/src/fans/tune.rs).
   Written for someone who has never done anything like it: every step says what to do, shows it in a picture and reacts to
   what the microphone hears (it was heard, it is quiet, something disturbed the measurement).
   1 prepare → 2 microphone check → 3 measuring in silence → 4 cooling under load → 5 what was found.
   The load is made here, in the page (web workers for the processor, WebGL for the graphics card), so it ends with the window. */

(function () {
  const { h, api } = App;
  const t = (k, v) => App.t(k, v);

  /* ───── pictures (line drawings in the theme's colours; lime = the thing to do, red = don't) ───── */

  const svg = (w, hh, body) => `<svg viewBox="0 0 ${w} ${hh}" aria-hidden="true" class="ftp">${body}</svg>`;
  const mic = (x, y, c = "a") => `<g transform="translate(${x} ${y})" class="${c}"><rect x="-5" y="-12" width="10" height="17" rx="5"/><path d="M-9 -1a9 9 0 0 0 18 0M0 8v6M-6 14h12"/></g>`;
  const micSvg = svg(56, 56, mic(28, 26) + '<path class="w" d="M12 18a18 18 0 0 0 0 18M44 18a18 18 0 0 1 0 18"/>');
  const cross = (x, y) => `<g transform="translate(${x} ${y})" class="x"><circle r="9"/><path d="M-4 -4 4 4M4 -4-4 4"/></g>`;
  const tick = (x, y) => `<g transform="translate(${x} ${y})" class="ok"><circle r="9"/><path d="M-4 0-1 4 5-4"/></g>`;
  const PIC = {
    // a desk from the side: chair, a head's place with the microphone in it, screen, the PC with a crossed-out microphone
    place: svg(240, 130, '<path class="l" d="M70 92h150M84 92v28M208 92v28M120 92V80h22M131 80V46M112 46h38"/><rect class="l" x="108" y="38" width="46" height="36" rx="3"/><rect class="l" x="178" y="42" width="34" height="50" rx="3"/><circle class="l" cx="195" cy="58" r="8"/><circle class="l" cx="195" cy="78" r="8"/><path class="l" d="M22 120V84h30M22 84V50M52 84v36"/><circle class="d" cx="48" cy="40" r="19"/>' + mic(48, 40) + tick(68, 22) + mic(195, 24, "b") + cross(216, 20)),
    headset: svg(120, 96, '<path class="l" d="M10 80h100"/><path class="a2" d="M36 66V48a24 24 0 0 1 48 0v18"/><rect class="a2" x="30" y="52" width="11" height="22" rx="5"/><rect class="a2" x="79" y="52" width="11" height="22" rx="5"/><path class="a2" d="M36 74q0 8 12 6"/><circle class="a2" cx="52" cy="79" r="3"/>'),
    close: svg(120, 96, '<rect class="l" x="18" y="16" width="84" height="56" rx="5"/><path class="l" d="M18 30h84M46 84h28M60 72v12"/><path class="l" d="M52 44v16l14-8z"/>' + cross(98, 20)),
    quiet: svg(120, 96, '<circle class="l" cx="60" cy="42" r="30"/><path class="l" d="M47 34q3-3 6 0M67 34q3-3 6 0M52 54h16"/><rect class="a2 f" x="55" y="44" width="10" height="34" rx="5"/><path class="a2 f" d="M55 66q-12-2-12 8 0 16 17 16 16 0 16-14 0-8-11-8"/>'),
    window: svg(120, 96, '<rect class="a2" x="16" y="16" width="88" height="60" rx="5"/><path class="l" d="M16 30h88"/><path class="l" d="M28 46h30M28 58h46"/>' + tick(100, 20)),
    clap: svg(120, 96, '<path class="a2" d="M36 74 52 38q3-6 8-3t2 9L54 62"/><path class="a2" d="M84 74 68 38q-3-6-8-3t-2 9l8 18"/><path class="a2" d="M36 74q24 16 48 0"/><path class="w" d="M60 8v12M34 16l8 10M86 16l-8 10"/>'),
    // someone walking out of an open door
    leave: svg(120, 96, '<path class="l" d="M14 86h92M62 86V12h34v74"/><path class="l" d="M62 12l-18 8v66"/><circle class="l" cx="51" cy="54" r="1.5"/><circle class="a2" cx="78" cy="32" r="7"/><path class="a2" d="M78 40v22M78 62l-8 20M78 62l9 19M78 46l-10 9M78 46l10 7"/>'),
    wait: svg(120, 96, '<path class="a2" d="M40 14h40M40 82h40M46 14q0 22 14 34-14 12-14 34M74 14q0 22-14 34 14 12 14 34"/><path class="w" d="M53 74h14"/>'),
  };
  const pic = (k) => { const e = h("div", { class: "ftu-pic" }); e.innerHTML = PIC[k]; return e; };

  /* ───── the load: heats the PC the way a game does ───── */

  /** everything runs in workers: a page behind other windows is slowed down by the browser, its workers are not */
  function makeLoad() {
    const start = (code) => { const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" })), w = new Worker(url); URL.revokeObjectURL(url); return w; };
    // half of the processor's threads: a game rarely uses more, and the case fans matter then
    const workers = Array.from({ length: Math.max(1, Math.floor((navigator.hardwareConcurrency || 4) / 2)) }, () => start("let x=1.1;function f(){const e=performance.now()+200;while(performance.now()<e)for(let i=0;i<20000;i++)x=Math.sin(x)*Math.sqrt(x*x+1.7)+1.1;setTimeout(f,0)}f()"));
    const card = start("(" + gpuLoad + ")()");
    return { end() { workers.forEach((w) => w.terminate()); card.postMessage("stop"); setTimeout(() => card.terminate(), 500); } };
  }
  /** the graphics card's part, turned into the worker's code: it must not use anything from outside */
  function gpuLoad() {
    const gl = new OffscreenCanvas(1024, 1024).getContext("webgl2", { powerPreference: "high-performance", antialias: false });
    if (!gl) return;
    const sh = (type, code) => { const s = gl.createShader(type); gl.shaderSource(s, code); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, "#version 300 es\nvoid main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0,1);}"));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float;uniform float s;out vec4 o;void main(){vec4 v=vec4(gl_FragCoord.xy*.001,s,1.);for(int i=0;i<1500;i++){v=fract(v.yzwx*1.37+v*v.wxyz*.71+.13);v+=sin(v.zwxy)*.5;}o=v;}"));
    gl.linkProgram(p); gl.useProgram(p);
    // drawn into a texture: nothing has to be shown
    const tx = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tx); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1024, 1024);
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer()); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tx, 0);
    const u = gl.getUniformLocation(p, "s"), ch = new MessageChannel();
    // three draws in flight, each short enough for the desktop to answer. Not shorter: with draws of a millisecond the card
    // stays in a low power state (an RTX 3090 at 480 MHz and 90 W instead of 340 W).
    let side = 256, inFlight = [], n = 0, stop = false, last = 0;
    self.onmessage = () => { stop = true; };
    const pump = () => {
      if (stop) { const e = gl.getExtension("WEBGL_lose_context"); if (e) e.loseContext(); return; }
      inFlight = inFlight.filter((f) => {
        const s = gl.clientWaitSync(f.sync, 0, 0);
        if (s !== gl.ALREADY_SIGNALED && s !== gl.CONDITION_SATISFIED) return true;
        gl.deleteSync(f.sync);
        const ms = (performance.now() - f.at) / 2;
        if (ms < 20 && side < 1024) side = Math.min(1024, Math.round(side * 1.15)); else if (ms > 32 && side > 64) side = Math.round(side * 0.85);
        return false;
      });
      while (inFlight.length < 3) {
        gl.viewport(0, 0, side, side); gl.uniform1f(u, (++n % 997) / 997); gl.drawArrays(gl.TRIANGLES, 0, 3);
        inFlight.push({ sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), at: performance.now() }); gl.flush();
      }
      ch.port2.postMessage(0);
    };
    ch.port1.onmessage = () => { const now = performance.now(); if (now - last < 1) setTimeout(pump, 1); else pump(); last = now; };
    pump();
  }
  /** a clock that keeps its pace behind other windows (a page's own timers fall to one a minute there, and the recorder ends a
      run it has not heard from for 12 s) */
  function ticker(ms, fn) {
    const url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${ms})`], { type: "text/javascript" })), w = new Worker(url);
    URL.revokeObjectURL(url); w.onmessage = fn;
    return { stop: () => w.terminate() };
  }

  /* ───── words for what was found ───── */

  const gname = (g) => t(g === "case" ? "fans.g.caseFR" : "fans.g." + g);
  const loudness = (tu) => Object.entries(tu.noise || {}).map(([g, p]) => [g, p.length ? p[p.length - 1][1] : 0]).sort((a, b) => b[1] - a[1]);
  /** why the modes are the way they are, in one or two sentences: who is loud here and who can work without being heard */
  function reasons(tu) {
    const l = loudness(tu); if (l.length < 2) return [];
    const [loud, soft] = [l[0], l[l.length - 1]];
    return [loud[1] >= 5 && t("fans.tu.why.loud", { part: gname(loud[0]) }), soft[1] < 4 && loud[1] - soft[1] >= 3 && t("fans.tu.why.soft", { part: gname(soft[0]) })].filter(Boolean);
  }
  const sentence = (tu) => [...reasons(tu), tu.estimated && t("fans.tu.est")].filter(Boolean).join(" ");

  /* ───── the wizard ───── */

  function open(K, page) {
    let timer = 0, clockW = null, load = null, running = false, over = false, micId = "", mics = [];
    const pane = h("div", { class: "ftu-body" });
    const withMic = page.mic === true, quick = page.mic === "quick", runId = quick ? "quick" : "none", STEPS = withMic ? ["prep", "mic", "quiet", "cool", "done"] : ["prep", "cool", "done"];
    const dots = h("div", { class: "ftu-steps" }, STEPS.map((s, i) => h("span", { "data-s": s }, h("i", { text: i + 1 }), t("fans.tu.s." + s))));
    const ov = h("div", { class: "fov" }, h("div", { class: "card2 fpad fdlg ftu", role: "dialog", "aria-label": t("fans.tu.card") }, dots, pane));
    const at = (s) => dots.querySelectorAll("span").forEach((e, i) => { const k = STEPS.indexOf(s); e.className = i < k ? "past" : i === k ? "now" : ""; });
    const setLoad = (on) => { if (on && !load) load = makeLoad(); if (!on && load) { load.end(); load = null; } };
    const close = async () => {
      over = true; clearInterval(timer); if (clockW) clockW.stop(); setLoad(false); ov.remove();
      if (running) { running = false; await api.invoke("fans_tune", { action: "stop" }).catch(() => {}); }
      api.invoke("fans_mic", { id: "off" }).catch(() => {});
    };
    const foot = (...b) => h("div", { class: "rowflex ftu-foot" }, ...b);
    const cancelB = () => h("button", { class: "btn ghost", text: t("common.cancel"), onClick: close });

    /* 1 · prepare: four things to do, each with a picture */
    function prep() {
      at("prep"); clearInterval(timer);
      const row = (k, big) => h("div", { class: "ftu-do" + (big ? " lead" : "") }, pic(k), h("div", null, h("b", { text: t("fans.tu.p." + k) }), h("span", { class: "muted", text: t("fans.tu.p." + k + "D") })));
      pane.replaceChildren(h("h2", { text: t("fans.tu.prepT") }), h("p", { class: "muted", text: t(withMic ? "fans.tu.prepD" : "fans.tu.prepNoD") }),
        h("div", { class: "ftu-dos" }, ...(withMic ? [row("place", true), row("headset"), row("close"), row("quiet"), row("window")] : [row("close"), row("window")])),
        foot(cancelB(), h("span", { class: "sp" }), h("button", { class: "btn acc", text: t(withMic ? "fans.tu.ready" : "fans.tu.start"), onClick: withMic ? micCheck : start })));
    }

    /** neither the processor nor the graphics card has much to do (average of the last few readings) */
    const loads = [];
    function resting() {
      const v = (K.st.sensors || []).filter((s) => s.kind === "load" && /^(CPU Total|GPU Core)$/.test(s.name)).map((s) => K.value(s.id)).filter((x) => x != null);
      loads.push(v.length ? Math.max(...v) : 0); if (loads.length > 15) loads.shift();
      return loads.reduce((a, b) => a + b, 0) / loads.length < 35;
    }

    /* 2 · does the microphone hear? make a noise, then be quiet */
    async function micCheck() {
      at("mic");
      if (!mics.length) {
        try { const r = await api.invoke("fans_mic", { id: null }); mics = r.mics || []; micId = mics.some((m) => m.id === r.default) ? r.default : (mics[0] || {}).id || ""; } catch (e) { K.toast(e); }
        if (over) return;
      }
      if (!mics.length) {
        pane.replaceChildren(h("h2", { text: t("fans.tu.noMic") }), h("p", { class: "muted", text: t("fans.tu.noMicD") }), foot(cancelB(), h("span", { class: "sp" }), h("button", { class: "btn acc", text: t("fans.tu.retry"), onClick: micCheck })));
        return;
      }
      let low = 0, heard = false, still = 0, ready = false;
      const say = h("h2", { class: "ftu-say" }), sub = h("p", { class: "muted" }), art = h("div", { class: "ftu-art" });
      const bar = h("div", { class: "ftu-meter" }, Array.from({ length: 40 }, () => h("i")));
      const c1 = h("li", { text: t("fans.tu.chk1") }), c2 = h("li", { text: t("fans.tu.chk2") }), c3 = h("li", { text: t("fans.tu.chk3") });
      const go = h("button", { class: "btn acc", text: t("fans.tu.start"), disabled: true, onClick: countdown });
      const sel = h("select", { class: "field", "aria-label": t("fans.tu.mic"), onChange: (e) => { micId = e.target.value; micCheck(); } }, mics.map((m) => h("option", { value: m.id, text: m.name, selected: m.id === micId })));
      pane.replaceChildren(art, say, sub, bar, h("ul", { class: "ftu-chk" }, c1, c2, c3), K.row(t("fans.tu.mic"), sel), foot(h("button", { class: "btn ghost", text: t("fans.wiz.back"), onClick: prep }), h("span", { class: "sp" }), go));
      const ask = (k) => { if (say.dataset.k === k) return; say.dataset.k = k; say.textContent = t("fans.tu.m." + k); sub.textContent = t("fans.tu.m." + k + "D"); art.replaceChildren(pic(k === "clap" || k === "deaf" ? "clap" : k === "still" ? "quiet" : k === "load" ? "close" : "window")); };
      ask("clap");
      clearInterval(timer);
      const seen = [], t0 = Date.now(); let busy = false;
      timer = setInterval(async () => {
        if (busy) return; busy = true;
        let r; try { r = await api.invoke("fans_mic", { id: micId }); } catch (e) { r = { error: String(e) }; } finally { busy = false; }
        if (over || !pane.contains(bar)) return;
        if (r.error) { say.dataset.k = ""; say.textContent = t("fans.tu.micErr"); sub.textContent = r.error; return; }
        if (r.db == null) return;
        seen.push(r.db); if (seen.length > 50) seen.shift();
        low = Math.min(...seen);
        // relative to the quietest moment: 0 = silence, full = a clap
        const lit = Math.round(Math.min(1, Math.max(0, (r.db - low) / 35)) * 40);
        [...bar.children].forEach((e, i) => { e.style.opacity = i < lit ? (0.4 + (0.6 * i) / 39).toFixed(2) : ""; });
        // a PC that works on something is warm and its fans are up: the numbers would be about that, not about the fans
        const rest = resting(); c3.classList.toggle("ok", rest);
        if (!heard && r.db > low + 14 && seen.length > 8) { heard = true; c1.classList.add("ok"); still = 0; }
        if (heard && !ready) { still = r.db < low + 7 ? still + 1 : 0; ask("still"); if (still >= 12) { ready = true; c2.classList.add("ok"); } }
        if (ready) { go.disabled = !rest; ask(rest ? "go" : "load"); }
        if (!heard && Date.now() - t0 > 12000) ask("deaf");
      }, 200);
    }

    /** time to sit still or to leave the room (steps, a door): the measuring starts after it */
    function countdown() {
      clearInterval(timer); at("quiet");
      let left = 15;
      const n = h("div", { class: "ftu-clock ftu-count mono", text: left, "aria-live": "polite" }), bar = h("div", { class: "ftu-prog" }, Array.from({ length: left }, () => h("i", { style: { opacity: 1 } })));
      const now = () => { clearInterval(timer); start(); };
      pane.replaceChildren(h("div", { class: "ftu-art" }, pic("leave")), h("h2", { class: "ftu-say", text: t("fans.tu.cdT") }), h("p", { class: "muted", text: t("fans.tu.cdD") }), n, bar,
        foot(h("button", { class: "btn ghost", text: t("fans.wiz.back"), onClick: micCheck }), h("span", { class: "sp" }), h("button", { class: "btn", text: t("fans.tu.cdNow"), onClick: now })));
      timer = setInterval(() => { left--; n.textContent = left; if (bar.children[left]) bar.children[left].style.opacity = ""; if (left <= 0) now(); }, 1000);
    }

    /* 3 + 4 · the run: the recorder measures, this shows what is happening and what to do meanwhile */
    async function start() {
      clearInterval(timer);
      try { await api.invoke("fans_tune", { action: "start", mic: withMic ? micId : runId }); } catch (e) { K.toast(e); return; }
      if (over) { api.invoke("fans_tune", { action: "stop" }).catch(() => {}); return; }
      running = true;
      const art = h("div", { class: "ftu-art" }), say = h("h2", { class: "ftu-say" }), sub = h("p", { class: "muted" });
      const clock = h("div", { class: "ftu-clock mono" }), clockCap = h("div", { class: "muted fhint" }), prog = h("div", { class: "ftu-prog" }, Array.from({ length: 48 }, () => h("i")));
      const now = h("div", { class: "ftu-now" }), bars = h("div", { class: "ftu-bars" });
      const skip = h("button", { class: "btn", text: t("fans.tu.skip"), title: t("fans.tu.skipTip"), hidden: true, onClick: () => { skip.disabled = true; api.invoke("fans_tune", { action: "skip" }).catch(K.toast); } });
      pane.replaceChildren(art, say, sub, h("div", { class: "ftu-time" }, clock, clockCap), prog, now, bars, foot(h("button", { class: "btn ghost", text: t("fans.tu.stop"), onClick: close }), h("span", { class: "sp" }), skip));
      let shown = "", fails = 0, busy = false;
      const paint = (u) => {
        const quiet = withMic && (u.phase === "noise" || !u.phase), k = quiet ? (u.noisy ? "noisy" : "shh") : withMic ? "busy" : "cool";
        pane.classList.toggle("noisy", !!u.noisy);
        if (k !== shown) { shown = k; at(quiet ? "quiet" : "cool"); say.textContent = t("fans.tu.r." + k); sub.textContent = t("fans.tu.r." + (k === "cool" ? "busy" : k) + "D"); art.replaceChildren(pic(quiet ? "quiet" : "wait")); skip.hidden = quiet || !withMic; }
        const n = (u.groups || []).length || 4, quietS = withMic ? 12 + n * 41 : 0, left = Math.max(0, (quiet ? quietS : u.total) - u.at);
        clock.textContent = quiet ? `${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}` : "~" + t("fans.tu.min", { n: Math.max(1, Math.ceil(left / 60)) });
        clockCap.textContent = t(quiet ? "fans.tu.leftQuiet" : "fans.tu.left");
        const part = quiet ? Math.min(1, u.at / quietS) : u.phase === "check" ? 0.97 : Math.min(1, (u.at - quietS) / Math.max(1, u.total - quietS)), lit = Math.round(part * 48);
        [...prog.children].forEach((e, i) => { e.style.opacity = i < lit ? (0.4 + (0.6 * i) / 47).toFixed(2) : ""; });
        now.textContent = u.phase === "sweep" ? t("fans.tu.n.sweep", { p: Math.round(u.pct) }) : u.phase === "soak" ? t("fans.tu.n.soak") : u.phase === "check" ? t("fans.tu.n.check") : u.group ? t(quiet ? "fans.tu.n.loud" : "fans.tu.n.cool", { part: gname(u.group), p: Math.round(u.pct) }) : t(quiet ? "fans.tu.n.base" : "fans.tu.n.ref");
        drawBars(bars, u.groups || [], u.noise || {}, u.cooled || {}, u.group);
      };
      const poll = async () => {
        if (busy) return; busy = true;
        let u; try { u = (await api.invoke("fans_tune", { action: "beat" })).tune; fails = 0; } catch (e) { if (++fails > 8) { running = false; clockW.stop(); setLoad(false); failed(String(e)); } return; } finally { busy = false; }
        if (over || !running) return;
        setLoad(!!u.load);
        if (!u.done) return paint(u);
        clockW.stop(); running = false; setLoad(false);
        if (u.result) result(u); else failed(u.error);
      };
      if (clockW) clockW.stop();
      clockW = ticker(700, poll); poll();
    }

    /** loudness of each group at full speed (and what it cooled), filling in while it is measured */
    function drawBars(el, groups, noise, cooled, cur) {
      const top = Math.max(12, ...Object.values(noise).flat().map((p) => p[1]));
      if (el.children.length !== groups.length) el.replaceChildren(...groups.map((g) => h("div", { class: "ftu-bar", "data-g": g }, h("span", { text: gname(g) }), h("div", { class: "trk" }, [45, 60, 80, 100].map(() => h("i"))), h("span", { class: "mono muted v" }))));
      groups.forEach((g, k) => {
        const e = el.children[k], pts = noise[g] || [];
        e.classList.toggle("cur", g === cur);
        e.classList.toggle("plain", !withMic); e.classList.toggle("done", cooled[g] != null);
        [...e.querySelectorAll("i")].forEach((b, i) => { b.style.height = pts[i] ? Math.max(8, (pts[i][1] / top) * 100) + "%" : "8%"; b.classList.toggle("on", !!pts[i]); b.title = pts[i] ? `${pts[i][0]} %: +${pts[i][1].toFixed(1)} dB` : ""; });
        const l = pts[3] && pts[3][1];
        e.querySelector(".v").textContent = (cooled[g] != null ? "✓ " : "") + (l != null ? t(l < 3 ? "fans.tu.v.low" : l < 9 ? "fans.tu.v.mid" : "fans.tu.v.high") : "");
      });
    }

    function failed(why) {
      at(withMic ? "mic" : "prep");
      const known = ["mic_deaf", "mic_silent", "busy"].find((k) => why === k);
      pane.replaceChildren(h("h2", { text: t("fans.tu.failT") }), h("p", { class: "muted", text: known ? t("fans.tu.f." + known) : why === "hot" || why === "cold" ? t("fans.tu.part." + why) : t("fans.tu.f.other", { err: why }) }), h("p", { class: "muted", text: t("fans.tu.nothing") }),
        foot(h("button", { class: "btn ghost", text: t("common.close"), onClick: close }), h("span", { class: "sp" }), h("button", { class: "btn acc", text: t("fans.tu.retry"), onClick: prep })));
    }

    function result(u) {
      at("done");
      const tu = u.result, plan = u.plan || {}, modes = ["quiet", "normal", "performance"].filter((m) => plan[m]);
      const facts = [...reasons(tu), u.check && u.check.gpu + u.check.cpu > 0 && t("fans.tu.check", { cpu: Math.round(u.check.cpu), gpu: Math.round(u.check.gpu) }), u.partial && t("fans.tu.part." + u.partial), tu.estimated && t("fans.tu.est")].filter(Boolean);
      // what changes: how fast each part's fans turn in each mode once the PC is warm
      const table = h("div", { class: "ftu-plan", style: { gridTemplateColumns: `minmax(120px, 1.1fr) repeat(${modes.length}, 1fr)` } }, h("span"), modes.map((m) => h("b", { text: t("fans.m." + m) })),
        (u.groups || []).flatMap((g) => [h("span", { text: gname(g) }), ...modes.map((m) => { const v = Math.round(plan[m][g] || 0); return h("span", { class: "ftu-cell" }, h("i", { style: { width: v + "%" } }), h("span", { class: "mono", text: v + "%" })); })]));
      const use = async () => {
        await close();
        const prev = K.clone(K.setup), mode = K.setup.preset;
        K.setup.tuned = tu; K.commit();
        // the modes are what the measurement is for: without one, Normal goes on (the own setup stays one click away)
        await page.setMode(mode || "normal");
        page.redraw(); K.undoable(t("fans.tu.saved"), prev);
      };
      pane.replaceChildren(h("h2", { text: t("fans.tu.doneT") }), h("ul", { class: "ftu-facts" }, facts.map((x) => h("li", { text: x }))), table, h("p", { class: "muted fhint", text: t("fans.tu.planD") }), foot(h("button", { class: "btn ghost", text: t("fans.tu.discard"), onClick: close }), h("span", { class: "sp" }), h("button", { class: "btn acc", text: t("fans.tu.use"), onClick: use })));
    }

    K.page().querySelector(".fans").append(ov);
    // leaving the page ends it: a run nobody watches would hold the fans
    const gone = setInterval(() => { if (over) clearInterval(gone); else if (!ov.isConnected || App.S.view !== "fans") { clearInterval(gone); close(); } }, 1000);
    prep();
  }

  App.FansTune = { open, micSvg, sentence, _load: makeLoad };
})();
