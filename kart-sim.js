// Degenz Kart deterministic physics core (phase 1 of docs/onchain-time-trials-plan.md).
//
// Integer fixed-point only, so the browser, the server and a future Cairo port compute bit-identical results.
// Rules for this file:
//  - no floats in the step: every quantity is an integer scaled by S (1e4), angles are 2^20 units per turn
//  - every division goes through idiv() (truncates toward zero, exact like Cairo's integer division)
//  - gameplay randomness only from rng(seed) (mulberry32 on u32 maths); never Math.random, never sort-shuffles
//  - map data is canonical JSON (from window.__kartExport() in race.html): the sim never builds geometry itself
// Ported from race.html: stepKart (race mode, one kart, boost-only item boxes as an option, no spin/knockback), track, groundAt,
// surfaceCollide, wallHit, padCheck. One step = 1/120 s, same as the game's fixed physics step.
(function (root) {
  const S = 10000, HZ = 120, A = 1 << 20; // value scale, steps per second, angle units per full turn
  const RAD = 166886; // angle units per radian (2^20 / 2π), rounded

  // ---------- integer helpers ----------
  // integer division truncating toward zero, corrected so float rounding can never be off by one
  function idiv(a, b) {
    let q = Math.trunc(a / b);
    const r = a - q * b, sa = Math.sign(a) * Math.sign(b);
    if (r !== 0 && (r < 0) !== (a < 0)) q -= sa; // float rounded the quotient up past the true value
    else if (Math.abs(r) >= Math.abs(b)) q += sa; // or down below it
    return q;
  }
  const iabs = v => (v < 0 ? -v : v), isign = v => (v > 0 ? 1 : v < 0 ? -1 : 0), imin = Math.min, imax = Math.max;
  function isqrt(n) { // floor(sqrt(n)) for n >= 0, by Newton iteration on integers
    if (n <= 0) return 0;
    let x = Math.floor(Math.sqrt(n)); // starting guess only; corrected below so the result is exact
    while (x * x > n) x--;
    while ((x + 1) * (x + 1) <= n) x++;
    return x;
  }
  // sine table: 4096 steps per turn, values scaled by S, linear interpolation on the low 8 bits of the angle
  const SIN = Array.from({ length: 4097 }, (_, i) => Math.round(Math.sin((i / 4096) * 2 * Math.PI) * S));
  const wrap = h => ((h % A) + A) % A;
  function isin(h) { h = wrap(h); const i = h >> 8, f = h & 255; return SIN[i] + idiv((SIN[i + 1] - SIN[i]) * f, 256); }
  const icos = h => isin(h + (A >> 2));
  // atan2 in angle units: octant reduction + atan(t) ≈ t(π/4 + 0.273(1 - t)), max error ≈ 0.0038 rad
  function iatan2(y, x) {
    if (x === 0 && y === 0) return 0;
    const ax = iabs(x), ay = iabs(y), swap = ay > ax, t = swap ? idiv(ax * S, ay) : idiv(ay * S, ax);
    let a = idiv(t * (7854 + idiv(2730 * (S - t), S)), S); // radians × S, 0..π/4
    a = idiv(a * RAD, S); // to angle units
    if (swap) a = (A >> 2) - a;
    if (x < 0) a = (A >> 1) - a;
    if (y < 0) a = -a;
    return wrap(a);
  }
  // seeded RNG for gameplay draws (mulberry32, u32 maths only)
  function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (t ^ (t >>> 14)) >>> 0; }; }

  // ---------- map: canonical data from race.html's __kartExport ----------
  // map JSON: { id, N, roadW, pts: [[x, z, nx, nz, heading]...] (floats), surf: [{x,z,c,s,hx,hz,h0,h1,kick,slab}], pads: [{x,z,c,s,hx,hz}] }
  function loadMap(j) {
    const q = v => Math.round(v * S);
    return {
      id: j.id, N: j.N, roadW: q(j.roadW),
      px: j.pts.map(p => q(p[0])), pz: j.pts.map(p => q(p[1])), nx: j.pts.map(p => q(p[2])), nz: j.pts.map(p => q(p[3])), hd: j.pts.map(p => wrap(Math.round(p[4] * RAD))),
      surf: (j.surf || []).map(s => ({ x: q(s.x), z: q(s.z), c: q(s.c), s: q(s.s), hx: q(s.hx), hz: q(s.hz), h0: q(s.h0), h1: q(s.h1), kick: q(s.kick || 0), slab: q(s.slab || 0) })),
      pads: (j.pads || []).map(p => ({ x: q(p.x), z: q(p.z), c: q(p.c), s: q(p.s), hx: q(p.hx), hz: q(p.hz) })),
      boxes: boxLayout(j.N, j.pts.map(p => q(p[0])), j.pts.map(p => q(p[1])), j.pts.map(p => q(p[2])), j.pts.map(p => q(p[3]))),
    };
  }
  // item boxes: rows at 12/37/60/83 % of the lap, 4 across at -8, -2.7, 2.7, 8 m off the centre line (race.html raceBoxes order)
  function boxLayout(N, px, pz, nx, nz) {
    const out = [];
    for (const f of [12, 37, 60, 83]) { const i = idiv(f * N, 100); for (const o of [-80000, -27000, 27000, 80000]) out.push([px[i] + idiv(nx[i] * o, S), pz[i] + idiv(nz[i] * o, S)]); }
    return out;
  }
  // world → a box's local frame (same convention as race.html: lx = dx·c − dz·s, lz = dx·s + dz·c)
  const local = (o, x, z) => { const dx = x - o.x, dz = z - o.z; return [idiv(dx * o.c - dz * o.s, S), idiv(dx * o.s + dz * o.c, S)]; };

  function groundAt(M, x, z, ref) {
    let g = 0, kick = 0;
    for (const s of M.surf) {
      const [lx, lz] = local(s, x, z);
      if (iabs(lx) > s.hx || iabs(lz) > s.hz) continue;
      const y = s.h0 + idiv((lz + s.hz) * (s.h1 - s.h0), 2 * s.hz);
      if (y > g && y <= ref + 16000) { g = y; kick = s.kick; }
    }
    return [g, kick];
  }

  // ---------- kart ----------
  // stats: driver spd/acc/hnd (1..10), grid slot as in makeKart.
  // seed (uint32, ranked attempts): nudges the start by up to ±1 m and ±0.7°, so about 60% of input logs recorded under
  // another seed no longer finish (tools/kartsim/redteam.js). That is a second layer only: what stops a reused log is
  // the server binding each log to a one-time attempt token (event + wallet + expiry). A live-driven lap's time moves
  // by about ±2 frames with the nudge; best-of-N attempts evens that out.
  // opts.items (1): item boxes are on. Ranked boxes hold boosts only, so they can't touch anyone else's kart:
  // 🚀 PUMP (1.6 s) or 🌕 MOON (2.8 s, 1 in 5), drawn from the attempt's seed. Each kart sees its own boxes (3 s respawn).
  function start(M, stats, slot = 0, seed = null, opts = {}) {
    const N = M.N, i = (N - 14 - Math.floor(slot / 2) * 10 + N) % N, lane = (slot % 2 ? 1 : -1) * 55000;
    const k = {
      spd: stats.spd, acc: stats.acc, hnd: stats.hnd,
      x: M.px[i] + idiv(M.nx[i] * lane, S), z: M.pz[i] + idiv(M.nz[i] * lane, S), y: 0, vy: 0, h: M.hd[i], speed: 0,
      boost: 0, drifting: 0, driftDir: 0, driftT: 0, wallT: 0, grounded: 1, lastG: null, side: 0,
      idx: i, lap: 0, passedHalf: 0, progress: 0, f: 0,
    };
    if (seed != null) { const r = rng(seed), j = n => (r() % (2 * n + 1)) - n; k.x += j(10000); k.z += j(10000); k.h = wrap(k.h + j(2000)); }
    if (opts.items) { k.items = 1; k.item = 0; k.roll = 0; k.rollItem = 0; k.irs = ((seed ?? 0) ^ 0x5bd1e995) >>> 0; k.boxT = M.boxes.map(() => 0); }
    return k;
  }
  // one input per step: bits (1 throttle, 2 brake, 4 drift, 8 item) and steer as int8 (-127..127, + = left)
  const T = 1, B = 2, D = 4, I = 8;
  const PUMP = 1, MOON = 2, ROLL = 108, BOX_RESPAWN = 360, BOX_R2 = 27 * S * S;
  function inext(k) { k.irs = (k.irs + 0x6d2b79f5) >>> 0; let t = Math.imul(k.irs ^ (k.irs >>> 15), 1 | k.irs); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (t ^ (t >>> 14)) >>> 0; }
  // the item part of a step: the roll finishes, the I bit fires a held item, then boxes the kart drives through
  function itemsUse(k, bits) {
    if (k.roll > 0 && --k.roll === 0) { k.item = k.rollItem; k.rollItem = 0; }
    if ((bits & I) && k.item) { k.boost = imax(k.boost, k.item === MOON ? 336 : 192); k.item = 0; }
  }
  function itemsPick(M, k) {
    for (let i = 0; i < k.boxT.length; i++) {
      if (k.boxT[i] > 0) { k.boxT[i]--; continue; }
      const dx = M.boxes[i][0] - k.x, dz = M.boxes[i][1] - k.z;
      if (dx * dx + dz * dz >= BOX_R2 || iabs(k.y) >= 45000) continue;
      k.boxT[i] = BOX_RESPAWN;
      if (!k.item && !k.roll) { k.roll = ROLL; k.rollItem = inext(k) % 5 === 0 ? MOON : PUMP; }
    }
  }
  function wallHit(k, nx, nz) {
    const fx = isin(k.h), fz = icos(k.h), into = -idiv(fx * nx + fz * nz, S) * (isign(k.speed) || 1);
    if (into <= 0) return;
    if (!k.wallT) k.speed -= idiv(idiv(k.speed * 6 * into, 10 * S) * into, S);
    else if (into > 9600) k.speed -= idiv(k.speed * 75 * (into - 9600), 10 * S);
    k.wallT = 2;
    if (into < 9900) {
      let tx = -nz, tz = nx; if (idiv(fx * tx + fz * tz, S) < 0) { tx = -tx; tz = -tz; }
      const want = iatan2(tx, tz); let diff = wrap(want - k.h); if (diff > A >> 1) diff -= A;
      k.h = wrap(k.h + idiv(diff * imin(S, idiv(8 * into, 100)), S));
    }
  }
  function surfaceCollide(M, k) {
    const R = 18000;
    for (const s of M.surf) {
      const [lx, lz] = local(s, k.x, k.z);
      if (iabs(lx) > s.hx + R || iabs(lz) > s.hz + R) continue;
      const cz = imax(-s.hz, imin(s.hz, lz)), top = s.h0 + idiv((cz + s.hz) * (s.h1 - s.h0), 2 * s.hz);
      if (top - k.y <= 16000) continue;
      if (s.slab && k.y + 40000 < top - s.slab) continue;
      const ox = s.hx + R - iabs(lx), oz = s.hz + R - iabs(lz);
      let nlx = 0, nlz = 0;
      if (ox < oz) { nlx = isign(lx) || 1; k.x += idiv(nlx * ox * s.c, S); k.z += idiv(-nlx * ox * s.s, S); }
      else { nlz = isign(lz) || 1; k.x += idiv(nlz * oz * s.s, S); k.z += idiv(nlz * oz * s.c, S); }
      wallHit(k, nlx * s.c + nlz * s.s, -nlx * s.s + nlz * s.c);
    }
  }
  function track(M, k) {
    const N = M.N; let best = k.idx, bd = Infinity;
    for (let o = -40; o <= 40; o++) { const i = (k.idx + o + N) % N, dx = M.px[i] - k.x, dz = M.pz[i] - k.z, d = dx * dx + dz * dz; if (d < bd) { bd = d; best = i; } }
    const prev = k.idx; k.idx = best;
    if (best * 100 > N * 45 && best * 100 < N * 55) k.passedHalf = 1;
    if (prev * 10 > N * 9 && best * 10 < N && k.passedHalf) { k.lap++; k.passedHalf = 0; }
    if (prev * 10 < N && best * 10 > N * 9 && k.lap > 0 && !k.passedHalf) k.lap--;
    k.progress = k.lap * N + best;
    k.side = idiv((k.x - M.px[best]) * M.nx[best] + (k.z - M.pz[best]) * M.nz[best], S);
    return isqrt(bd);
  }
  // band: top-speed multiplier × S (10000 = 1; phones' speed setting; bots' skill). off-road cap as on desktop.
  function step(M, k, bits, steer8, band = S, offCap = 4500) {
    k.f++;
    if (k.items) itemsUse(k, bits);
    const throttle = bits & T, brake = bits & B, wantDrift = !!(bits & D);
    const steer = idiv(imax(-127, imin(127, steer8 | 0)) * S, 127);
    const maxBase = 640000 + k.spd * 32000, accel = 260000 + k.acc * 34000, turnRate = 15000 + k.hnd * 1100;
    const off = iabs(k.side) > idiv(M.roadW, 2) + 26000;
    let max = idiv(maxBase * band, S); if (off) max = idiv(max * offCap, S); if (k.boost > 0) max = idiv(max * 135, 100);
    if (throttle && k.speed < max) k.speed += idiv(accel, HZ);
    if (brake) k.speed -= idiv(k.speed > 0 ? 700000 : 240000, HZ);
    if (!throttle && !brake) k.speed -= isign(k.speed) * 1500;
    if (k.speed > max) k.speed -= idiv((k.speed - max) * (off ? 4 : 2), HZ);
    k.speed = imax(-220000, k.speed);
    if (k.boost > 0) { k.boost--; if (k.speed < max) k.speed += idiv(800000, HZ); }
    if (wantDrift && !k.drifting && iabs(steer) > 2000 && k.speed > 300000 && k.grounded && k.y - groundAt(M, k.x, k.z, k.y)[0] < 1000) { k.drifting = 1; k.driftDir = isign(steer); k.driftT = 0; k.vy = 70000; }
    if (k.drifting && (!wantDrift || k.speed < 200000)) {
      const lvl = k.driftT > 264 ? 3 : k.driftT > 156 ? 2 : k.driftT > 72 ? 1 : 0;
      if (lvl) k.boost = imax(k.boost, [0, 60, 108, 156][lvl]);
      k.drifting = 0;
    }
    let turn = steer;
    if (k.drifting) { k.driftT++; turn = k.driftDir * (7500 + idiv(5500 * (steer * k.driftDir + S), 2 * S)); }
    const grip = imin(S, idiv(iabs(k.speed) * S, 250000));
    const r1 = idiv(idiv(turn * turnRate, S) * grip, S) * (k.speed < 0 ? -1 : 1) * (k.drifting ? 5 : 4);
    k.h = wrap(k.h + idiv(idiv(r1 * RAD, 4), S * HZ));
    const fx = isin(k.h), fz = icos(k.h);
    k.x += idiv(fx * k.speed, S * HZ); k.z += idiv(fz * k.speed, S * HZ);
    if (k.drifting) { const sl = idiv(-k.driftDir * k.speed * 12, 100); k.x += idiv(fz * sl, S * HZ); k.z += idiv(-fx * sl, S * HZ); }
    for (const p of M.pads) { const [lx, lz] = local(p, k.x, k.z); if (iabs(lx) < p.hx && iabs(lz) < p.hz && k.boost < 72) k.boost = imax(k.boost, 132); }
    if (k.wallT > 0) k.wallT--;
    surfaceCollide(M, k);
    const [gY, kick] = groundAt(M, k.x, k.z, k.y);
    const climb = (gY - (k.lastG ?? gY)) * HZ; k.lastG = gY;
    k.vy -= idiv(k.vy > 0 ? 340000 : 550000, HZ); k.y += idiv(k.vy, HZ);
    if (k.y - gY > 35000 && k.vy > 0) k.vy = idiv(k.vy, 2);
    if (k.y <= gY) { k.y = gY; k.vy = imin(65000, imax(0, idiv(climb * kick, S))); k.grounded = 1; }
    else k.grounded = k.y - gY < 500 ? 1 : 0;
    const d = track(M, k);
    if (d > idiv(M.roadW * 22, 10)) { k.x += idiv((M.px[k.idx] - k.x) * 2, HZ); k.z += idiv((M.pz[k.idx] - k.z) * 2, HZ); k.speed -= idiv(k.speed, HZ); }
    if (k.items) itemsPick(M, k);
    return k;
  }
  // state fingerprint for checkpoints (and later the onchain chunked replay)
  const STATE_KEYS = ['x', 'z', 'y', 'vy', 'h', 'speed', 'boost', 'drifting', 'driftDir', 'driftT', 'wallT', 'grounded', 'side', 'idx', 'lap', 'passedHalf', 'f'];
  const snapshot = k => STATE_KEYS.map(n => k[n] | 0).concat([k.lastG == null ? -1 : k.lastG], k.items ? [k.item, k.roll, k.rollItem, k.irs, ...k.boxT] : []);

  // input log: 2 bytes per step (bits, steer+128), run-length encoded as [count, bits, steer] triples
  function encode(inputs) { const out = []; for (const [b, s] of inputs) { const l = out[out.length - 1]; if (l && l[1] === b && l[2] === s && l[0] < 65535) l[0]++; else out.push([1, b, s]); } return out; }
  function decode(rle) { const out = []; for (const [n, b, s] of rle) for (let i = 0; i < n; i++) out.push([b, s]); return out; }
  // opts: band / offCap (× S), rocket (rocket start: 1.2 s of boost on the first step), items (boxes on, see start)
  function replay(M, stats, inputs, slot = 0, laps = 1, opts = {}) {
    const k = start(M, stats, slot, opts.seed ?? null, { items: opts.items }), band = opts.band ?? S, offCap = opts.offCap ?? 4500;
    if (opts.rocket) k.boost = 144;
    for (const [b, s] of inputs) { step(M, k, b, s, band, offCap); if (k.lap >= laps) return { finished: true, steps: k.f, timeMs: idiv(k.f * 1000, HZ), state: snapshot(k) }; }
    return { finished: false, steps: k.f, state: snapshot(k) };
  }

  // ---------- ranked run logs (what the browser sends, what the server replays) ----------
  // log: { v: 2, map, laps, slot, driver: { id }, band, offCap, rocket, items, attempt, steps, rle: [[count, bits, steer], ...] }
  // items: 1 when the run had item boxes (Meme Wars, Ghost of the Day); missing or 0 otherwise.
  // Ranked physics is pinned, the same for everyone: full speed band, desktop off-road cap, no rocket start, roster
  // drivers only (custom-coin stats come from the address, so an address could be ground to 9/9/9).
  const RANKED = { band: S, offCap: 4500 };
  const DRIVERS = { degenz: [7, 7, 7], slay: [9, 5, 6], brother: [6, 9, 7], launchy: [10, 6, 4], schizodio: [6, 7, 9], alf: [7, 8, 8] };
  // custom coins: stats come from the token address, the same formula as race.html's garage
  function driverStats(d) {
    if (d && Object.hasOwn(DRIVERS, d.id)) { const [spd, acc, hnd] = DRIVERS[d.id]; return { spd, acc, hnd }; }
    if (d && typeof d.addr === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(d.addr) && d.id === 'c_' + d.addr.slice(-10)) {
      const h = BigInt(d.addr), stat = n => 5 + Number((h >> BigInt(n * 8)) % 5n); return { spd: stat(1), acc: stat(2), hnd: stat(3) };
    }
    return null;
  }
  // checks a log against the race it claims to be from and replays it. expect: { map, laps, seed, items } fixed by the server.
  // expect.items true: the log may run with boxes on or off (log.items 1 or 0); otherwise boxes must be off.
  // seed: the attempt's seed. The server checks the attempt token itself (signature, owner, expiry) and passes its seed.
  // Rejects anything the game can't produce (Corsair lesson: never trust the client, reject illegal inputs).
  function verifyRun(maps, log, expect = {}) {
    const bad = reason => ({ ok: false, reason });
    if (!log || log.v !== 2) return bad('version');
    if (!Number.isInteger(expect.seed) || expect.seed < 0 || expect.seed > 0xffffffff) return bad('no attempt');
    if (expect.map && log.map !== expect.map) return bad('map');
    if (expect.laps && log.laps !== expect.laps) return bad('laps');
    if (!maps[log.map]) return bad('unknown map');
    if (!Number.isInteger(log.laps) || log.laps < 1 || log.laps > 5) return bad('laps');
    if (!Number.isInteger(log.slot) || log.slot < 0 || log.slot > 11) return bad('slot');
    if (log.band !== RANKED.band) return bad('band');
    if (log.offCap !== RANKED.offCap) return bad('offCap');
    if (log.rocket) return bad('rocket');
    const items = log.items == null ? 0 : log.items;
    if (items !== 0 && !(items === 1 && expect.items === true)) return bad('items');
    if (!log.driver || !Object.hasOwn(DRIVERS, log.driver.id)) return bad('driver');
    const stats = driverStats({ id: log.driver.id });
    if (!Array.isArray(log.rle) || log.rle.length > 200000) return bad('inputs');
    let total = 0;
    for (const r of log.rle) {
      if (!Array.isArray(r) || r.length !== 3) return bad('inputs');
      const [n, b, s] = r;
      if (!Number.isInteger(n) || n < 1 || n > 65535 || !Number.isInteger(b) || b < 0 || b > 15 || !Number.isInteger(s) || s < -127 || s > 127) return bad('inputs');
      total += n; if (total > log.laps * 120 * HZ) return bad('too long'); // 2 minutes a lap at most
    }
    const M = maps[log.map].__sim || (maps[log.map].__sim = loadMap(maps[log.map]));
    const r = replay(M, stats, decode(log.rle), log.slot, log.laps, { ...RANKED, seed: expect.seed, items });
    return { ok: true, finished: r.finished, timeMs: r.finished ? r.timeMs : null, steps: r.steps, stats };
  }

  const api = { S, HZ, A, RAD, T, B, D, I, idiv, isqrt, isin, icos, iatan2, rng, loadMap, groundAt, start, step, track, snapshot, encode, decode, replay, driverStats, verifyRun, RANKED, DRIVERS };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.KartSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
