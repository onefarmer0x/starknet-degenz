// Chart Runner physics, shared by the game page (window.RunnerSim) and the server (require), so the server can
// replay a run from its inputs and get exactly the same score. Fixed 60 steps a second, no randomness at run time:
// everything random comes from the day's seed when the course is built.
(function (root) {
  const STEP = 1 / 60, LEN = 23040, H = 380, G = 3000, JUMP = 870, JUMP2 = 730, SPEED0 = 360, SPEED1 = 500; // a run takes about 50 s
  const SEG = 240; // obstacle and coin spacing works in steps of this many units, whatever the number of candles
  // small seeded PRNG (mulberry32) so a day's course is identical everywhere
  const rng = seed => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hash = s => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

  // points: the candle opens plus the last close (oldest first). Any number of candles is stretched over the same
  // course length, so more candles just means a denser chart under your feet.
  function build(day, points) {
    const r = rng(hash(day)), n = points.length - 1, seg = LEN / n;
    const lo = Math.min(...points), hi = Math.max(...points), span = Math.max(hi - lo, hi * 0.002);
    // auto-fit like a trading chart: the price scale follows the candles around you (about 2 screens either way),
    // eased so it never jumps, so calm stretches fill the screen as well as the wild ones
    const W = Math.max(8, Math.round(2400 / seg)), rlo = [], rhi = [];
    for (let i = 0; i <= n; i++) { let a = Infinity, b = -Infinity; for (let j = Math.max(0, i - W); j <= Math.min(n, i + W); j++) { a = Math.min(a, points[j]); b = Math.max(b, points[j]); } rlo.push(a); rhi.push(b); }
    const ease = arr => arr.map((_, i) => { let s = 0, w = 0; for (let j = -W; j <= W; j++) { const q = arr[i + j]; if (q != null) { const k = W + 1 - Math.abs(j); s += q * k; w += k; } } return s / w; });
    const flo = ease(rlo), fhi = ease(rhi), fsp = flo.map((a, i) => Math.max(fhi[i] - a, fhi[i] * 0.0006));
    const toY = (p, i) => { i = Math.max(0, Math.min(n, Math.round(i))); return 70 + (p - flo[i]) / fsp[i] * (H - 170); };
    const raw = points.map((p, i) => toY(p, i));
    // the ground is the price line, lightly smoothed so second-to-second noise doesn't shake the runner
    const R = Math.max(2, Math.round(300 / seg)); // smoothing radius, in candles (about 300 course units)
    const y = raw.map((v, i) => { let s = 0, w = 0; for (let j = -R; j <= R; j++) { const q = raw[i + j]; if (q != null) { const k = R + 1 - Math.abs(j); s += q * k; w += k; } } return s / w; });
    const spikes = [], gaps = [], pads = [], coins = [];
    // obstacles come from ranking this chart's own moves: the 4 biggest drops are cliffs, the 6 biggest pumps are boost
    // pads, the next biggest drops are spikes (about one every 1.5 screens), never closer than 300 units to each other
    const d = [], idx = []; for (let i = 3; i < n - 3; i++) { d[i] = (points[i + 1] - points[i]) / span; idx.push(i); }
    const drops = idx.filter(i => d[i] < 0).sort((a, b) => d[a] - d[b]), pumps = idx.filter(i => d[i] > 0).sort((a, b) => d[b] - d[a]);
    const far = (list, x, gap) => list.every(o => Math.abs(o.x - x) >= gap);
    for (const i of drops) { if (gaps.length >= 4) break; const x = i * seg + seg * 0.35; if (x > 600 && far(gaps, x, 2400)) gaps.push({ x, w: 95 + Math.min(60, -d[i] * 160) }); }
    for (const i of pumps) { if (pads.length >= 6) break; const x = i * seg; if (x > 400 && far(pads, x, 1800)) pads.push({ x, w: 70 }); }
    const maxSpikes = Math.round(LEN / 560);
    for (const i of drops) { if (spikes.length >= maxSpikes) break; const x = i * seg + seg * 0.5; if (x > 500 && far(spikes, x, 300) && far(gaps, x, 260)) spikes.push({ x, w: 26 + r() * 12, h: 30 + r() * 22 }); } // red candles: obstacles to jump
    // flat stretches of chart still bite, and coins float along the whole run
    for (let x = 2 * SEG; x < LEN - 2 * SEG; x += SEG) {
      const a = Math.floor(x / seg), b = Math.ceil((x + SEG) / seg), flat = Math.abs(points[Math.min(n, b)] - points[a]) / span < 0.02;
      if (flat && r() < 0.5 && far(spikes, x, 300) && far(gaps, x, 260)) spikes.push({ x: x + SEG * (0.25 + r() * 0.5), w: 26 + r() * 12, h: 26 + r() * 26 });
      if (r() < 0.7) { const c = 3 + (r() * 3 | 0), cx = x + SEG * r() * 0.5, high = r() < 0.4; for (let k = 0; k < c; k++) coins.push({ x: cx + k * 34, dy: high ? 150 : 55 }); }
    }
    // keep spikes off cliff edges and pads, so every hazard is clearable
    const clear = s => !gaps.some(g => s.x + s.w > g.x - 90 && s.x < g.x + g.w + 90) && !pads.some(p => Math.abs(p.x - s.x) < 120);
    return { day, y, seg, len: LEN, toY, fromY: (y, i) => { i = Math.max(0, Math.min(n, Math.round(i))); return flo[i] + (y - 70) / (H - 170) * fsp[i]; }, spikes: spikes.filter(clear).sort((a, b) => a.x - b.x), gaps, pads, coins: coins.filter(c => !gaps.some(g => c.x > g.x - 10 && c.x < g.x + g.w + 10)) };
  }
  const groundAt = (L, x) => { const i = Math.max(0, Math.min(L.y.length - 2, Math.floor(x / L.seg))), t = x / L.seg - i; return L.y[i] + (L.y[i + 1] - L.y[i]) * Math.min(1, Math.max(0, t)); };
  const inGap = (L, x) => L.gaps.some(g => x > g.x && x < g.x + g.w);

  // a run: create, then step() once per frame with whether jump was pressed this step
  // lev: leverage. Every red candle cleared adds 1x, every dump jumped 2x (max 100x); coins are worth 25 × leverage
  const COYOTE = 7, BUFFER = 8; // steps (about 0.12 s and 0.13 s)
  function start(L) { return { L, f: 0, x: 40, y: groundAt(L, 40), vy: 0, air: false, jumps: 0, coyote: 0, buf: 0, boost: 0, coins: 0, value: 0, lev: 1, cleared: 0, gapsCleared: 0, got: new Set(), dead: false, done: false, why: '' }; }
  function step(s, jump) {
    if (s.dead || s.done) return s;
    const L = s.L; s.f++;
    if (jump) s.buf = BUFFER; else if (s.buf > 0) s.buf--;
    if (s.buf > 0) {
      const ground = !s.air || s.coyote > 0;
      if (ground) { s.vy = JUMP; s.jumps = 1; s.air = true; s.coyote = 0; s.buf = 0; }
      else if (jump && s.jumps < 2) { s.vy = JUMP2; s.jumps = 2; s.buf = 0; } // the double jump only on a fresh press
    }
    if (s.coyote > 0) s.coyote--;
    const speed = (SPEED0 + (SPEED1 - SPEED0) * Math.min(1, s.x / L.len)) * (s.boost > 0 ? 1.45 : 1);
    if (s.boost > 0) s.boost -= STEP;
    s.x += speed * STEP;
    const g = inGap(L, s.x) ? -1e9 : groundAt(L, s.x);
    if (s.air) { s.vy -= G * STEP; s.y += s.vy * STEP; if (s.y <= g && s.vy <= 0) { s.y = g; s.vy = 0; s.air = false; s.jumps = 0; } }
    else if (g < -1e8) { s.air = true; s.jumps = 1; s.coyote = COYOTE; } // ran off a cliff: a short grace to still jump properly
    else if (g < s.y - 24) { s.air = true; s.jumps = 1; s.coyote = COYOTE; } // the chart drops away steeply: fall onto it
    else s.y = g; // small dips: stay glued to the line
    if (s.y < -60) { s.dead = true; s.why = 'Fell into a dump'; }
    for (const p of L.spikes) if (s.x + 12 > p.x && s.x - 12 < p.x + p.w && s.y < groundAt(L, p.x + p.w / 2) + p.h - 4) { s.dead = true; s.why = 'Hit a red candle'; break; }
    // leverage goes up for every hazard behind you (spikes are sorted by x; gaps are few)
    if (!s.dead) {
      while (s.cleared < L.spikes.length && s.x > L.spikes[s.cleared].x + L.spikes[s.cleared].w + 12) { s.cleared++; s.lev = Math.min(100, s.lev + 1); }
      const gc = L.gaps.filter(g => s.x > g.x + g.w + 12).length; if (gc > s.gapsCleared) { s.lev = Math.min(100, s.lev + 2 * (gc - s.gapsCleared)); s.gapsCleared = gc; }
    }
    if (!s.air) for (const p of L.pads) if (s.x > p.x && s.x < p.x + p.w) s.boost = 1.6;
    for (let i = 0; i < L.coins.length; i++) { const c = L.coins[i]; if (s.got.has(i)) continue; const cy = groundAt(L, c.x) + c.dy; if (Math.abs(c.x - s.x) < 22 && Math.abs(cy - (s.y + 22)) < 34) { s.got.add(i); s.coins++; s.value += 25 * s.lev; } }
    if (s.x >= L.len - 20) s.done = true;
    return s;
  }
  const score = s => Math.round(s.x / 10) + s.value + (s.done ? 1000 : 0);
  // replay a recorded run: jumps = the step numbers (s.f after stepping) on which jump was pressed
  function replay(L, jumps, maxSteps = 60 * 600) {
    const set = new Set(jumps), s = start(L);
    while (!s.dead && !s.done && s.f < maxSteps) step(s, set.has(s.f + 1));
    return { score: score(s), coins: s.coins, lev: s.lev, progress: Math.min(1, s.x / L.len), done: s.done, steps: s.f };
  }
  const api = { STEP, SEG, LEN, H, build, start, step, score, replay, groundAt, inGap };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.RunnerSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
