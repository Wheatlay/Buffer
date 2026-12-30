"use strict";
/* The RGB effect engine: the colour of a LED from the layers, its place and the time. Pure (no DOM, no state), the same
   maths as the recorder's (ml-rgb engine.rs), which is what really lights the LEDs. Used by rgb-adv.js for the preview. */

(function () {
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fract = (x) => x - Math.floor(x);

  /* ===================================================================
     EFFECT ENGINE. One pure function: colorAt(layers, position, t, env, out).
     No DOM, no globals, no randomness: it ports to Rust one to one
     (layers = Vec<Layer>, pos = [f32;3], returns [f32;3]). Up to "end of effect engine".
     =================================================================== */
  const GENS = ["wave", "radial", "rainbow", "noise", "scan", "solid", "sparkle", "audio"];
  const MASK = { radial: 1, scan: 1, sparkle: 1, audio: 1 };   // these use their value as coverage too
  const BLENDS = ["add", "mix", "multiply", "max"];
  const _hx = {};
  function rgbOf(h) { return _hx[h] || (_hx[h] = [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]); }
  function gradAt(st, v, o) {   // writes into o, no allocation
    const n = st.length;
    if (v <= st[0].p) { const c = rgbOf(st[0].c); o[0] = c[0]; o[1] = c[1]; o[2] = c[2]; return o; }
    if (v >= st[n - 1].p) { const c = rgbOf(st[n - 1].c); o[0] = c[0]; o[1] = c[1]; o[2] = c[2]; return o; }
    for (let i = 1; i < n; i++) if (v <= st[i].p) {
      const a = st[i - 1], b = st[i], u = (v - a.p) / Math.max(1e-6, b.p - a.p), ca = rgbOf(a.c), cb = rgbOf(b.c);
      o[0] = ca[0] + (cb[0] - ca[0]) * u; o[1] = ca[1] + (cb[1] - ca[1]) * u; o[2] = ca[2] + (cb[2] - ca[2]) * u; return o;
    }
    return o;
  }
  function h3(x, y, z) {
    let h = Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663) ^ Math.imul(z | 0, 83492791);
    h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; return (h >>> 0) / 4294967296;
  }
  function vnoise(x, y, z) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    let fx = x - ix, fy = y - iy, fz = z - iz;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
    const L = (a, b, u) => a + (b - a) * u;
    return L(L(L(h3(ix, iy, iz), h3(ix + 1, iy, iz), fx), L(h3(ix, iy + 1, iz), h3(ix + 1, iy + 1, iz), fx), fy),
             L(L(h3(ix, iy, iz + 1), h3(ix + 1, iy, iz + 1), fx), L(h3(ix, iy + 1, iz + 1), h3(ix + 1, iy + 1, iz + 1), fx), fy), fz);
  }
  /** Where a Scan's head is at layer time `tl`: it sweeps from just before the first driven device until its faded tail
      has left the last one (L.ext, see fitScan), or without devices over a fixed 160 cm around the origin; 48 cm per
      second at 1x (24 mirrored). The same maths as ml-rgb engine.rs. */
  function scanHead(L, tl) {
    const P = L.p, ex = L.ext, w = P.width;
    const lo = ex ? ex[0] - 2 : P.mirror ? 0 : -80, hi = ex ? ex[1] + w + (P.trail * 45 + 1) * 1.5 : 80;
    const span = Math.max(hi - lo, 40), v = tl * (P.mirror ? 24 : 48);
    return lo + (((v % span) + span) % span);
  }
  // one layer's generator: position (cm) + time (s) -> 0..1
  function genValue(L, pos, tm, env) {
    const P = L.p, o = env.origin, tl = tm * P.speed, sc = P.scale;
    const dx = pos[0] - o[0], dy = pos[1] - o[1], dz = pos[2] - o[2];
    const an = P.rot * Math.PI / 180, ca = Math.cos(an), sa = Math.sin(an);
    let ux, uy, uz;
    if (P.axis === 0) { ux = ca; uy = 0; uz = sa; } else if (P.axis === 1) { ux = sa; uy = ca; uz = 0; } else { ux = sa; uy = 0; uz = ca; }
    const s0 = dx * ux + dy * uy + dz * uz, s = P.mirror ? Math.abs(s0) : s0;
    let v = 0;
    switch (L.gen) {
      case "wave": v = 0.5 + 0.5 * Math.sin(TAU * (s / (30 / sc) - tl * 0.5)); break;
      case "rainbow": v = fract(s / (80 / sc) - tl * 0.2); break;
      case "solid": v = 1 - Math.abs(2 * fract(tl * 0.15) - 1); break;
      case "radial": {
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz), R = 90 / sc;
        const x = d - (((tl * 22) % R) + R) % R;
        v = x >= 0 ? Math.exp(-(x * x) / Math.pow(P.width * 0.5 + 0.5, 2)) : Math.exp(x / (P.trail * 40 + 0.5));
        break;
      }
      case "noise": {
        const lam = 24 / sc, al = s0 / lam, k = -0.6 * al - tl * 1.5;
        const n = vnoise(dx / lam + ux * k, dy / lam + uy * k, dz / lam + uz * k);
        v = clamp((n - 0.25) * 1.8, 0, 1); break;
      }
      case "scan": {   // quantised into 3 cm bars: head + faded trail behind it, like the logo
        const sg = P.speed >= 0 ? 1 : -1, head = scanHead(L, tl), back = Math.floor((head - s) * sg / 3) * 3;
        v = back < 0 ? 0 : back <= P.width ? 1 : Math.exp(-(back - P.width) / (P.trail * 45 + 1)) * 0.85; break;
      }
      case "sparkle": {
        const cs = 2 / sc, a = h3(Math.floor(pos[0] / cs), Math.floor(pos[1] / cs), Math.floor(pos[2] / cs));
        const b = h3(Math.floor(pos[2] / cs) + 91, Math.floor(pos[0] / cs) + 17, Math.floor(pos[1] / cs) + 5);
        const ph = fract(tl * 0.6 + a);
        v = b > P.width / 10 ? 0 : ph < 0.1 ? ph / 0.1 : Math.exp(-(ph - 0.1) / (0.04 + P.trail * 0.4)); break;
      }
      case "audio": {   // bars along the axis up to the input level
        const u = P.mirror ? s / 80 : (s + 80) / 160, uq = Math.floor(clamp(u, 0, 1) * 24) / 24, lv = env.level;
        v = uq < lv ? 0.35 + 0.65 * uq / Math.max(lv, 0.05) : 0; break;
      }
    }
    if (P.ease > 0) v = Math.pow(clamp(v, 0, 1), 1 + P.ease * 3);
    return v;
  }
  // env = { origin:[x,y,z], level:0..1, bright:0..1 }; writes [r,g,b] 0..255 into out (no allocation in the hot loop)
  const GC = [0, 0, 0];
  function colorAt(layers, pos, tm, env, out) {
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i]; if (!L.on) continue;
      const v = clamp(genValue(L, pos, tm, env), 0, 1), c = gradAt(L.stops, v, GC), a = (MASK[L.gen] ? v : 1) * L.opacity;
      switch (L.blend) {
        case "add": r += c[0] * a; g += c[1] * a; b += c[2] * a; break;
        case "mix": r = r * (1 - a) + c[0] * a; g = g * (1 - a) + c[1] * a; b = b * (1 - a) + c[2] * a; break;
        case "multiply": r = r * (1 - a) + r * c[0] / 255 * a; g = g * (1 - a) + g * c[1] / 255 * a; b = b * (1 - a) + b * c[2] / 255 * a; break;
        case "max": r = Math.max(r, c[0] * a); g = Math.max(g, c[1] * a); b = Math.max(b, c[2] * a); break;
      }
    }
    const k = env.bright;
    out[0] = Math.min(255, r * k); out[1] = Math.min(255, g * k); out[2] = Math.min(255, b * k);
    return out;
  }
  /* ===================== end of effect engine ===================== */

  App.RGBFx = { TAU, clamp, fract, GENS, MASK, BLENDS, gradAt, scanHead, genValue, colorAt };
})();
