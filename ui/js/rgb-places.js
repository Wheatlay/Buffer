"use strict";
/* RGB Advanced, the things and places it is made of: the effect presets, the device types with their LED layouts, and the
   case templates with their slots. Pure (no DOM, no state): what depends on the open scene is in rgb-adv.js. The Fans
   page draws the same cases (App.RGBAdv.geom). */

(function () {
  const { TAU } = App.RGBFx;

  /* ---------------- data ---------------- */
  const SW = ["#c6f432", "#ff4d4d", "#ffb454", "#2ee6a8", "#38b6ff", "#8a6bff", "#ff5fd2", "#ffffff"];
  const dflt = () => ({ speed: 1, scale: 1, rot: 0, axis: 0, mirror: false, ease: 0, trail: 0.5, width: 6 });
  function mkL(gen, patch, stops, blend, opacity) {
    return { on: true, gen, p: Object.assign(dflt(), patch || {}), stops: stops.map((s) => ({ p: s[0], c: s[1] })), blend: blend || "add", opacity: opacity == null ? 1 : opacity };
  }
  const RAIN = [[0, "#000000"], [0.5, "#38b6ff"], [1, "#ffffff"]];
  /** name = the English name kept in the saved scene; shown through App.t(key) */
  const PRESETS = [
    { name: "Scan", key: "ra.pre.scan", layers: () => [mkL("scan", { speed: 1, width: 4, trail: 0.55 }, [[0, "#38b6ff"], [1, "#e8f6ff"]])] },
    { name: "Pulse from GPU", key: "ra.pre.pulse", origin: "gpu", layers: () => [
      mkL("solid", { speed: 0 }, [[0, "#120a1e"], [1, "#120a1e"]], "add", 0.8),
      mkL("radial", { speed: 1, width: 8, trail: 0.6, scale: 0.9 }, [[0, "#8a6bff"], [1, "#ff5fd2"]])] },
    { name: "Aurora", key: "ra.pre.aurora", layers: () => [
      mkL("wave", { axis: 1, rot: 25, speed: 0.5, scale: 0.7 }, [[0, "#06241c"], [0.5, "#2ee6a8"], [1, "#38b6ff"]], "mix"),
      mkL("noise", { axis: 1, speed: 0.4, scale: 0.8, ease: 0.6 }, [[0, "#000000"], [1, "#8a6bff"]], "add", 0.6)] },
    { name: "Rain", key: "ra.pre.rain", layers: () => [mkL("noise", { axis: 1, rot: 180, speed: 1.6, scale: 2.2, ease: 0.9 }, RAIN, "mix")] },
    { name: "Buffer now/trail", key: "ra.pre.buffer", layers: () => [
      mkL("solid", { speed: 0 }, [[0, "#c6f432"], [1, "#c6f432"]], "add", 0.05),
      mkL("scan", { speed: 0.8, width: 3, trail: 0.8 }, [[0, "#c6f432"], [1, "#c6f432"]])] },
  ];
  const FXKEY = { Custom: "ra.custom", Random: "ra.randomName" };
  for (const p of PRESETS) FXKEY[p.name] = p.key;
  const fxLabel = (n) => (FXKEY[n] ? App.t(FXKEY[n]) : n);
  const cl = (o) => JSON.parse(JSON.stringify(o));

  /* device types: local LED positions (cm), x right, y up, z towards the front. n = the device's real LED count */
  const lineP = (n, len, ax) => Array.from({ length: n }, (_, i) => { const u = n > 1 ? (i / (n - 1) - 0.5) * len : 0; return ax === "y" ? [0, u, 0] : [u, 0, 0]; });
  const TYPES = {
    header: { link: 1, pts: (n) => lineP(n, Math.min(40, 3 + n * 1.2)) },
    gpu: { link: 1, pts: (n) => lineP(n, Math.min(34, 6 + n * 2.8)) },
    ram: { link: 1, pts: (n) => lineP(n, Math.min(20, 3 + n * 1.4), "y") },
    fan: { link: 2, pts: (n) => Array.from({ length: n }, (_, i) => [Math.cos(i / n * TAU) * 5.5, Math.sin(i / n * TAU) * 5.5, 0]) },
    strip: { link: 1, pts: (n) => lineP(n, Math.min(60, 2 + n * 1.5)) },
    keyboard: { link: 0, pts: (n) => { const c = Math.min(20, n), r = Math.ceil(n / c); return Array.from({ length: n }, (_, k) => [(k % c - (c - 1) / 2) * 1.8, 0, (Math.floor(k / c) - (r - 1) / 2) * 1.8]); } },
    mouse: { link: 0, pts: (n) => Array.from({ length: n }, (_, i) => (n === 1 ? [0, 2.5, 0] : [Math.cos(i / n * TAU) * 2.6, 2.5, Math.sin(i / n * TAU) * 4.8])) },
    headset: { link: 0, pts: (n) => Array.from({ length: n }, (_, i) => { const side = i < n / 2 ? -8 : 8, m = Math.ceil(n / 2), j = i % m; return [side, 3, m > 1 ? (j / (m - 1) - 0.5) * 3 : 0]; }) },
  };
  const DEFN = { header: 12, gpu: 8, ram: 8, fan: 8, strip: 16, keyboard: 120, mouse: 3, headset: 4 };
  const r2 = (v) => Math.round(v * 100) / 100;
  /** the LED layout of a type with n LEDs, rounded: this is what is saved (pts) and what the backend uses */
  const layout = (type, n) => TYPES[type].pts(n).map((p) => [r2(p[0]), r2(p[1]), r2(p[2])]);
  const ptsOf = (d) => d.pts;
  const linkKey = (l) => (l ? l.name + "#" + (l.nth | 0) : null);
  /** the next id a new device gets (restoring a scene moves it past the saved ones) */
  const devIds = { next: 1 };
  const mkDev = (type, name, pts, x, y, z, rot, link) => { const d = { id: devIds.next++, type, name, n: pts.length, x, y, z, rot: rot || 0, sc: 1, pts }; if (link) d.link = link; return d; };

  /** OpenRGB device kind (+ name) -> one of our types. 0 board, 1 RAM, 2 GPU, 3 cooler, 4 strip, 5 keyboard, 6 mouse, 8/9 headset */
  function typeOfDev(d) {
    const k = d.kind, nm = (d.name || "").toLowerCase();
    if (k === 2) return "gpu";
    if (k === 1) return "ram";
    if (k === 5) return "keyboard";
    if (k === 6) return "mouse";
    if (k === 8 || k === 9) return "headset";
    if (k === 0) return "header";
    if (k === 3 || /\bfan\b/.test(nm)) return "fan";
    return "strip";
  }
  /** a sensible first place for a device of this type (cm); `k` = how many of the type are already placed */
  function defaultSpot(type, k) {
    switch (type) {
      case "header": return [-44, 40, -2 + k * 4, 90];
      case "gpu": return [-30, 16 - k * 3, 0, 90];
      case "fan": return [-35, 9 + 14 * (k % 3), 21 - 42 * Math.floor(k / 3), 0];
      case "ram": return [-40 + k * 3, 38, 6, 0];
      case "keyboard": return [22, 0.5, 14 + k * 8, 0];
      case "mouse": return [46 + k * 8, 0.5, 14, 0];
      case "headset": return [34 + k * 6, 0, -10, 0];
      default: return [-8 + k * 8, 12, -25, 0];
    }
  }
  /** OpenRGB devices -> list with a link {name, nth} (nth = n-th device with that name) and a key for matching */
  function realList(devs) {
    const seen = {};
    return devs.map((d) => {
      const c = (seen[d.name] = (seen[d.name] || 0) + 1);
      const link = { name: d.name, nth: c - 1 };
      return { key: linkKey(link), link, name: c > 1 ? d.name + " " + c : d.name, type: typeOfDev(d), n: Math.max(1, (d.led_names || []).length), stored: !!d.stored, hidden: !!d.hidden, cols: Array.isArray(d.colors) ? d.colors : [] };
    });
  }

  /* ---------------- places: case templates and the desk ----------------
     A slot is a usual place for a kind of device (front fans, DIMM slots, a vertical GPU, the back of the monitor...).
     A device dropped near a free slot that fits it (or "Arrange") takes that place and its shape, so nobody types
     coordinates. One device can sit in several places (fans daisy-chained on one header: "parts").
     Every template is built standing the same way (glass side towards the desk at x = -24, motherboard on the far side,
     front at +z); the case can then be moved on the desk (S.caseAt, cm) and turned in 90° steps (S.caseRot), and its
     slots and the devices in them go with it. */
  const X1 = -24, FAN_R = 5.5;
  const CASES = { mid: { w: 22, h: 46, d: 44 }, full: { w: 24, h: 56, d: 52 }, matx: { w: 19, h: 40, d: 38 }, itx: { w: 18, h: 33, d: 36 }, sff: { w: 16, h: 30, d: 34 }, dual: { w: 28, h: 46, d: 44 }, open: { w: 30, h: 44, d: 40 }, none: null };
  /** device types a slot takes; the first one is the type it is meant for (Arrange and new devices try that first) */
  const ACC = { fan: ["fan", "header", "strip"], cpu: ["fan", "header", "strip"], gpu: ["gpu", "strip"], ram: ["ram"], edge: ["strip", "header"], io: ["header", "strip"], kb: ["keyboard"], mouse: ["mouse"], head: ["headset"] };
  const TORDER = ["fan", "gpu", "ram", "header", "strip", "keyboard", "mouse", "headset"];
  /** OpenRGB device kind of our types, for the Simple page's icons */
  const TKIND = { header: 0, ram: 1, gpu: 2, fan: 3, strip: 4, keyboard: 5, mouse: 6, headset: 8 };
  const icon = (type) => (App.RGB && App.RGB.icon ? App.RGB.icon(type === "case" ? "all" : TKIND[type]).outerHTML : "");
  /** the case of a template as built (before it is moved / turned) */
  function caseBox(tpl) { const c = CASES[tpl]; return c ? { x0: X1 - c.w, x1: X1, h: c.h, z0: -c.d / 2, z1: c.d / 2, xm: X1 - c.w / 2 } : null; }
  /** where a point of the template's case is on the desk: turned about the case's middle, then moved */
  /** how far below the desk top the floor is: a case "under the desk" stands this much lower (cm) */
  const DESK_H = 72;
  /** `cs` is the case state { tpl, caseAt, caseRot, caseFlip, caseLow }: the open scene's, or the saved one (Fans page) */
  function caseXf(p, cs) {
    const b = caseBox(cs.tpl); if (!b) return p;
    if (cs.caseLow) p = [p[0], p[1] - DESK_H, p[2]];
    const a = (cs.caseRot || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), dx = (p[0] - b.xm) * (cs.caseFlip ? -1 : 1), dz = p[2];   // flipped: mirrored, glass on the other side
    return [b.xm + dx * c + dz * s + cs.caseAt[0], p[1], -dx * s + dz * c + cs.caseAt[1]];
  }
  /** a ring's facing after the case is turned (90° and 270° swap x and z) */
  const ringAx = (ax, cs) => (ax === "y" || (cs.caseRot || 0) % 180 === 0 ? ax : ax === "x" ? "z" : "x");
  /** the slots of the template (moved and turned with the case) plus the desk's; `lab` + `n` name it (ra.s.<lab>) */
  function slotsOf(tpl, cs) {
    const out = [], b = caseBox(tpl);
    let inCase = true;
    const ring = (id, lab, n, c, ax, r, acc) => out.push({ id, lab, n, k: "ring", c, ax, r: r || FAN_R, acc: acc || ACC.fan, inCase });
    const path = (id, lab, n, pts, acc, closed) => out.push({ id, lab, n, k: "path", pts, closed: !!closed, acc, inCase });
    const spot = (id, lab, c, acc) => out.push({ id, lab, n: 0, k: "spot", c, acc, inCase });
    if (b) {
      const { x0, x1, h, z0, z1, xm } = b;
      const box = (b) => { out[out.length - 1].box = b; };   // the outline drawn for what sits in the slot
      const dimms = (n) => { for (let i = 0; i < n; i++) { const z = 4 + i * 1.4; path("dimm" + (i + 1), "dimm", i + 1, [[x0 + 4, 27, z], [x0 + 4, 38, z]], ACC.ram); box([[x0 + 0.5, 26, z - 0.4], [x0 + 4.5, 39, z + 0.4]]); } };
      // a card standing out of the board (horizontal) or parallel to the glass (vertical), its LED edge where the LEDs are
      const gpuH = (y) => { path("gpuH", "gpuH", 0, [[x0 + 13, y, -14], [x0 + 13, y, 14]], ACC.gpu); box([[x0 + 1, y - 5.5, -15], [x0 + 13.5, y + 0.5, 15]]); };
      const gpuV = (y) => { path("gpuV", "gpuV", 0, [[x1 - 5, y, -13], [x1 - 5, y, 15]], ACC.gpu); box([[x1 - 8, y - 12.5, -14], [x1 - 3, y + 0.5, 16]]); };
      const io = (y, z0_, z1_) => { path("io", "io", 0, [[x0 + 1, y, z0_], [x0 + 1, y, z1_]], ACC.io); box([[x0 + 0.5, y - 4, z0_ - 1], [x0 + 3, y + 1, z1_ + 1]]); };
      // the CPU cooler: an air cooler's fan looks to the front of the case (in front of its heatsink); an AIO pump looks at the glass
      const cpu = (y, z) => { ring("cpu", "cpu", 0, [x0 + 9, y, z + 5], "z", FAN_R, ACC.cpu); ring("pump", "pump", 0, [x0 + 3, y, z], "x", 4, ACC.cpu); };
      const glass = () => { path("glassTop", "glassTop", 0, [[x1, h, z0], [x1, h, z1]], ACC.edge); path("glassFront", "glassFront", 0, [[x1, 0, z1], [x1, h, z1]], ACC.edge); };
      if (tpl === "mid") {
        for (let i = 0; i < 3; i++) ring("front" + (i + 1), "front", i + 1, [xm, 10 + 13 * i, z1 - 1], "z");
        for (let i = 0; i < 3; i++) ring("top" + (i + 1), "top", i + 1, [xm, h - 1, z1 - 10 - 12 * i], "y");
        ring("rear1", "rear", 1, [xm, h - 11, z0 + 1], "z");
        cpu(34, -6); gpuH(17); gpuV(26); dimms(4);
        io(41, -16, -2);
        glass();
      } else if (tpl === "itx") {
        for (let i = 0; i < 2; i++) ring("front" + (i + 1), "front", i + 1, [xm, 9 + 12 * i, z1 - 1], "z");
        for (let i = 0; i < 2; i++) ring("top" + (i + 1), "top", i + 1, [xm, h - 1, z1 - 9 - 12 * i], "y");
        ring("rear1", "rear", 1, [xm, h - 10, z0 + 1], "z");
        cpu(24, -4); gpuH(12); dimms(2); io(28, -12, 0); glass();
      } else if (tpl === "dual") {
        for (let i = 0; i < 3; i++) ring("bottom" + (i + 1), "bottom", i + 1, [xm, 1, z1 - 9 - 13 * i], "y");
        for (let i = 0; i < 3; i++) ring("top" + (i + 1), "top", i + 1, [xm, h - 1, z1 - 9 - 13 * i], "y");
        for (let i = 0; i < 3; i++) ring("rear" + (i + 1), "rear", i + 1, [xm, 10 + 13 * i, z0 + 1], "z");
        cpu(34, -6); gpuV(20); dimms(4); io(41, -16, -2);
        path("corner", "corner", 0, [[x1, h, z0], [x1, h, z1], [x1, 0, z1]], ACC.edge);
      } else if (tpl === "full") {   // a full tower: three big front and top fans, room for a radiator, a tall board
        for (let i = 0; i < 3; i++) ring("front" + (i + 1), "front", i + 1, [xm, 12 + 14 * i, z1 - 1], "z", 6.5);
        for (let i = 0; i < 3; i++) ring("top" + (i + 1), "top", i + 1, [xm, h - 1, z1 - 11 - 14 * i], "y", 6.5);
        ring("rear1", "rear", 1, [xm, h - 13, z0 + 1], "z", 6.5);
        cpu(43, -8); gpuH(22); gpuV(31); dimms(4); io(51, -20, -4); glass();
      } else if (tpl === "matx") {   // a mini tower: two front and two top fans
        for (let i = 0; i < 2; i++) ring("front" + (i + 1), "front", i + 1, [xm, 10 + 13 * i, z1 - 1], "z");
        for (let i = 0; i < 2; i++) ring("top" + (i + 1), "top", i + 1, [xm, h - 1, z1 - 10 - 12 * i], "y");
        ring("rear1", "rear", 1, [xm, h - 10, z0 + 1], "z");
        cpu(29, -5); gpuH(14); dimms(4); io(35, -14, -2); glass();
      } else if (tpl === "sff") {   // a small form factor box: air in through the floor, the card standing next to the board
        for (let i = 0; i < 2; i++) ring("bottom" + (i + 1), "bottom", i + 1, [xm, 1, z1 - 9 - 12 * i], "y");
        ring("rear1", "rear", 1, [xm, h - 9, z0 + 1], "z", 4.5);
        cpu(22, -3); gpuV(16); dimms(2); io(25, -10, 0);
      } else if (tpl === "open") {
        for (let i = 0; i < 3; i++) ring("rad" + (i + 1), "rad", i + 1, [xm, h + 1, 12 - 12 * i], "y");
        cpu(30, 0); gpuV(14); gpuH(18); dimms(2); io(38, -14, 0);
      }
      // the case's slots stand where the case stands now
      for (const s of out) {
        if (s.box) s.boxW = corners(s.box).map((p) => caseXf(p, cs));
        if (s.k === "path") s.pts = s.pts.map((p) => caseXf(p, cs));
        else { s.c = caseXf(s.c, cs); if (s.k === "ring") s.ax = ringAx(s.ax, cs); }
      }
    }
    inCase = false;
    spot("kb", "kb", [22, 0.5, 14], ACC.kb);
    spot("mouse", "mouse", [46, 0.5, 14], ACC.mouse);
    spot("head", "head", [34, 0, -10], ACC.head);
    spot("headOn", "headOn", [25, 30, 55], ACC.head);   // on the player's head: ear height, a forearm's length behind the desk's edge
    path("mon", "mon", 0, [[2, 16, -21.5], [48, 16, -21.5], [48, 42, -21.5], [2, 42, -21.5]], ACC.edge, true);
    path("desk", "desk", 0, [[-50, -1, 30], [50, -1, 30]], ACC.edge);
    for (const s of out) if (s.k === "path") { const lo = [0, 1, 2].map((i) => Math.min(...s.pts.map((p) => p[i]))), hi = [0, 1, 2].map((i) => Math.max(...s.pts.map((p) => p[i]))); s.c = lo.map((v, i) => (v + hi[i]) / 2); }
    return out;
  }
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const corners = (b) => { const o = []; for (const x of [b[0][0], b[1][0]]) for (const y of [b[0][1], b[1][1]]) for (const z of [b[0][2], b[1][2]]) o.push([x, y, z]); return o; };
  /** n points spread evenly along a path (closed: around it) */
  function along(pts, n, closed) {
    const P = closed ? pts.concat([pts[0]]) : pts, seg = [];
    let tot = 0;
    for (let i = 1; i < P.length; i++) { const l = Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1], P[i][2] - P[i - 1][2]); seg.push(l); tot += l; }
    return Array.from({ length: n }, (_, k) => {
      let d = (n === 1 ? 0.5 : closed ? k / n : k / (n - 1)) * tot, i = 0;
      while (i < seg.length - 1 && d > seg[i]) { d -= seg[i]; i++; }
      const u = seg[i] ? d / seg[i] : 0, a = P[i], b = P[i + 1];
      return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
    });
  }
  /** a slot's shape with n LEDs, in world cm */
  function slotShape(s, n) {
    if (s.k === "ring") return Array.from({ length: n }, (_, i) => { const a = Math.PI / 2 - i / n * TAU, u = Math.cos(a) * s.r, v = Math.sin(a) * s.r; return s.ax === "z" ? [s.c[0] + u, s.c[1] + v, s.c[2]] : s.ax === "x" ? [s.c[0], s.c[1] + v, s.c[2] + u] : [s.c[0] + u, s.c[1], s.c[2] + v]; });
    if (s.k === "path") return along(s.pts, n, s.closed);
    return null;
  }
  /** the LED order the user set (LED 0 moved by led0, the rest reversed) applied to a shape */
  function ordered(pts, led0, rev) {
    const a = rev ? [pts[0]].concat(pts.slice(1).reverse()) : pts.slice(), n = a.length, k = ((led0 || 0) % n + n) % n;
    return a.slice(k).concat(a.slice(0, k));
  }

  App.RGBPlaces = {
    SW, dflt, mkL, PRESETS, fxLabel, cl, TYPES, DEFN, r2, layout, ptsOf, linkKey, mkDev, devIds, defaultSpot, realList,
    FAN_R, CASES, TORDER, DESK_H, EDGES, icon, corners, caseBox, caseXf, slotsOf, slotShape, ordered,
  };
})();
