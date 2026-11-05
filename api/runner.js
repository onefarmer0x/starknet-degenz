// Chart Runner: daily courses built from real price charts, and server-checked scores. Charts:
//   btc, eth, strk  the busiest 384 seconds of yesterday, in 1-second candles (Binance public market data). If that
//                   source can't be reached, the busiest 384 minutes in 1-minute candles from Coinbase instead.
//   degenz          the last 30 days of $DEGENZ (GeckoTerminal), which trades too rarely for a single day
//   GET  /api/runner?course=1&chart=btc   -> { day, chart, points, change }
//   GET  /api/runner?board=1&chart=btc    -> { day, chart, top }
//   POST /api/runner { run: { chart, day, name, jumps } } -> { score, rank, best, xp }
// The page sends only its jump timings; the server replays them with the same physics (runner-sim.js) and records
// whatever score that gives. Courses and boards are kept 3 days, then Redis drops them.
const SIM = require('../runner-sim.js');
const RW = require('./_rewards.js');
const RURL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RTOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const POOL = '0x00f62c6ca1e0d016e4eec99dea7dfbadc9d688eaed35d296855b96dc67ba23a9'; // $DEGENZ / STRK on Ekubo
const DAY = 86400, KEEP = 3 * DAY, WINDOW = 30 * DAY, SAMPLES = 193, BIG_N = 384; // candles per course
const CHARTS = ['btc', 'eth', 'strk', 'degenz'];
const BIG = { btc: ['BTCUSDT', 'BTC-USD'], eth: ['ETHUSDT', 'ETH-USD'], strk: ['STRKUSDT', 'STRK-USD'] }; // [Binance, Coinbase]
const UA = { accept: 'application/json', 'user-agent': 'starknetdegenz-chart-runner' };
// index of the n-long stretch with the most minute-to-minute (or second-to-second) movement in closes
function busiest(closes, n) {
  const mv = closes.map((c, i) => i ? Math.abs(c / closes[i - 1] - 1) : 0);
  let sum = 0; for (let i = 1; i <= n && i < mv.length; i++) sum += mv[i];
  let best = 0, top = sum;
  for (let i = 1; i + n < mv.length; i++) { sum += mv[i + n] - mv[i]; if (sum > top) { top = sum; best = i; } }
  return best;
}
const hhmm = (ms, secs) => new Date(ms).toISOString().slice(11, secs ? 19 : 16);
// 1-second course: busiest 8 minutes of yesterday from 1m candles, then the busiest 384 seconds inside them
async function secondsCourse(sym, end) {
  const k = async q => { const r = await fetch('https://data-api.binance.vision/api/v3/klines?' + q, { headers: UA }); if (!r.ok) throw new Error('binance ' + r.status); return r.json(); };
  const from = (end - DAY) * 1000, mins = [...await k(`symbol=${sym}&interval=1m&startTime=${from}&limit=1000`), ...await k(`symbol=${sym}&interval=1m&startTime=${from + 1000 * 60000}&limit=440`)]
    .filter(c => c[0] >= from && c[0] < end * 1000); // [openTime, open, high, low, close, ...]
  if (mins.length < 600) throw new Error('binance incomplete');
  const m0 = busiest(mins.map(c => +c[4]), 8), secs = await k(`symbol=${sym}&interval=1s&startTime=${mins[Math.max(0, m0 - 1)][0]}&limit=600`);
  const N = BIG_N; if (secs.length < N + 1) throw new Error('binance seconds');
  const s0 = busiest(secs.map(c => +c[4]), N), win = secs.slice(s0, s0 + N);
  return { points: [...win.map(c => +c[1]), +win[N - 1][4]], hi: win.map(c => +c[2]), lo: win.map(c => +c[3]), vol: win.map(c => +c[5]), t0: win[0][0], dt: 1000,
    window: `${hhmm(win[0][0], 1)}–${hhmm(win[N - 1][0] + 1000, 1)} UTC`, res: '1s' };
}
// fallback: busiest 384 minutes of yesterday in 1-minute candles from Coinbase ([time, low, high, open, close, volume])
async function minutesCourse(product, end) {
  const iso = t => new Date(t * 1000).toISOString().replace('.000', ''), all = new Map();
  for (let t = end - DAY; t < end; t += 300 * 60) {
    const r = await fetch(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60&start=${iso(t)}&end=${iso(Math.min(end, t + 300 * 60))}`, { headers: UA });
    if (!r.ok) throw new Error('coinbase ' + r.status);
    for (const c of await r.json()) if (c[0] >= end - DAY && c[0] < end) all.set(c[0], c);
  }
  const list = [...all.values()].sort((x, y) => x[0] - y[0]), N = BIG_N;
  if (list.length < N + 10) throw new Error('coinbase incomplete');
  const b = busiest(list.map(c => +c[4]), N), win = list.slice(b, b + N);
  return { points: [...win.map(c => +c[3]), +win[N - 1][4]], hi: win.map(c => +c[2]), lo: win.map(c => +c[1]), vol: win.map(c => +c[5]), t0: win[0][0] * 1000, dt: 60000,
    window: `${hhmm(win[0][0] * 1000)}–${hhmm((win[N - 1][0] + 60) * 1000)} UTC`, res: '1m' };
}
const chartOf = c => CHARTS.includes(c) ? c : 'btc';
const mem = globalThis.__pfauth || (globalThis.__pfauth = { kv: new Map() }); // local dev: shares the sign-in store

async function kv(...cmds) {
  if (!RURL) return cmds.map(([c, k, ...a]) => {
    const m = mem.kv;
    if (c === 'GET') return m.get(k) ?? null;
    if (c === 'SET') { m.set(k, a[0]); return 'OK'; }
    if (c === 'INCR') { const v = (+m.get(k) || 0) + 1; m.set(k, String(v)); return v; }
    if (c === 'ZADD') { const z = m.get(k) || new Map(), gt = a[0] === 'GT', [sc, mb] = gt ? a.slice(1) : a; if (!gt || !(z.get(mb) >= +sc)) z.set(mb, +sc); m.set(k, z); return 1; }
    if (c === 'ZREVRANGE') { const z = m.get(k) || new Map(); return [...z].sort((x, y) => y[1] - x[1]).slice(+a[0], +a[1] + 1).flatMap(([mb, sc]) => [mb, String(sc)]); }
    if (c === 'ZREVRANK') { const z = m.get(k) || new Map(); const i = [...z].sort((x, y) => y[1] - x[1]).findIndex(([mb]) => mb === a[0]); return i < 0 ? null : i; }
    if (c === 'MGET') return [k, ...a].map(x => m.get(x) ?? null);
    if (c === 'ZSCORE') { const z = m.get(k); return z?.has(a[0]) ? String(z.get(a[0])) : null; }
    return 'OK';
  });
  const r = await fetch(RURL + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + RTOK, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('store ' + r.status);
  return (await r.json()).map(x => x.result);
}
function body(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(res => { let s = ''; req.on('data', c => { s += c; if (s.length > 60000) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(s)); } catch { res({}); } }); });
}
function send(res, code, obj, cache = 'no-store') { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', cache); res.end(JSON.stringify(obj)); }
const today = () => new Date().toISOString().slice(0, 10);
const clean = (v, max) => String(v || '').replace(/[^\w .$-]/g, '').trim().slice(0, max).toUpperCase();

// 30 days of hourly candles, sampled into 97 evenly spaced prices; hours with no trades keep the last price
async function course(day, chart) {
  const key = `run:course3:${chart}:${day}`, [hit] = await kv(['GET', key]); // course3: 384 candles, with highs/lows/volume
  if (hit) return JSON.parse(hit);
  const end = Date.parse(day + 'T00:00:00Z') / 1000;
  if (BIG[chart]) {
    let got; try { got = await secondsCourse(BIG[chart][0], end); } catch { got = await minutesCourse(BIG[chart][1], end); }
    const c = { day, chart, ...got, change: got.points[got.points.length - 1] / got.points[0] - 1 };
    await kv(['SET', key, JSON.stringify(c), 'EX', String(KEEP)]);
    return c;
  }
  const from = end - WINDOW;
  const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/starknet-alpha/pools/${POOL}/ohlcv/hour?aggregate=1&limit=1000&before_timestamp=${end}&currency=usd`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('chart ' + r.status);
  const list = ((await r.json()).data?.attributes?.ohlcv_list || []).slice().sort((a, b) => a[0] - b[0]); // [t, o, h, l, c, v]
  if (!list.length) throw new Error('no chart');
  const points = [], hi = [], lo = [], vol = [], dt = WINDOW / (SAMPLES - 1);
  let j = 0, last = (list.find(c => c[0] >= from) || list[0])[1];
  for (let i = 0; i < SAMPLES; i++) {
    const t = from + dt * i, open = +last; let h = open, l = open, v = 0;
    while (j < list.length && list[j][0] <= t) { const c = list[j++]; last = c[4]; h = Math.max(h, +c[2]); l = Math.min(l, +c[3]); v += +c[5]; }
    points.push(+last);
    if (i) { hi.push(Math.max(h, points[i - 1], +last)); lo.push(Math.min(l, points[i - 1], +last)); vol.push(v); }
  }
  const c = { day, chart, points, hi, lo, vol, t0: from * 1000, dt: dt * 1000, change: points[points.length - 1] / points[0] - 1 };
  await kv(['SET', key, JSON.stringify(c), 'EX', String(KEEP)]);
  return c;
}
async function whoIs(req) {
  const tok = (String(req.headers.cookie || '').match(/(?:^|;\s*)pfs=([A-Za-z0-9]+)/) || [])[1];
  return tok ? (await kv(['GET', 'pf:sess:' + tok]))[0] : null;
}
async function board(day, chart) {
  const [z] = await kv(['ZREVRANGE', `run:board:${chart}:${day}`, '0', '19', 'WITHSCORES']), top = [];
  const ids = []; for (let i = 0; i < (z || []).length; i += 2) ids.push([z[i], +z[i + 1]]);
  const names = ids.length ? (await kv(['MGET', ...ids.map(([k]) => `run:name:${chart}:${day}:${k}`)]))[0] || [] : [];
  return ids.map(([, score], i) => ({ name: names[i] || 'WOLF', score }));
}

module.exports = async (req, res) => {
  try {
    if (!RURL && process.env.VERCEL) return send(res, 503, { error: 'store not configured' });
    const q = new URL(req.url, 'http://x').searchParams;
    if (req.method === 'GET') {
      const day = today(), chart = chartOf(q.get('chart'));
      if (q.get('course')) return send(res, 200, await course(day, chart), 'public, max-age=300, s-maxage=600');
      if (q.get('board')) return send(res, 200, { day, chart, top: await board(day, chart) });
      return send(res, 400, { error: 'unknown request' });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const b = await body(req), run = b.run || {};
    const day = today(), chart = chartOf(run.chart);
    if (run.day !== day) return send(res, 409, { error: "That was yesterday's course. A new one is up: play again!" });
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const [n] = await kv(['INCR', 'run:rl:' + ip], ['EXPIRE', 'run:rl:' + ip, '3600']);
    if (n > 150) return send(res, 429, { error: 'Easy, wolf. Too many runs this hour.' });
    const jumps = (Array.isArray(run.jumps) ? run.jumps : []).slice(0, 4000).map(Number).filter(Number.isInteger).sort((x, y) => x - y);
    const C = await course(day, chart), L = SIM.build(chart + ':' + day, C.points), out = SIM.replay(L, jumps); // the score is ours, not the page's
    const who = await whoIs(req).catch(() => null), name = clean(run.name, 14) || 'WOLF';
    // one board entry per player (wallet if signed in, else the name); their latest name is shown
    const member = who || 'anon:' + name, key = `run:board:${chart}:${day}`;
    const [, rank] = await kv(['ZADD', key, 'GT', String(out.score), member], ['ZREVRANK', key, member], ['EXPIRE', key, String(KEEP)], ['SET', `run:name:${chart}:${day}:${member}`, name, 'EX', String(KEEP)]);
    const [best] = await kv(['ZSCORE', key, member]);
    let xp = null;
    if (who) xp = await RW.runner(kv, who, day, out, (rank ?? 99) + 1).catch(() => null);
    send(res, 200, { ...out, rank: (rank ?? 0) + 1, best: +best, xp });
  } catch (e) {
    send(res, 502, { error: 'Chart Runner is unavailable right now.' });
  }
};
