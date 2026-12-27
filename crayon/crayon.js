/* crayon.js
 * Wax-on-paper stroke engine and hand model. No DOM, no dependencies.
 *
 * Pipeline:  ideal path -> hand() -> samples (x, y, pressure) -> Stroke -> Paper
 *
 *   Paper   holds the tooth (a height field) and the colour laid down so far.
 *   Stroke  drags a blunt wax tip over the paper, segment by segment.
 *   hand()  turns a clean geometric path into the path a hand would trace.
 *   Player  replays a list of gestures over time, so motion comes for free.
 */
(function (root) {
  'use strict';

  // ---------- random and noise ----------
  function rng(seed) {
    let a = seed | 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(r) {
    return Math.sqrt(-2 * Math.log(1 - r() * 0.999999)) * Math.cos(6.283185307 * r());
  }
  function hash(x, y, s) {
    let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 1274126177)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }
  // smooth value noise, 0..1
  function vnoise(x, y, s) {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const a = hash(xi, yi, s), b = hash(xi + 1, yi, s);
    const c = hash(xi, yi + 1, s), d = hash(xi + 1, yi + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }

  // ---------- paper tooth ----------
  function blurWrap(src, N, sigma) {
    const R = Math.max(1, Math.ceil(sigma * 2.6));
    const k = new Float32Array(2 * R + 1);
    let sum = 0;
    for (let i = -R; i <= R; i++) { k[i + R] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + R]; }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    const tmp = new Float32Array(N * N), out = new Float32Array(N * N), M = N - 1;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      let a = 0;
      for (let i = -R; i <= R; i++) a += src[y * N + ((x + i) & M)] * k[i + R];
      tmp[y * N + x] = a;
    }
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      let a = 0;
      for (let i = -R; i <= R; i++) a += tmp[((y + i) & M) * N + x] * k[i + R];
      out[y * N + x] = a;
    }
    return out;
  }
  // A tileable 512 x 512 height field, equalised so heights are spread evenly
  // over 0..1. That makes "pressure 0.6" mean "the top 60 % of the tooth takes wax".
  function makeGrain(seed, size) {
    const N = 512, n = N * N, r = rng(seed), acc = new Float32Array(n);
    const octaves = [[0.6, 1.0], [1.35, 0.9], [3.2, 0.5], [8.5, 0.26]];
    for (const [sig, w] of octaves) {
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) a[i] = r() - 0.5;
      const b = blurWrap(a, N, sig * size);
      let m = 0, v = 0;
      for (let i = 0; i < n; i++) m += b[i];
      m /= n;
      for (let i = 0; i < n; i++) v += (b[i] - m) * (b[i] - m);
      const sc = w / Math.sqrt(v / n);
      for (let i = 0; i < n; i++) acc[i] += (b[i] - m) * sc;
    }
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { if (acc[i] < lo) lo = acc[i]; if (acc[i] > hi) hi = acc[i]; }
    const B = 8192, hist = new Uint32Array(B), sc = (B - 1) / (hi - lo);
    for (let i = 0; i < n; i++) hist[((acc[i] - lo) * sc) | 0]++;
    const cdf = new Float32Array(B);
    let run = 0;
    for (let i = 0; i < B; i++) { run += hist[i]; cdf[i] = run / n; }
    for (let i = 0; i < n; i++) acc[i] = cdf[((acc[i] - lo) * sc) | 0];
    return acc;
  }

  // ---------- crayons ----------
  const PALETTE = {
    red: [0.80, 0.16, 0.15], orange: [0.94, 0.46, 0.13], yellow: [0.97, 0.78, 0.15],
    lime: [0.60, 0.74, 0.20], green: [0.20, 0.60, 0.29], forest: [0.09, 0.38, 0.21],
    sky: [0.35, 0.60, 0.89], blue: [0.15, 0.28, 0.74], violet: [0.42, 0.24, 0.70],
    magenta: [0.77, 0.18, 0.53], pink: [0.94, 0.44, 0.61], brown: [0.47, 0.28, 0.15],
    black: [0.16, 0.15, 0.17], mint: [0.44, 0.77, 0.60], teal: [0.08, 0.50, 0.53],
    lilac: [0.66, 0.55, 0.87], peach: [0.97, 0.64, 0.46], crimson: [0.62, 0.09, 0.22]
  };
  const CRAYON = {
    color: PALETTE.blue,
    radius: 3.3,        // half-width of the worn tip at normal pressure, in sheet units
    density: 0.93,      // opacity of wax where it touches
    translucency: 0.38, // how much the layer underneath tints a new layer
    streak: 0.62,       // grooves along the stroke from an uneven tip
    blotch: 0.22,       // uneven wax transfer along the stroke
    body: 0.2,          // thicker wax reads deeper: firm contact darkens the colour
    tooth: 1,           // 1 = wax only on the peaks, 0 = smooth marker-like fill
    soft: 0.17,         // softness of the peak/valley boundary
    edge: 3.2,          // tip bluntness: higher = flatter tip, crisper edge
    film: 0.07,         // faint smear left in the valleys under hard pressure
    crumbs: 0.35        // loose wax specks shed beside the stroke
  };

  // ---------- paper ----------
  class Paper {
    constructor(w, h, opt) {
      opt = opt || {};
      this.w = w; this.h = h;
      const n = w * h;
      this.rgb = new Float32Array(n * 3);
      this.lastS = new Float32Array(n);
      this.lastC = new Float32Array(n);
      this.base = opt.base || [0.955, 0.951, 0.936];
      this.grainSeed = opt.seed || 11;
      this.grainSize = opt.grainSize || 0.85;
      this.grain = makeGrain(this.grainSeed, this.grainSize);
      this.clear();
    }
    setGrain(size) {
      if (size === this.grainSize) return;
      this.grainSize = size;
      this.grain = makeGrain(this.grainSeed, size);
    }
    clear() {
      const { w, h, rgb, grain, base } = this;
      this.odo = 0;
      this.lastS.fill(-1e9);
      this.lastC.fill(0);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const g = grain[((y & 511) << 9) | (x & 511)];
        const m = 1 + (g - 0.5) * 0.02 + (vnoise(x / 110, y / 110, 3) - 0.5) * 0.014;
        const j = (y * w + x) * 3;
        rgb[j] = base[0] * m; rgb[j + 1] = base[1] * m; rgb[j + 2] = base[2] * m;
      }
      this.dirty = [0, 0, w, h];
    }
    _mark(x0, y0, x1, y1) {
      const d = this.dirty;
      if (!d) { this.dirty = [x0, y0, x1, y1]; return; }
      if (x0 < d[0]) d[0] = x0; if (y0 < d[1]) d[1] = y0;
      if (x1 > d[2]) d[2] = x1; if (y1 > d[3]) d[3] = y1;
    }
    takeDirty() { const d = this.dirty; this.dirty = null; return d; }

    /* Drag the tip from (x0,y0) to (x1,y1). p = pressure, S = distance the tip
     * has travelled so far (used to tell one pass from the next). */
    seg(x0, y0, p0, x1, y1, p1, S, cr, seed) {
      const w = this.w, h = this.h, rgb = this.rgb, grain = this.grain;
      const lastS = this.lastS, lastC = this.lastC;
      const R = cr.radius, col = cr.color;
      const pm = Math.min(1.3, Math.max(p0, p1));
      const rmax = R * (0.68 + 0.42 * pm) + 1;
      let ax = Math.floor(Math.min(x0, x1) - rmax), bx = Math.ceil(Math.max(x0, x1) + rmax);
      let ay = Math.floor(Math.min(y0, y1) - rmax), by = Math.ceil(Math.max(y0, y1) + rmax);
      if (ax < 0) ax = 0; if (ay < 0) ay = 0; if (bx > w) bx = w; if (by > h) by = h;
      if (ax >= bx || ay >= by) return;
      this._mark(ax, ay, bx, by);
      const dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy, L = Math.sqrt(L2);
      const inv = L2 > 1e-9 ? 1 / L2 : 0;
      const streak = cr.streak, blotch = cr.blotch, tooth = cr.tooth, soft = cr.soft;
      const edge = cr.edge, dens = cr.density, film = cr.film, T = cr.translucency;
      const gap = R * 2.6 + 4, so = (seed % 977) * 0.37;
      const sfa = 3.4 / R, sfb = 8.5 / R, body = cr.body;
      const c0 = col[0], c1 = col[1], c2 = col[2];
      for (let y = ay; y < by; y++) {
        const fy = y + 0.5 - y0, row = y * w, grow = (y & 511) << 9;
        for (let x = ax; x < bx; x++) {
          const fx = x + 0.5 - x0;
          let t = (fx * dx + fy * dy) * inv;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = fx - dx * t, ey = fy - dy * t, d2 = ex * ex + ey * ey;
          const pp = p0 + (p1 - p0) * t;
          const rr = R * (0.68 + 0.42 * (pp > 1.3 ? 1.3 : pp));
          if (d2 >= rr * rr) continue;
          const d = Math.sqrt(d2), q = d / rr;
          const u = dx * ey - dy * ex >= 0 ? d : -d;   // offset across the tip
          const s = S + t * L;                         // distance along the stroke
          // contact pressure under this spot of the tip
          let pl = pp * (1 - Math.pow(q, edge));
          const sv = vnoise(u * sfa + so, s * 0.008, seed) * 0.6 +
                     vnoise(u * sfb + so, s * 0.019, seed + 3) * 0.4;
          pl *= 1 + streak * (sv - 0.5) * 1.3;
          pl *= 1 + blotch * (vnoise(s * 0.06, u * 0.2 + so, seed + 9) - 0.5);
          // wax transfers where the tooth is high enough to meet the tip
          const g = grain[grow | (x & 511)];
          const thr = tooth * (1 - g) + (1 - tooth) * 0.3;
          let c = (pl - thr) / soft;
          c = c < 0 ? 0 : c > 1 ? 1 : c;
          c *= dens;
          if (pl > 0.55) { const f = (pl - 0.55) * film * 2; if (f > c) c = f; }
          if (c < 0.004) continue;
          const i = row + x;
          const prev = s - lastS[i] > gap ? 0 : lastC[i];  // same pass or a new one?
          lastS[i] = s;
          if (c <= prev) { lastC[i] = prev; continue; }
          lastC[i] = c;
          const a = (c - prev) / (1 - prev);
          let dp = (pl - thr) * 1.6;
          dp = 1 - body * (dp < 0 ? 0 : dp > 1 ? 1 : dp);
          const j = i * 3;
          let b = rgb[j]; rgb[j] = b + (c0 * dp * (1 - T + T * b) - b) * a;
          b = rgb[j + 1]; rgb[j + 1] = b + (c1 * dp * (1 - T + T * b) - b) * a;
          b = rgb[j + 2]; rgb[j + 2] = b + (c2 * dp * (1 - T + T * b) - b) * a;
        }
      }
    }

    // a loose crumb of wax pressed into the paper
    fleck(cx, cy, r, cr, alpha) {
      const w = this.w, h = this.h, rgb = this.rgb, col = cr.color, T = cr.translucency;
      const ax = Math.max(0, Math.floor(cx - r - 1)), bx = Math.min(w, Math.ceil(cx + r + 1));
      const ay = Math.max(0, Math.floor(cy - r - 1)), by = Math.min(h, Math.ceil(cy + r + 1));
      if (ax >= bx || ay >= by) return;
      this._mark(ax, ay, bx, by);
      for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        let a = (r + 0.5 - d);
        if (a <= 0) continue;
        a = (a > 1 ? 1 : a) * alpha;
        const j = (y * w + x) * 3;
        for (let k = 0; k < 3; k++) { const b = rgb[j + k]; rgb[j + k] = b + (col[k] * (1 - T + T * b) - b) * a; }
      }
    }

    // write a rectangle of the page into an RGBA byte buffer of the full page size
    blit(out, rect) {
      const w = this.w, rgb = this.rgb;
      const [x0, y0, x1, y1] = rect || [0, 0, this.w, this.h];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = y * w + x, j = i * 3, o = i * 4;
        out[o] = rgb[j] * 255 + 0.5; out[o + 1] = rgb[j + 1] * 255 + 0.5;
        out[o + 2] = rgb[j + 2] * 255 + 0.5; out[o + 3] = 255;
      }
    }
  }

  // ---------- one stroke ----------
  class Stroke {
    constructor(paper, crayon, seed) {
      this.paper = paper; this.c = crayon; this.seed = seed | 0;
      this.rand = rng(seed * 7 + 1);
      paper.odo += 4096;
      this.s = paper.odo;
      this.has = false; this.moved = false;
    }
    to(x, y, p) {
      if (!this.has) { this.x = x; this.y = y; this.p = p; this.has = true; return; }
      const dx = x - this.x, dy = y - this.y, L = Math.hypot(dx, dy);
      if (L < 0.35) return;
      const P = this.paper, c = this.c;
      P.seg(this.x, this.y, this.p, x, y, p, this.s, c, this.seed);
      if (c.crumbs > 0 && this.rand() < L * p * p * c.crumbs * 0.016) {
        const side = this.rand() < 0.5 ? -1 : 1, off = c.radius * (0.95 + this.rand() * 1.5);
        const k = this.rand();
        P.fleck(this.x + dx * k - (dy / L) * side * off, this.y + dy * k + (dx / L) * side * off,
          0.35 + this.rand() * 0.8, c, 0.4 + this.rand() * 0.45);
      }
      this.s += L; P.odo = this.s;
      this.x = x; this.y = y; this.p = p; this.moved = true;
    }
    end() {
      if (this.has && !this.moved) this.paper.seg(this.x, this.y, this.p, this.x, this.y, this.p, this.s, this.c, this.seed);
    }
  }

  // ---------- paths ----------
  function resample(pts, step) {
    const out = [pts[0][0], pts[0][1]];
    let carry = 0;
    for (let i = 1; i < pts.length; i++) {
      const ax = pts[i - 1][0], ay = pts[i - 1][1];
      const dx = pts[i][0] - ax, dy = pts[i][1] - ay, L = Math.hypot(dx, dy);
      if (L < 1e-6) continue;
      let d = step - carry;
      while (d <= L) { out.push(ax + (dx * d) / L, ay + (dy * d) / L); d += step; }
      carry = L - (d - step);
    }
    const n = pts.length - 1;
    out.push(pts[n][0], pts[n][1]);
    return out;
  }
  const Path = {
    line(x0, y0, x1, y1) { return [[x0, y0], [x1, y1]]; },
    // smooth curve through control points (Catmull-Rom)
    curve(cp, closed) {
      const out = [], n = cp.length;
      const P = (i) => closed ? cp[((i % n) + n) % n] : cp[Math.max(0, Math.min(n - 1, i))];
      const last = closed ? n : n - 1;
      for (let i = 0; i < last; i++) {
        const a = P(i - 1), b = P(i), c = P(i + 1), d = P(i + 2);
        const steps = Math.max(4, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / 6));
        for (let k = 0; k < steps; k++) {
          const t = k / steps, t2 = t * t, t3 = t2 * t;
          out.push([
            0.5 * (2 * b[0] + (c[0] - a[0]) * t + (2 * a[0] - 5 * b[0] + 4 * c[0] - d[0]) * t2 + (3 * b[0] - a[0] - 3 * c[0] + d[0]) * t3),
            0.5 * (2 * b[1] + (c[1] - a[1]) * t + (2 * a[1] - 5 * b[1] + 4 * c[1] - d[1]) * t2 + (3 * b[1] - a[1] - 3 * c[1] + d[1]) * t3)
          ]);
        }
      }
      out.push(closed ? cp[0].slice() : cp[n - 1].slice());
      return out;
    },
    ellipse(cx, cy, rx, ry, rot, start, turns) {
      const out = [], n = Math.ceil(48 * Math.abs(turns)), cr = Math.cos(rot || 0), sr = Math.sin(rot || 0);
      for (let i = 0; i <= n; i++) {
        const a = (start || 0) + (i / n) * turns * 6.283185307;
        const x = Math.cos(a) * rx, y = Math.sin(a) * ry;
        out.push([cx + x * cr - y * sr, cy + x * sr + y * cr]);
      }
      return out;
    },
    rect(x, y, w, h) { return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]; },
    // egg shape pointing along `rot` (0 = up), narrower at the tip
    egg(cx, cy, w, h, rot) {
      const out = [], cr = Math.cos(rot), sr = Math.sin(rot);
      for (let i = 0; i < 28; i++) {
        const t = (i / 28) * 6.283185307;
        const x = Math.sin(t) * (w / 2) * (1 - 0.3 * Math.cos(t)), y = -Math.cos(t) * (h / 2);
        out.push([cx + x * cr - y * sr, cy + x * sr + y * cr]);
      }
      return out;
    },
    // pointed leaf from base to tip, as a closed outline that starts and ends at the base
    leaf(bx, by, tx, ty, width, skew) {
      const mx = (bx + tx) / 2, my = (by + ty) / 2, dx = tx - bx, dy = ty - by, L = Math.hypot(dx, dy);
      const nx = -dy / L, ny = dx / L, k = skew || 0, out = [];
      const q = (c, t) => [(1 - t) * (1 - t) * bx + 2 * t * (1 - t) * c[0] + t * t * tx, (1 - t) * (1 - t) * by + 2 * t * (1 - t) * c[1] + t * t * ty];
      const c1 = [mx + nx * width * (1 + k) - dx * 0.12, my + ny * width * (1 + k) - dy * 0.12];
      const c2 = [mx - nx * width * (1 - k) - dx * 0.12, my - ny * width * (1 - k) - dy * 0.12];
      for (let i = 0; i <= 14; i++) out.push(q(c1, i / 14));
      for (let i = 13; i >= 0; i--) out.push(q(c2, i / 14));
      return out;
    },
    // back-and-forth hatching that fills a polygon: the scribble fill
    zig(poly, angle, gap, rand, slop) {
      const ca = Math.cos(angle), sa = Math.sin(angle), n = poly.length;
      const U = poly.map((p) => p[0] * ca + p[1] * sa), V = poly.map((p) => -p[0] * sa + p[1] * ca);
      let v0 = Infinity, v1 = -Infinity;
      for (const v of V) { if (v < v0) v0 = v; if (v > v1) v1 = v; }
      const out = [];
      let flip = rand() < 0.5, v = v0 + gap * (0.2 + rand() * 0.5);
      slop = slop == null ? gap * 0.9 : slop;
      const bow = (rand() - 0.5) * 0.14;
      while (v < v1) {
        let a = Infinity, b = -Infinity;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, va = V[i], vb = V[j];
          if ((va <= v && vb > v) || (vb <= v && va > v)) {
            const u = U[i] + ((v - va) / (vb - va)) * (U[j] - U[i]);
            if (u < a) a = u; if (u > b) b = u;
          }
        }
        if (b > a) {
          const ua = a + gauss(rand) * slop, ub = b + gauss(rand) * slop;
          const vv = v + gauss(rand) * gap * 0.12;
          const p = flip ? [ub, (ua + ub) / 2, ua] : [ua, (ua + ub) / 2, ub];
          let sag = (ub - ua) * (bow + gauss(rand) * 0.015);
          sag = Math.max(-gap * 0.8, Math.min(gap * 0.8, sag));
          p.forEach((u, m) => { const w = m === 1 ? vv + sag : vv; out.push([u * ca - w * sa, u * sa + w * ca]); });
          flip = !flip;
        }
        v += gap * (0.72 + rand() * 0.56);
      }
      return out;
    },
    // looping scribble that travels across a polygon in direction phi: the coil fill
    coil(poly, phi, pitch, rand) {
      const ct = Math.cos(phi), st = Math.sin(phi), n = poly.length;
      const V = poly.map((p) => p[0] * ct + p[1] * st), U = poly.map((p) => -p[0] * st + p[1] * ct);
      let v0 = Infinity, v1 = -Infinity;
      for (const v of V) { if (v < v0) v0 = v; if (v > v1) v1 = v; }
      const out = [], R = pitch * 0.8, ph0 = rand() * 6.283, sd = (rand() * 1e5) | 0;
      for (let v = v0 + R * 0.5; v <= v1 - R * 0.5; v += pitch / 36) {
        let a = Infinity, b = -Infinity;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, va = V[i], vb = V[j];
          if ((va <= v && vb > v) || (vb <= v && va > v)) {
            const u = U[i] + ((v - va) / (vb - va)) * (U[j] - U[i]);
            if (u < a) a = u; if (u > b) b = u;
          }
        }
        if (!(b > a)) continue;
        const ph = ph0 + (6.283 * (v - v0)) / pitch;
        const half = ((b - a) / 2) * (0.74 + 0.3 * vnoise(v / pitch, 0.5, sd));
        const u = (a + b) / 2 + Math.sin(ph) * half, vv = v + Math.cos(ph) * R;
        out.push([vv * ct - u * st, vv * st + u * ct]);
      }
      return out;
    },
    // spiky tuft radiating from a base point
    tuft(bx, by, angle, spread, len, count, rand) {
      const out = [[bx, by]];
      for (let i = 0; i < count; i++) {
        const a = angle + (i / (count - 1) - 0.5) * spread + gauss(rand) * 0.05;
        const l = len * (0.6 + rand() * 0.55);
        out.push([bx + Math.sin(a) * l, by - Math.cos(a) * l]);
        out.push([bx + gauss(rand) * 5, by + gauss(rand) * 4]);
      }
      return out;
    }
  };

  // ---------- the hand ----------
  const HAND = {
    speed: 4.2,    // how fast the intention moves, px per tick
    omega: 0.5,    // how tightly the hand follows it (higher = stiffer)
    zeta: 0.74,    // damping (lower = more overshoot)
    slow: 0.8,     // how much the hand brakes into corners
    wobble: 1.6,   // slow drift off the intended line, px
    tremor: 0.28,  // fine shake, px
    jitter: 1.6,   // error in where the whole mark lands, px
    P: 0.8,        // pressure
    pvar: 0.16,    // pressure wander along the stroke
    flick: 0       // 1 = lifts off while still moving, leaving a tapered tail
  };
  /* A point (the intention) runs along the ideal path, braking into corners.
   * The pen is a damped mass pulled towards it. That one mechanism rounds
   * corners, overshoots reversals and eases in from rest. */
  function hand(path, o, rand) {
    const pts = resample(path, 1), n = pts.length / 2;
    const seed = (rand() * 1e6) | 0;
    // the whole mark lands slightly off: shifted, turned and scaled
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) { cx += pts[2 * i]; cy += pts[2 * i + 1]; }
    cx /= n; cy /= n;
    const loose = o.jitter / 1.6;
    const gx = gauss(rand) * o.jitter, gy = gauss(rand) * o.jitter;
    const ga = gauss(rand) * 0.01 * loose, gs = 1 + gauss(rand) * 0.012 * loose;
    const ca = Math.cos(ga) * gs, sa = Math.sin(ga) * gs;
    for (let i = 0; i < n; i++) {
      const x = pts[2 * i] - cx, y = pts[2 * i + 1] - cy;
      pts[2 * i] = cx + x * ca - y * sa + gx; pts[2 * i + 1] = cy + x * sa + y * ca + gy;
    }
    // turning angle around each point, for braking
    const W = 6, turn = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - W), b = Math.min(n - 1, i + W);
      const ux = pts[2 * i] - pts[2 * a], uy = pts[2 * i + 1] - pts[2 * a + 1];
      const vx = pts[2 * b] - pts[2 * i], vy = pts[2 * b + 1] - pts[2 * i + 1];
      const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (lu < 1e-6 || lv < 1e-6) continue;
      const c = (ux * vx + uy * vy) / (lu * lv);
      turn[i] = Math.acos(c > 1 ? 1 : c < -1 ? -1 : c);
    }
    const dt = 0.25, w2 = o.omega * o.omega, dmp = 2 * o.zeta * o.omega;
    const lag = (2 * o.zeta * o.speed) / o.omega;   // how far the pen trails at full speed
    const flickLen = Math.min(30 * o.flick, n * 0.6);
    const ex = pts[2 * n - 2], ey = pts[2 * n - 1];
    const eb = Math.max(0, n - 6);
    let edx = ex - pts[2 * eb], edy = ey - pts[2 * eb + 1];
    const el = Math.hypot(edx, edy) || 1; edx /= el; edy /= el;
    let ti = 0, px = pts[0], py = pts[1], vx = 0, vy = 0, tail = 0, trav = 0;
    const out = [];
    for (let guard = 0; guard < 200000; guard++) {
      const i0 = Math.min(n - 1, Math.floor(ti)), i1 = Math.min(n - 1, i0 + 1), f = ti - i0;
      let tx = pts[2 * i0] + (pts[2 * i1] - pts[2 * i0]) * f;
      let ty = pts[2 * i0 + 1] + (pts[2 * i1 + 1] - pts[2 * i0 + 1]) * f;
      if (ti > n - 1) { tx = ex + edx * (ti - n + 1); ty = ey + edy * (ti - n + 1); }
      tx += (vnoise(ti / 70, 0.5, seed) - 0.5) * 2 * o.wobble + (vnoise(ti / 260, 0.5, seed + 6) - 0.5) * 3.4 * o.wobble + (vnoise(ti / 5, 0.5, seed + 1) - 0.5) * 2 * o.tremor;
      ty += (vnoise(ti / 70, 0.5, seed + 2) - 0.5) * 2 * o.wobble + (vnoise(ti / 260, 0.5, seed + 7) - 0.5) * 3.4 * o.wobble + (vnoise(ti / 5, 0.5, seed + 3) - 0.5) * 2 * o.tremor;
      vx += (w2 * (tx - px) - dmp * vx) * dt; vy += (w2 * (ty - py) - dmp * vy) * dt;
      px += vx * dt; py += vy * dt;
      const sp = Math.hypot(vx, vy);
      trav += sp * dt;
      // slower = heavier, so reversals come out dark and fast middles come out light
      let p = o.P * (1 + o.pvar * (vnoise(trav * 0.018, 0.5, seed + 5) - 0.5) * 2);
      let sf = 1.14 - 0.17 * (sp / o.speed);
      p *= sf < 0.78 ? 0.78 : sf > 1.14 ? 1.14 : sf;
      p *= 0.72 + 0.28 * Math.min(1, trav / 5);
      if (flickLen > 0) {
        // the hand keeps moving through the end of the mark and lifts on the way
        ti += (o.speed / (1 + o.slow * turn[i0] * turn[i0])) * dt;
        const rem = n - 1 - (ti - lag);
        if (rem < flickLen) p *= Math.max(0, rem / flickLen);
        if (rem <= 0) break;
        out.push(px, py, p);
      } else if (ti < n - 1) {
        ti += (o.speed / (1 + o.slow * turn[i0] * turn[i0])) * dt;
        if (ti > n - 1) ti = n - 1;
        out.push(px, py, p);
      } else {
        tail += dt;
        out.push(px, py, p);
        if (Math.hypot(ex - px, ey - py) < 2.2 || tail > 9) break;
      }
    }
    return new Float32Array(out);
  }

  // Studies and hand settings are written in sheet units: a 1120 x 1400 sheet.
  const SHEET_W = 1120, SHEET_H = 1400;

  // ---------- playback ----------
  /* settings: global dials applied on top of every gesture
   *   pressure, tip, tooth, streak, wobble (multipliers / overrides) */
  class Player {
    constructor(paper, gestures, settings, seed) {
      this.paper = paper;
      const st = settings || {}, rand = rng(seed || 1);
      const sc = (this.scale = paper.w / SHEET_W);
      this.items = gestures.map((g, k) => {
        const ho = Object.assign({}, HAND, g.hand || {});
        const loose = st.wobble == null ? 1 : st.wobble;
        ho.wobble *= loose; ho.tremor *= loose; ho.jitter *= loose;
        ho.omega = ho.omega / (0.55 + 0.45 * loose);
        ho.zeta = ho.zeta / (0.7 + 0.3 * loose);
        ho.P *= st.pressure == null ? 1 : st.pressure;
        const cr = Object.assign({}, CRAYON, g.crayon || {});
        cr.color = typeof g.color === 'string' ? PALETTE[g.color] : g.color || cr.color;
        cr.radius *= (st.tip == null ? 1 : st.tip) * sc;
        if (st.tooth != null) cr.tooth = st.tooth;
        if (st.streak != null) cr.streak = st.streak;
        return { samples: hand(g.path, ho, rand), crayon: cr, seed: (seed || 1) * 131 + k * 17 };
      });
      this.gi = 0; this.si = 0; this.stroke = null; this.rest = 0;
      this.total = this.items.reduce((a, it) => a + it.samples.length / 3, 0);
      this.done = 0;
    }
    // draw up to `budget` samples; returns true once everything is on the page
    step(budget) {
      while (budget > 0 && this.gi < this.items.length) {
        if (this.rest > 0) { const r = Math.min(this.rest, budget); this.rest -= r; budget -= r; continue; }
        const it = this.items[this.gi], n = it.samples.length / 3;
        if (!this.stroke) this.stroke = new Stroke(this.paper, it.crayon, it.seed);
        const end = Math.min(n, this.si + Math.ceil(budget));
        for (let i = this.si; i < end; i++) {
          if ((i & 1) === 0 || i === n - 1) this.stroke.to(it.samples[3 * i] * this.scale, it.samples[3 * i + 1] * this.scale, it.samples[3 * i + 2]);
        }
        budget -= end - this.si; this.done += end - this.si; this.si = end;
        if (this.si >= n) { this.stroke.end(); this.stroke = null; this.si = 0; this.gi++; this.rest = 28; }
      }
      return this.gi >= this.items.length;
    }
  }

  // ---------- studies ----------
  // Each study returns a list of gestures: { path, color, hand, crayon }.
  const Studies = {
    blank() { return []; },

    marks(rand) {
      const g = [];
      // pressure ladder
      [0.3, 0.45, 0.62, 0.82, 1.08].forEach((P, i) => {
        g.push({ path: Path.line(90, 150 + i * 58, 520, 142 + i * 58), color: 'blue', hand: { P } });
      });
      // running loops
      const loops = [];
      for (let i = 0; i <= 150; i++) {
        const t = i / 150, a = t * 6.283185307 * 6.5;
        loops.push([610 + t * 380 + Math.sin(a) * 30, 190 - Math.cos(a) * 44 + t * 10]);
      }
      g.push({ path: loops, color: 'violet', hand: { P: 0.78, speed: 5 } });
      // a lazy wave
      const wave = [];
      for (let i = 0; i <= 9; i++) wave.push([605 + i * 46, 318 + (i % 2 ? -30 : 26)]);
      g.push({ path: Path.curve(wave), color: 'pink', hand: { P: 0.9 } });
      // flicked ticks
      for (let i = 0; i < 9; i++) {
        const x = 620 + i * 46 + gauss(rand) * 6, y = 420 + gauss(rand) * 8, a = -0.9 + gauss(rand) * 0.25;
        g.push({ path: Path.line(x, y, x + Math.cos(a) * 44, y + Math.sin(a) * 44), color: 'orange', hand: { P: 1.0, speed: 7, flick: 1, wobble: 0.6 } });
      }
      // three scribble fills: light and open, medium, heavy and tight
      g.push({ path: Path.zig(Path.rect(90, 500, 250, 230), -0.5, 17, rand), color: 'sky', hand: { P: 0.5, speed: 7, omega: 0.42, zeta: 0.62 } });
      g.push({ path: Path.zig(Path.rect(430, 500, 250, 230), -0.62, 11, rand), color: 'red', hand: { P: 0.74, speed: 6.5, omega: 0.42, zeta: 0.62 } });
      g.push({ path: Path.zig(Path.rect(770, 500, 250, 230), -0.4, 6.5, rand), color: 'forest', hand: { P: 1.0, speed: 5.5, omega: 0.46, zeta: 0.66 } });
      // layering: yellow under blue, yellow under pink, a violet/magenta cross-hatch
      g.push({ path: Path.zig(Path.rect(90, 830, 250, 210), -0.3, 7, rand), color: 'yellow', hand: { P: 0.9, speed: 6 } });
      g.push({ path: Path.zig(Path.rect(190, 870, 190, 210), -1.0, 8, rand), color: 'sky', hand: { P: 0.72, speed: 6 } });
      g.push({ path: Path.zig(Path.rect(430, 830, 250, 210), -0.25, 7, rand), color: 'yellow', hand: { P: 0.9, speed: 6 } });
      g.push({ path: Path.zig(Path.rect(520, 880, 200, 200), -1.15, 8.5, rand), color: 'pink', hand: { P: 0.7, speed: 6 } });
      g.push({ path: Path.zig(Path.rect(770, 830, 250, 230), -0.75, 13, rand), color: 'violet', hand: { P: 0.7, speed: 6.5 } });
      g.push({ path: Path.zig(Path.rect(770, 830, 250, 230), 0.72, 14, rand), color: 'magenta', hand: { P: 0.62, speed: 6.5 } });
      // restated outlines
      g.push({ path: Path.ellipse(190, 1230, 82, 78, 0.1, -1.9, 2.25), color: 'black', hand: { P: 0.7, wobble: 3, jitter: 2 } });
      g.push({ path: Path.leaf(360, 1310, 560, 1150, 46, 0.15), color: 'green', hand: { P: 0.85 } });
      g.push({ path: Path.line(368, 1304, 540, 1168), color: 'forest', hand: { P: 0.6, speed: 6, flick: 0.6 } });
      g.push({ path: Path.tuft(700, 1320, -0.1, 1.5, 150, 9, rand), color: 'forest', hand: { P: 0.8, speed: 7.5, omega: 0.6, slow: 1.4 } });
      g.push({ path: Path.zig(Path.ellipse(920, 1280, 120, 22, 0, 0, 1), 0.03, 9, rand, 14), color: 'brown', hand: { P: 0.55, speed: 7 } });
      return g;
    },

    sprig(rand) {
      const g = [], base = [548, 1188];
      // ground: two loose passes of sideways hatching
      g.push({ path: Path.zig(Path.ellipse(560, 1200, 300, 30, 0, 0, 1), 0.02, 10, rand, 26), color: 'sky', hand: { P: 0.42, speed: 8 } });
      g.push({ path: Path.zig(Path.ellipse(600, 1212, 250, 24, 0, 0, 1), -0.03, 12, rand, 26), color: 'yellow', hand: { P: 0.5, speed: 8 } });
      const flowers = [
        { tip: [338, 470], bend: -70, fill: 'pink', over: 'magenta', line: 'red', w: 96, h: 128 },
        { tip: [592, 318], bend: 34, fill: 'orange', over: 'red', line: 'red', w: 104, h: 140 },
        { tip: [812, 520], bend: 80, fill: 'violet', over: 'blue', line: 'blue', w: 92, h: 122 }
      ];
      const stems = flowers.map((f) => {
        const mx = (base[0] + f.tip[0]) / 2 + f.bend, my = (base[1] + f.tip[1]) / 2;
        return [base, [(base[0] * 2 + mx) / 3 + f.bend * 0.1, (base[1] * 2 + my) / 3], [mx, my], [(f.tip[0] * 2 + mx) / 3, (f.tip[1] * 2 + my) / 3 + 20], [f.tip[0], f.tip[1] + f.h * 0.42]];
      });
      // stems, each stated twice the way a hand restates a line
      stems.forEach((cp) => {
        const up = Path.curve(cp);
        g.push({ path: up, color: 'green', hand: { P: 0.86, jitter: 2.4, wobble: 2.2 } });
        g.push({ path: up.slice().reverse(), color: 'forest', hand: { P: 0.7, jitter: 3, wobble: 2.6, speed: 5 } });
      });
      // leaves: outline, a quick fill, a midrib
      const leaves = [[0, 0.34, -1, 150, 34], [1, 0.3, 1, 170, 38], [2, 0.42, 1, 150, 32], [1, 0.52, -1, 120, 28], [0, 0.6, 1, 110, 26]];
      leaves.forEach(([si, t, side, len, wd]) => {
        const c = Path.curve(stems[si]), k = Math.floor(t * (c.length - 1));
        const b = c[k], d = c[Math.min(c.length - 1, k + 3)];
        const a = Math.atan2(d[1] - b[1], d[0] - b[0]) + side * (0.75 + gauss(rand) * 0.12);
        const tip = [b[0] + Math.cos(a) * len, b[1] + Math.sin(a) * len];
        const lf = Path.leaf(b[0], b[1], tip[0], tip[1], wd, 0.2 * side);
        g.push({ path: Path.zig(lf, a + 0.45, 8.5, rand, 5), color: 'lime', hand: { P: 0.62, speed: 6.5 } });
        g.push({ path: lf, color: 'green', hand: { P: 0.88, wobble: 2 } });
        g.push({ path: Path.line(b[0], b[1], b[0] + Math.cos(a) * len * 0.86, b[1] + Math.sin(a) * len * 0.86), color: 'forest', hand: { P: 0.66, speed: 6, flick: 0.7 } });
      });
      // buds: scribble, a second colour scribbled across, a restated outline, sepals
      flowers.forEach((f, i) => {
        const cp = stems[i], n = cp.length;
        const rot = Math.atan2(f.tip[0] - cp[n - 2][0], -(f.tip[1] - cp[n - 2][1])) * 0.6;
        const egg = Path.egg(f.tip[0], f.tip[1], f.w, f.h, rot);
        g.push({ path: Path.zig(egg, rot - 1.1, 7, rand, 7), color: f.fill, hand: { P: 0.84, speed: 6 } });
        g.push({ path: Path.zig(egg, rot + 0.35, 13, rand, 8), color: f.over, hand: { P: 0.6, speed: 7 } });
        const ring = egg.concat(egg.slice(0, 10));
        g.push({ path: Path.curve(ring), color: f.line, hand: { P: 0.8, wobble: 2.6, jitter: 2.5 } });
        // sepals cup the bud from the stem end
        const bx = f.tip[0] - Math.sin(rot) * f.h * 0.5, by = f.tip[1] + Math.cos(rot) * f.h * 0.5;
        [-0.8, 0.04, 0.82].forEach((off) => {
          const a = rot + off, len = f.h * (0.42 + rand() * 0.16);
          const lf = Path.leaf(bx, by, bx + Math.sin(a) * len, by - Math.cos(a) * len, f.w * 0.17, 0);
          g.push({ path: lf, color: 'forest', hand: { P: 0.9, wobble: 1.6 } });
        });
      });
      // a tuft at the foot and a few stray ticks
      g.push({ path: Path.tuft(base[0] + 6, base[1] + 4, 0, 2.2, 150, 11, rand), color: 'forest', hand: { P: 0.82, speed: 7.5, omega: 0.6, slow: 1.4 } });
      const tickCols = ['yellow', 'violet', 'pink', 'sky'];
      for (let i = 0; i < 12; i++) {
        const x = 140 + rand() * 840, y = 170 + rand() * 760, a = rand() * 6.28;
        g.push({ path: Path.curve([[x, y], [x + Math.cos(a) * 10, y + Math.sin(a) * 10 - 4], [x + Math.cos(a) * 20, y + Math.sin(a) * 20]]), color: tickCols[i % 4], hand: { P: 0.85, speed: 6, flick: 0.8, wobble: 0.5 } });
      }
      return g;
    }
  };


  // ---------- flower vocabulary ----------
  // Palettes name crayons by role, so one arrangement can be drawn in any of them.
  const PALETTES = {
    mixed: { stem: ['green', 'forest'], leaf: 'lime', heads: [['pink', 'magenta', 'red'], ['orange', 'red', 'crimson'], ['violet', 'blue', 'blue'], ['yellow', 'orange', 'orange'], ['red', 'crimson', 'crimson']], vessel: 'sky', tie: 'red', pot: ['orange', 'brown'], ground: ['sky', 'yellow'], ticks: ['yellow', 'violet', 'pink', 'sky'], centre: ['yellow', 'orange'] },
    cool: { stem: ['green', 'teal'], leaf: 'mint', heads: [['sky', 'blue', 'blue'], ['lilac', 'violet', 'blue'], ['blue', 'violet', 'blue'], ['mint', 'teal', 'teal']], vessel: 'sky', tie: 'blue', pot: ['sky', 'blue'], ground: ['sky', 'mint'], ticks: ['lime', 'sky', 'lilac'], centre: ['yellow', 'lime'] },
    rosy: { stem: ['green', 'forest'], leaf: 'lime', heads: [['pink', 'magenta', 'crimson'], ['peach', 'pink', 'red'], ['pink', 'red', 'red'], ['magenta', 'crimson', 'crimson']], vessel: 'mint', tie: 'crimson', pot: ['peach', 'red'], ground: ['pink', 'mint'], ticks: ['pink', 'lime', 'peach'], centre: ['yellow', 'orange'] },
    primary: { stem: ['green', 'forest'], leaf: 'green', heads: [['red', 'crimson', 'black'], ['yellow', 'orange', 'brown'], ['blue', 'blue', 'black'], ['orange', 'red', 'brown']], vessel: 'blue', tie: 'yellow', pot: ['red', 'brown'], ground: ['yellow', 'sky'], ticks: ['red', 'yellow', 'blue'], centre: ['yellow', 'black'] },
    dusk: { stem: ['teal', 'forest'], leaf: 'green', heads: [['violet', 'blue', 'blue'], ['magenta', 'violet', 'violet'], ['lilac', 'magenta', 'violet'], ['peach', 'orange', 'crimson']], vessel: 'lilac', tie: 'orange', pot: ['violet', 'blue'], ground: ['lilac', 'peach'], ticks: ['yellow', 'peach', 'lilac'], centre: ['yellow', 'orange'] }
  };
  function add(g, path, color, hand) { if (path && path.length > 1) g.push({ path, color, hand }); }
  // local frame at (x0,y0): lx to the right, ly along the axis; rot 0 points up the sheet
  function frame(x0, y0, rot) {
    const c = Math.cos(rot), s = Math.sin(rot);
    return (lx, ly) => [x0 + lx * c + ly * s, y0 + lx * s - ly * c];
  }
  const pick = (rand, arr) => arr[Math.floor(rand() * arr.length) % arr.length];
  const between = (rand, a, b) => a + rand() * (b - a);

  // Flower heads. Each sits on a stem end at (x,y), pointing along rot, about s tall.
  // c = [fill, second layer, line], P = palette.
  const Heads = {
    bud(g, x, y, rot, s, c, P, rand) {
      const F = frame(x, y, rot), w = s * 0.74, ctr = F(0, s * 0.46);
      const egg = Path.egg(ctr[0], ctr[1], w, s, rot);
      add(g, Path.coil(egg, rot - Math.PI / 2, s * 0.2, rand), c[0], { P: 0.82, speed: 6.5, wobble: 1, jitter: 1.4 });
      add(g, Path.zig(egg, rot + 0.5 + rand() * 0.5, s * 0.15, rand, s * 0.06), c[1], { P: 0.58, speed: 7, jitter: 1.5 });
      add(g, Path.curve(egg.concat(egg.slice(0, 9))), c[2], { P: 0.8, wobble: 2.2, jitter: 2.2 });
      [-0.8, 0.04, 0.82].forEach((off) => {
        const a = rot + off, len = s * (0.4 + rand() * 0.16);
        add(g, Path.leaf(x, y, x + Math.sin(a) * len, y - Math.cos(a) * len, w * 0.17, 0), P.stem[1], { P: 0.9, wobble: 1.4, jitter: 1.2 });
      });
    },
    tulip(g, x, y, rot, s, c, P, rand) {
      const F = frame(x, y, rot), w = s * 0.82, h = s * 0.98, k = () => 1 + gauss(rand) * 0.05;
      const base = F(0, 0), lt = F(-0.4 * w, h * k()), mt = F(0, 1.08 * h * k()), rt = F(0.42 * w, 0.97 * h * k());
      const left = Path.curve([base, F(-0.4 * w, 0.2 * h), F(-0.5 * w * k(), 0.6 * h), lt]);
      const right = Path.curve([rt, F(0.5 * w * k(), 0.58 * h), F(0.38 * w, 0.2 * h), base]);
      const outline = left.concat([F(-0.19 * w, 0.7 * h), mt, F(0.19 * w, 0.7 * h)], right);
      add(g, Path.zig(outline, rot - Math.PI / 2 + 0.25, s * 0.085, rand, s * 0.05), c[0], { P: 0.84, speed: 6.5 });
      add(g, Path.zig(outline, rot + 0.9, s * 0.18, rand, s * 0.06), c[1], { P: 0.56, speed: 7 });
      add(g, outline, c[2], { P: 0.82, wobble: 1.6, jitter: 1.8, slow: 1.2 });
      add(g, Path.curve([mt, F(0.04 * w, 0.6 * h), F(-0.03 * w, 0.28 * h)]), c[2], { P: 0.6, flick: 0.7, speed: 6 });
    },
    daisy(g, x, y, rot, s, c, P, rand) {
      const F = frame(x, y, rot), r = s * 0.62, n = 6 + Math.floor(rand() * 4), tilt = between(rand, 0.6, 1);
      const ctr = F(0, s * 0.14), a0 = rand() * 6.283;
      let petals = [];
      for (let i = 0; i < n; i++) {
        const a = a0 + (i / n) * 6.283 + gauss(rand) * 0.08, len = r * between(rand, 0.85, 1.15);
        const tip = F(Math.cos(a) * len, s * 0.14 + Math.sin(a) * len * tilt);
        petals = petals.concat(Path.leaf(ctr[0], ctr[1], tip[0], tip[1], len * 0.27, 0));
      }
      add(g, petals, c[0], { P: 0.88, speed: 5.5, wobble: 1, jitter: 1.5, slow: 0.6 });
      add(g, petals, c[2], { P: 0.5, speed: 6.5, wobble: 2, jitter: 3, slow: 0.5 });
      const eye = Path.ellipse(ctr[0], ctr[1], r * 0.27, r * 0.27 * tilt, rot, 0, 1);
      add(g, Path.coil(eye, rand() * 3.14, r * 0.14, rand), P.centre[0], { P: 0.95, speed: 5, wobble: 0.6, jitter: 1 });
      add(g, Path.ellipse(ctr[0], ctr[1], r * 0.27, r * 0.27 * tilt, rot, rand() * 6.283, 1.25), P.centre[1], { P: 0.78, wobble: 1.2, jitter: 1.2 });
    },
    pom(g, x, y, rot, s, c, P, rand) {
      const F = frame(x, y, rot), r = s * 0.43, ctr = F(0, r * 0.95);
      const circ = Path.ellipse(ctr[0], ctr[1], r, r * between(rand, 0.88, 1), rot, 0, 1);
      add(g, Path.coil(circ, rand() * 3.14, r * 0.42, rand), c[0], { P: 0.82, speed: 6.5 });
      add(g, Path.zig(circ, rand() * 3, r * 0.38, rand, r * 0.1), c[1], { P: 0.5, speed: 7 });
      const sp = [], turns = between(rand, 2.4, 3.4), a0 = rand() * 6.283;
      for (let i = 0; i <= 90; i++) {
        const t = i / 90, a = a0 + t * turns * 6.283, rr = r * (0.1 + 0.95 * t);
        sp.push([ctr[0] + Math.cos(a) * rr, ctr[1] + Math.sin(a) * rr * 0.95]);
      }
      add(g, sp, c[2], { P: 0.78, wobble: 2, jitter: 2, speed: 5 });
    },
    spike(g, x, y, rot, s, c, P, rand) {
      const F = frame(x, y, rot), len = s * 1.7, m = 11 + Math.floor(rand() * 5), amp = s * 0.3;
      [[c[0], 0.9], [c[1], 0.6]].forEach(([col, pp], pass) => {
        const pts = [];
        for (let i = 0; i <= m; i++) {
          const t = (i + pass * rand() * 0.6) / m;
          pts.push(F((i % 2 ? 1 : -1) * amp * (1 - 0.72 * t) * between(rand, 0.75, 1.25), -s * 0.15 + t * len));
        }
        add(g, pts, col, { P: pp, speed: 6.5, omega: 0.6, slow: 1.2, wobble: 0.8, jitter: 1.5 });
      });
    },
    spray(g, x, y, rot, s, c, P, rand) {
      const k = 3 + Math.floor(rand() * 3);
      for (let i = 0; i < k; i++) {
        const a = rot + (i / (k - 1) - 0.5) * 1.5 + gauss(rand) * 0.1, len = s * between(rand, 0.55, 1.05);
        const ex = x + Math.sin(a) * len, ey = y - Math.cos(a) * len, r = s * between(rand, 0.1, 0.16);
        add(g, Path.curve([[x, y], [(x + ex) / 2 + gauss(rand) * 4, (y + ey) / 2 + gauss(rand) * 4], [ex, ey]]), P.stem[0], { P: 0.7, speed: 6 });
        add(g, Path.ellipse(ex + Math.sin(a) * r, ey - Math.cos(a) * r, r, r, 0, rand() * 6.283, 1.6), c[0], { P: 0.88, wobble: 0.8, jitter: 1 });
      }
    }
  };
  const HEAD_SIZE = { bud: [100, 132], tulip: [104, 132], daisy: [110, 150], pom: [96, 128], spike: [70, 96], spray: [70, 100] };

  function stemPath(S, via, T, bend) {
    const dx = T[0] - via[0], dy = T[1] - via[1], L = Math.hypot(dx, dy) || 1;
    const mid = [(via[0] + T[0]) / 2 - (dy / L) * bend, (via[1] + T[1]) / 2 + (dx / L) * bend];
    return Path.curve(S ? [S, via, mid, T] : [via, mid, T]);
  }
  function tipRot(path) {
    const n = path.length, a = path[n - 1], b = path[Math.max(0, n - 6)];
    return Math.atan2(a[0] - b[0], -(a[1] - b[1]));
  }
  function leafOn(g, path, t, side, len, P, rand) {
    const k = Math.min(path.length - 4, Math.max(0, Math.floor(t * (path.length - 1))));
    const b = path[k], d = path[k + 3];
    const a = Math.atan2(d[1] - b[1], d[0] - b[0]) + side * (0.72 + gauss(rand) * 0.14);
    const tip = [b[0] + Math.cos(a) * len, b[1] + Math.sin(a) * len];
    const lf = Path.leaf(b[0], b[1], tip[0], tip[1], len * between(rand, 0.2, 0.27), 0.2 * side);
    add(g, Path.zig(lf, a + 0.45, 8.5, rand, 5), P.leaf, { P: 0.62, speed: 6.5 });
    add(g, lf, P.stem[0], { P: 0.88, wobble: 2 });
    if (rand() < 0.7) add(g, Path.line(b[0], b[1], b[0] + Math.cos(a) * len * 0.86, b[1] + Math.sin(a) * len * 0.86), P.stem[1], { P: 0.66, speed: 6, flick: 0.7 });
  }
  function shadow(g, cx, y, rx, P, rand) {
    add(g, Path.zig(Path.ellipse(cx, y, rx, 28, 0, 0, 1), 0.02, 10, rand, 24), P.ground[0], { P: 0.42, speed: 8 });
    add(g, Path.zig(Path.ellipse(cx + between(rand, -40, 40), y + 10, rx * 0.8, 22, 0, 0, 1), -0.03, 12, rand, 24), P.ground[1], { P: 0.5, speed: 8 });
  }
  function ticks(g, P, rand, n) {
    for (let i = 0; i < n; i++) {
      const x = between(rand, 110, 1010), y = between(rand, 120, 900), a = rand() * 6.283;
      add(g, Path.curve([[x, y], [x + Math.cos(a) * 10, y + Math.sin(a) * 10 - 4], [x + Math.cos(a) * 20, y + Math.sin(a) * 20]]), P.ticks[i % P.ticks.length], { P: 0.85, speed: 6, flick: 0.8, wobble: 0.5 });
    }
  }
  /* Draw a set of plants. specs: [{ S, via, T, bend, leafT: [from, to] }].
   * The arrangement decides where stems run; this decides what grows on them. */
  function grow(g, specs, P, rand) {
    const kinds = ['bud', 'tulip', 'daisy', 'pom', 'spike'];
    const chosen = [];
    const want = 2 + Math.floor(rand() * 2);
    while (chosen.length < want) { const k = pick(rand, kinds); if (chosen.indexOf(k) < 0) chosen.push(k); }
    const off = Math.floor(rand() * P.heads.length);
    const plants = specs.map((sp, i) => {
      const path = stemPath(sp.S, sp.via, sp.T, sp.bend);
      const filler = specs.length > 4 && rand() < 0.2;
      return { sp, path, kind: filler ? 'spray' : pick(rand, chosen), c: P.heads[(i + off) % P.heads.length] };
    });
    plants.forEach((pl) => {
      add(g, pl.path, P.stem[0], { P: 0.86, jitter: 2.2, wobble: 2.2 });
      if (rand() < 0.65) add(g, pl.path.slice().reverse(), P.stem[1], { P: 0.68, jitter: 2.8, wobble: 2.6, speed: 5 });
    });
    plants.forEach((pl) => {
      const n = rand() < 0.25 ? 0 : rand() < 0.6 ? 1 : 2;
      let side = rand() < 0.5 ? -1 : 1;
      for (let i = 0; i < n; i++) {
        leafOn(g, pl.path, between(rand, pl.sp.leafT[0], pl.sp.leafT[1]), side, between(rand, 70, 140), P, rand);
        side = -side;
      }
    });
    plants.forEach((pl) => {
      const T = pl.path[pl.path.length - 1], sz = HEAD_SIZE[pl.kind];
      Heads[pl.kind](g, T[0], T[1], tipRot(pl.path), between(rand, sz[0], sz[1]), pl.c, P, rand);
    });
  }
  function blade(g, x, y, a, len, P, rand) {
    const k = gauss(rand) * 0.25;
    add(g, Path.curve([[x, y], [x + Math.sin(a + k) * len * 0.5, y - Math.cos(a + k) * len * 0.5], [x + Math.sin(a) * len, y - Math.cos(a) * len]]), P.stem[1], { P: 0.84, speed: 6.5, flick: 0.8, wobble: 1.4 });
  }
  // stems that fan out above a pinch point and cross below it
  function fan(rand, pinch, n, A, lenLo, lenHi, below) {
    const order = [];
    for (let i = 0; i < n; i++) order.push(n === 1 ? 0 : (i / (n - 1) - 0.5) * 2);
    return order.map((u) => {
      const a = u * A + gauss(rand) * 0.05;
      const len = between(rand, lenLo, lenHi) * (1 - 0.3 * Math.abs(u));
      return {
        a, u,
        via: [pinch[0] + u * below.neck, pinch[1] + gauss(rand) * 5],
        T: [pinch[0] + Math.sin(a) * len, pinch[1] - Math.cos(a) * len],
        S: below.start(u),
        bend: Math.max(-48, Math.min(48, a * 46 + gauss(rand) * 14)),
        leafT: below.leafT
      };
    });
  }

  const Arrange = {
    jar(g, P, rand) {
      const cx = 560 + gauss(rand) * 12, base = 1215, h = between(rand, 320, 410), w = between(rand, 230, 300);
      const top = base - h, belly = rand();
      const neck = w * (0.3 + 0.12 * (1 - belly)), mid = w * (0.36 + 0.16 * belly), foot = w * (0.3 + 0.06 * (1 - belly));
      shadow(g, cx + 12, base + 8, w * 0.95, P, rand);
      const side = (k) => [[cx + k * neck * 1.12, top], [cx + k * neck, top + 0.1 * h], [cx + k * mid, top + 0.48 * h], [cx + k * mid * 0.92, top + 0.82 * h], [cx + k * foot, base]];
      add(g, Path.curve(side(-1).concat(side(1).reverse())), P.vessel, { P: 0.8, wobble: 2.6, jitter: 2 });
      add(g, Path.ellipse(cx, top, neck * 1.12, neck * 0.2, 0, rand() * 6.283, 1.15), P.vessel, { P: 0.72, wobble: 2, jitter: 2 });
      const wl = top + h * between(rand, 0.42, 0.6);
      add(g, Path.curve([[cx - mid * 0.9, wl], [cx, wl + 9], [cx + mid * 0.9, wl + 2]]), P.vessel, { P: 0.5, speed: 6 });
      const pinch = [cx, top + h * 0.06], A = between(rand, 0.5, 0.68), n = 5 + Math.floor(rand() * 4);
      const specs = fan(rand, pinch, n, A, 380, 640, { neck: neck * 0.45, leafT: [0.5, 0.8], start: (u) => [cx - u * foot * 0.8, base - h * 0.07 - rand() * 14] });
      const nb = Math.floor(rand() * 3);
      for (let i = 0; i < nb; i++) blade(g, pinch[0] + gauss(rand) * 12, pinch[1], gauss(rand) * A, between(rand, 260, 430), P, rand);
      grow(g, specs, P, rand);
      ticks(g, P, rand, 8 + Math.floor(rand() * 6));
    },
    bunch(g, P, rand) {
      const pinch = [560 + gauss(rand) * 14, between(rand, 900, 960)], A = between(rand, 0.55, 0.75), n = 6 + Math.floor(rand() * 4);
      const foot = between(rand, 210, 270);
      shadow(g, pinch[0] + 10, pinch[1] + foot + 24, 230, P, rand);
      const specs = fan(rand, pinch, n, A, 400, 650, { neck: 16, leafT: [0.48, 0.78], start: (u) => [pinch[0] - Math.sin(u * A * 0.7) * foot + gauss(rand) * 6, pinch[1] + Math.cos(u * A * 0.7) * foot + gauss(rand) * 12] });
      const nb = Math.floor(rand() * 3);
      for (let i = 0; i < nb; i++) blade(g, pinch[0] + gauss(rand) * 8, pinch[1], gauss(rand) * A, between(rand, 280, 440), P, rand);
      grow(g, specs, P, rand);
      // string: a few wraps, two loops and two tails
      add(g, Path.zig(Path.rect(pinch[0] - 36, pinch[1] - 10, 72, 26), 0.06, 6, rand, 4), P.tie, { P: 0.95, speed: 5.5 });
      [-1, 1].forEach((k) => {
        const lx = pinch[0] + k * between(rand, 84, 112), ly = pinch[1] - between(rand, 10, 50);
        add(g, Path.leaf(pinch[0], pinch[1] + 2, lx, ly, between(rand, 26, 36), 0.3 * k), P.tie, { P: 0.9, wobble: 1.6, jitter: 1.6 });
        const tx = pinch[0] + k * between(rand, 46, 92), ty = pinch[1] + between(rand, 96, 150);
        add(g, Path.curve([[pinch[0], pinch[1] + 4], [pinch[0] + k * 14, pinch[1] + 50], [tx, ty]]), P.tie, { P: 0.88, flick: 0.5, wobble: 1.8 });
      });
      ticks(g, P, rand, 8 + Math.floor(rand() * 6));
    },
    pot(g, P, rand) {
      const cx = 560 + gauss(rand) * 12, rimTop = between(rand, 900, 940), ph = between(rand, 240, 285), wt = between(rand, 300, 360);
      const base = rimTop + ph, rimH = 46;
      shadow(g, cx + 12, base + 8, wt * 0.7, P, rand);
      const body = [[cx - wt / 2 + 12, rimTop + rimH - 4], [cx + wt / 2 - 12, rimTop + rimH - 4], [cx + wt * 0.33, base], [cx - wt * 0.33, base]];
      const rim = Path.rect(cx - wt / 2 - 12, rimTop, wt + 24, rimH);
      add(g, Path.zig(body, -0.5, 8, rand), P.pot[0], { P: 0.82, speed: 6.5 });
      add(g, Path.zig(body, 0.6, 17, rand), P.pot[1], { P: 0.5, speed: 7 });
      add(g, Path.zig(rim, 0.03, 7, rand, 6), P.pot[0], { P: 0.9, speed: 6 });
      add(g, body.concat([body[0], body[1]]), P.pot[1], { P: 0.82, wobble: 2.2, jitter: 2 });
      add(g, rim.concat([rim[0], rim[1]]), P.pot[1], { P: 0.82, wobble: 2, jitter: 2 });
      const A = between(rand, 0.6, 0.85), n = 5 + Math.floor(rand() * 4);
      const specs = fan(rand, [cx, rimTop + 6], n, A, 330, 620, { neck: wt * 0.36, leafT: [0.15, 0.6], start: () => null });
      // vines trailing over the rim
      [-1, 1].forEach((k) => {
        if (rand() < 0.25) return;
        const x0 = cx + k * wt * 0.3, drop = between(rand, 200, 300);
        const vine = Path.curve([[x0, rimTop + 6], [cx + k * (wt * 0.5 + 34), rimTop + 34], [cx + k * (wt * 0.5 + 54), rimTop + drop * 0.6], [cx + k * (wt * 0.5 + 30) + gauss(rand) * 14, rimTop + drop]]);
        add(g, vine, P.stem[0], { P: 0.82, wobble: 2.4, jitter: 2 });
        let sd = k;
        for (let t = 0.3; t < 0.98; t += between(rand, 0.14, 0.22)) { leafOn(g, vine, t, sd, between(rand, 34, 52), P, rand); sd = -sd; }
      });
      grow(g, specs, P, rand);
      ticks(g, P, rand, 6 + Math.floor(rand() * 6));
    },
    meadow(g, P, rand) {
      const by = between(rand, 1130, 1175), n = 5 + Math.floor(rand() * 4);
      add(g, Path.zig(Path.ellipse(560, by + 20, 440, 32, 0, 0, 1), 0.02, 9, rand, 26), 'brown', { P: 0.6, speed: 8 });
      add(g, Path.zig(Path.ellipse(560 + gauss(rand) * 30, by + 30, 380, 24, 0, 0, 1), -0.03, 13, rand, 26), P.ground[0], { P: 0.5, speed: 8 });
      const specs = [];
      for (let i = 0; i < n; i++) {
        const x = 190 + (i + 0.5) * (740 / n) + gauss(rand) * 22, a = gauss(rand) * 0.15, len = between(rand, 260, 780);
        const S = [x, by + gauss(rand) * 8];
        specs.push({ S: null, via: S, T: [x + Math.sin(a) * len, S[1] - Math.cos(a) * len], bend: gauss(rand) * 42, leafT: [0.1, 0.55] });
      }
      grow(g, specs, P, rand);
      const nt = 3 + Math.floor(rand() * 3);
      for (let i = 0; i < nt; i++) add(g, Path.tuft(between(rand, 170, 950), by + between(rand, 4, 16), gauss(rand) * 0.2, between(rand, 1.3, 2), between(rand, 70, 130), 6 + Math.floor(rand() * 4), rand), pick(rand, P.stem), { P: 0.8, speed: 7.5, omega: 0.6, slow: 1.4 });
      for (let i = 0; i < 5; i++) blade(g, between(rand, 160, 960), by + 6, gauss(rand) * 0.35, between(rand, 90, 210), P, rand);
      ticks(g, P, rand, 8 + Math.floor(rand() * 6));
    }
  };
  for (const kind of Object.keys(Arrange)) {
    Studies[kind] = (rand, palette) => { const g = []; Arrange[kind](g, PALETTES[palette] || PALETTES.mixed, rand); return g; };
  }

  const API = { PALETTES, Heads, SHEET_W, SHEET_H, rng, gauss, vnoise, makeGrain, PALETTE, CRAYON, HAND, Paper, Stroke, Path, hand, Player, Studies };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.Crayon = API;
})(typeof self !== 'undefined' ? self : this);
