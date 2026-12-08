// Meme Wars: a weekly free tournament between memecoins. Every signed-in player backs one coin for the week and races
// the week's map; each verified run (replayed on the server with kart-sim.js, see _kartverify.js) adds medal points to
// that coin. The coin with the most points when the week ends (Monday 00:00 UTC) wins, and every finished week is kept.
//   GET  /api/memewars                     -> { week, coins (top 25), me, history (last 12) }
//   GET  /api/memewars?history=1&from=N    -> { history } older weeks, 20 at a time
//   POST { pledge: 'degenz' | '0x…token' } -> back a coin (can change only while you have 0 points this week)
//   POST { attempt: 1 }                    -> { token, seed, map, laps } a signed, single-use ranked attempt
//   POST { run: <kart run log v:2> }       -> { ok, timeMs, medal, points, counted } (the log carries its attempt token)
// Scoring needs sign-in (the pfs session cookie from api/pfauth.js) and KART_RESULT_KEY; without the key it fails closed.
//
// Ghost of the Day (same function: the Vercel plan's function count is nearly used up). One race map per UTC day, the
// same for everyone; a 24 h board of verified runs (best per wallet); the leader's run is everyone's ghost.
//   GET  ?gotd=1                          -> { day, top (10), me, yesterday }
//   GET  ?gotd=ghost                      -> { name, ms, log, seed } today's leader's run (null if nobody yet)
//   POST { gotd: 'attempt' }              -> { token, seed, map, laps }
//   POST { gotd: 'run', run, name }       -> { ok, finished, timeMs, rank, best, leader, beatGhost }
const crypto = require('crypto');
const verifyKartRun = require('./_kartverify');

const RURL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RTOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const WEEK = 7 * 86400000, DAY = 86400000, EPOCH = Date.UTC(1970, 0, 5); // weeks start on Monday 00:00 UTC
const MAPS = ['bonfire', 'night', 'halloween', 'chain', 'quantum', 'frost', 'canyon', 'moon'];
const MAP_NAMES = { bonfire: 'Bonfire Bay', night: 'Night Rally', halloween: 'Pumpkin Pass', chain: 'Block Runner', quantum: 'Quantum Loop', frost: 'Frostbite Pass', canyon: 'Canyon Eight', moon: 'Moon Speedway' };
const LAPS = 3, RUNS_PER_DAY = 5, ATTEMPTS_PER_DAY = 40, ATTEMPT_TTL = 15 * 60000;
const POINTS = { author: 12, gold: 7, silver: 4, bronze: 2, finish: 1 };
const GD_LAPS = 3, GD_ATTEMPTS = 60;
const dayIdx = (t = Date.now()) => Math.floor(t / DAY);
// the day's map: a fixed shuffle of the 8 race maps, never the same as that week's Meme Wars map
const dayInfo = d => { let i = (((d * 5 + 3) % MAPS.length) + MAPS.length) % MAPS.length; if (MAPS[i] === weekInfo(weekOf(d * DAY + DAY / 2)).map) i = (i + 1) % MAPS.length; const map = MAPS[i]; return { id: d, date: new Date(d * DAY).toISOString().slice(0, 10), from: d * DAY, to: (d + 1) * DAY, map, mapName: MAP_NAMES[map], laps: GD_LAPS }; };
// the roster coins (same as race.html's BUILTIN): no lookup needed
const ROSTER = {
  degenz: { sym: 'DEGENZ', name: 'Starknet Degenz', img: '/racers/degenz.png' }, slay: { sym: 'SLAY', name: 'Brother Eli', img: '/racers/slay.png' },
  brother: { sym: 'BROTHER', name: 'Starknet Brother', img: '/racers/brother.jpg' }, launchy: { sym: 'LAUNCHY', name: 'Launchy', img: '/racers/launchy.jpg' },
  schizodio: { sym: 'SCHIZODIO', name: 'Schizodio', img: '/racers/schizodio.png' }, alf: { sym: 'ALF', name: 'Alf the Alpha', img: '/racers/alf.png' },
};
// local dev without Redis: an in-memory store (shares sign-in sessions with api/pfauth.js / api/events.js)
const mem = globalThis.__pfauth || (globalThis.__pfauth = { kv: new Map() });

const weekOf = (t = Date.now()) => Math.floor((t - EPOCH) / WEEK);
const weekInfo = wk => { const from = EPOCH + wk * WEEK, map = MAPS[((wk % MAPS.length) + MAPS.length) % MAPS.length]; return { id: wk, from, to: from + WEEK, map, mapName: MAP_NAMES[map], laps: LAPS }; };
const dayOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
let MEDALS = null;
function medalOf(map, ms) {
  MEDALS ||= require('../kart-medals.json');
  const m = MEDALS[map]; if (!m) return 'finish';
  return ms <= m.author ? 'author' : ms <= m.gold ? 'gold' : ms <= m.silver ? 'silver' : ms <= m.bronze ? 'bronze' : 'finish';
}

// ---------- storage ----------
async function kv(...cmds) {
  if (RURL) {
    const r = await fetch(RURL + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + RTOK, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
    if (!r.ok) throw new Error('store unavailable');
    return (await r.json()).map(x => { if (x.error) throw new Error(x.error); return x.result; });
  }
  return cmds.map(c => memCmd(c));
}
function memCmd([op, k, ...a]) {
  const M = mem.kv, get = (t, d) => { let v = M.get(k); if (v === undefined) { v = d; M.set(k, v); } return v; };
  switch (op) {
    case 'GET': { const v = M.get(k); return v === undefined ? null : v; }
    case 'SET': { if (a.includes('NX') && M.has(k)) return null; M.set(k, String(a[0])); return 'OK'; }
    case 'DEL': return M.delete(k) ? 1 : 0;
    case 'EXPIRE': return 1;
    case 'INCR': { const v = (+M.get(k) || 0) + 1; M.set(k, String(v)); return v; }
    case 'HGET': { const h = M.get(k); return h?.[a[0]] ?? null; }
    case 'HSET': { const h = get(k, {}); for (let i = 0; i < a.length; i += 2) h[a[i]] = String(a[i + 1]); return 1; }
    case 'HGETALL': { const h = M.get(k) || {}; return Object.entries(h).flat(); }
    case 'ZINCRBY': { const z = get(k, {}); z[a[1]] = (z[a[1]] || 0) + +a[0]; return String(z[a[1]]); }
    case 'ZADD': { const z = get(k, {}), lt = a.includes('LT'), nums = a.filter(x => x !== 'LT' && x !== 'CH'); const [sc, m] = [+nums[0], nums[1]]; if (!(m in z) || !lt || sc < z[m]) { z[m] = sc; return 1; } return 0; }
    case 'ZRANK': { const z = M.get(k); if (!z || !(a[0] in z)) return null; return Object.entries(z).sort((x, y) => x[1] - y[1]).findIndex(([m]) => m === a[0]); }
    case 'ZSCORE': { const z = M.get(k); return z && a[0] in z ? String(z[a[0]]) : null; }
    case 'ZCARD': return Object.keys(M.get(k) || {}).length;
    case 'ZRANGE': { // ZRANGE k start stop REV WITHSCORES
      const z = Object.entries(M.get(k) || {}).sort((x, y) => a.includes('REV') ? y[1] - x[1] : x[1] - y[1]);
      return z.slice(+a[0], +a[1] === -1 ? undefined : +a[1] + 1).flatMap(([m, s]) => a.includes('WITHSCORES') ? [m, String(s)] : [m]);
    }
    case 'LPUSH': { const l = get(k, []); l.unshift(...a); return l.length; }
    case 'LRANGE': { const l = M.get(k) || []; return l.slice(+a[0], +a[1] === -1 ? undefined : +a[1] + 1); }
    default: throw new Error('mem: ' + op);
  }
}
const pairs = arr => { const out = []; for (let i = 0; i < (arr || []).length; i += 2) out.push([arr[i], +arr[i + 1]]); return out; };

// ---------- helpers ----------
function send(res, code, obj) { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(obj)); }
function body(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(res => { let s = ''; req.on('data', c => { s += c; if (s.length > 300000) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(s)); } catch { res({}); } }); });
}
async function whoIs(req) {
  const tok = (String(req.headers.cookie || '').match(/(?:^|;\s*)pfs=([A-Za-z0-9]+)/) || [])[1];
  if (!tok) return null;
  const v = (await kv(['GET', 'pf:sess:' + tok]))[0];
  return v && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? '0x' + BigInt(v).toString(16) : null;
}
const KEY = () => { const k = process.env.KART_RESULT_KEY; if (!k) throw Object.assign(new Error('Meme Wars scoring is not switched on here.'), { code: 400 }); return k; };
const hmac = s => crypto.createHmac('sha256', KEY()).update('memewars:' + s).digest('hex');
const coinKey = v => { v = String(v || '').trim(); if (Object.hasOwn(ROSTER, v)) return v; if (/^0x[0-9a-fA-F]{1,64}$/.test(v)) return '0x' + BigInt(v).toString(16); return null; };

// a token's name / symbol / logo, looked up by the server (never taken from the client)
async function tokenMeta(addr) {
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/starknet-alpha/tokens/${addr}`, { headers: { accept: 'application/json' } });
    const a = r.ok ? (await r.json()).data?.attributes : null;
    if (a?.symbol) return { sym: String(a.symbol).slice(0, 14), name: String(a.name || a.symbol).slice(0, 40), img: a.image_url && a.image_url !== 'missing.png' ? String(a.image_url).slice(0, 300) : '' };
  } catch {}
  return null;
}

// close every week before this one that hasn't been written to the history yet (lazy: runs on any request)
async function finalize(wk) {
  for (const w of [wk - 1, wk - 2, wk - 3, wk - 4]) {
    const [done] = await kv(['GET', `mw:final:${w}`]); if (done) continue;
    const [standings, [players]] = await Promise.all([coinRows(w, 25), kv(['ZCARD', `mw:${w}:players`])]);
    const [first] = await kv(['SET', `mw:final:${w}`, '1', 'NX']); if (!first) continue; // someone else closed it
    // kept for good (the week's own keys expire after 5 weeks): winner plus the full top-25 standings
    if (standings.length) await kv(['LPUSH', 'mw:history', JSON.stringify({ ...weekInfo(w), winner: standings[0], standings, players })]);
  }
}
async function coinRows(wk, n) {
  const [top] = await kv(['ZRANGE', `mw:${wk}:coins`, '0', String(n - 1), 'REV', 'WITHSCORES']);
  const rows = [];
  for (const [key, points] of pairs(top)) {
    const [meta, players] = await kv(['HGETALL', `mw:${wk}:meta:${key}`], ['ZCARD', `mw:${wk}:cp:${key}`]);
    const m = {}; for (let i = 0; i < (meta || []).length; i += 2) m[meta[i]] = meta[i + 1];
    rows.push({ key, points, players, sym: m.sym || key, name: m.name || '', img: m.img || '' });
  }
  return rows;
}

// ---------- Ghost of the Day ----------
const gdShort = w => w.slice(0, 6) + '…' + w.slice(-4);
async function gdTop(d, n) {
  const [z] = await kv(['ZRANGE', `gd:${d}:times`, '0', String(n - 1), 'WITHSCORES']); const rows = [];
  for (const [w, ms] of pairs(z)) { const [m] = await kv(['HGET', `gd:${d}:who`, w]); const x = m ? JSON.parse(m) : {}; rows.push({ name: x.name || gdShort(w), wallet: gdShort(w), driver: x.driver || '', ms }); }
  return rows;
}
// yesterday's winner, written once and kept (a short list of past days)
async function gdFinalize(d) {
  const y = d - 1, [done] = await kv(['GET', `gd:final:${y}`]); if (done) return;
  const top = await gdTop(y, 1), [first] = await kv(['SET', `gd:final:${y}`, '1', 'NX']); if (!first) return;
  if (top.length) await kv(['LPUSH', 'gd:winners', JSON.stringify({ ...dayInfo(y), winner: top[0] })]);
}
async function gotd(req, res, now, url, b) {
  const d = dayIdx(now), day = dayInfo(d);
  if (req.method === 'GET') {
    if (url.searchParams.get('gotd') === 'ghost') {
      const [z] = await kv(['ZRANGE', `gd:${d}:times`, '0', '0', 'WITHSCORES']); const [lead] = pairs(z);
      if (!lead) return send(res, 200, { ghost: null, day });
      const [run] = await kv(['HGET', `gd:${d}:runs`, lead[0]]); const r = run ? JSON.parse(run) : null;
      return send(res, 200, { day, ghost: r && { name: r.name, ms: lead[1], log: r.log, seed: r.seed } });
    }
    await gdFinalize(d);
    const who = await whoIs(req), [top, [y]] = await Promise.all([gdTop(d, 10), kv(['LRANGE', 'gd:winners', '0', '0'])]);
    let me = null;
    if (who) { const [best, rank] = await kv(['ZSCORE', `gd:${d}:times`, who], ['ZRANK', `gd:${d}:times`, who]); me = { wallet: gdShort(who), bestMs: best == null ? null : +best, rank: rank == null ? null : rank + 1 }; }
    return send(res, 200, { day, top, me, yesterday: y?.[0] ? JSON.parse(y[0]) : null });
  }
  const who = await whoIs(req);
  if (!who) return send(res, 401, { error: 'Sign in with your wallet to post a Ghost of the Day time.' });
  if (b.gotd === 'attempt') {
    const ak = `gd:att:${d}:${who}`, [n] = await kv(['INCR', ak]); await kv(['EXPIRE', ak, String(2 * DAY / 1000)]);
    if (n > GD_ATTEMPTS) return send(res, 429, { error: 'That is a lot of attempts today. A new ghost comes at midnight UTC.' });
    const nonce = crypto.randomBytes(9).toString('hex'), t = now;
    const sig = hmac(`gd|${d}|${who}|${nonce}|${t}`), seed = parseInt(hmac(`gdseed|${d}|${who}|${nonce}`).slice(0, 8), 16) >>> 0;
    return send(res, 200, { token: { k: 'gd', d, n: nonce, t, sig }, seed, map: day.map, laps: GD_LAPS });
  }
  if (b.gotd === 'run') {
    const log = b.run, tk = log?.attempt;
    if (!tk || tk.k !== 'gd' || typeof tk.n !== 'string' || !/^[0-9a-f]{18}$/.test(tk.n) || !Number.isInteger(tk.t) || !Number.isInteger(tk.d) || typeof tk.sig !== 'string') return send(res, 400, { error: 'This run has no Ghost of the Day attempt.' });
    const want = hmac(`gd|${tk.d}|${who}|${tk.n}|${tk.t}`);
    if (want.length !== tk.sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(tk.sig))) return send(res, 400, { error: 'That attempt is not yours.' });
    if (tk.d !== d) return send(res, 400, { error: 'The day rolled over during your run: a new ghost is up.' });
    if (now - tk.t > ATTEMPT_TTL) return send(res, 400, { error: 'That attempt expired (15 minutes).' });
    const [fresh] = await kv(['SET', `gd:used:${tk.n}`, '1', 'NX']); await kv(['EXPIRE', `gd:used:${tk.n}`, String(2 * DAY / 1000)]);
    if (!fresh) return send(res, 400, { error: 'That attempt was already used.' });
    const seed = parseInt(hmac(`gdseed|${tk.d}|${who}|${tk.n}`).slice(0, 8), 16) >>> 0;
    const r = verifyKartRun(log, { map: day.map, laps: GD_LAPS, seed, items: true }); // boost-only item boxes allowed
    if (!r.ok) return send(res, 400, { error: 'Run not counted: ' + r.reason });
    if (!r.finished) return send(res, 200, { ok: true, finished: false });
    const [z0] = await kv(['ZRANGE', `gd:${d}:times`, '0', '0', 'WITHSCORES']), [lead] = pairs(z0);
    const [prev] = await kv(['ZSCORE', `gd:${d}:times`, who]);
    const better = prev == null || r.timeMs < +prev, ttl = String(3 * DAY / 1000);
    if (better) {
      const name = String(b.name || '').replace(/[^\w .$-]/g, '').trim().slice(0, 14) || gdShort(who);
      const keep = { v: 2, map: log.map, laps: log.laps, slot: log.slot, driver: { id: log.driver?.id }, band: log.band, offCap: log.offCap, rocket: 0, items: log.items ? 1 : 0, rle: log.rle }; // the ghost: inputs only, no token
      await kv(['ZADD', `gd:${d}:times`, 'LT', String(r.timeMs), who], ['HSET', `gd:${d}:runs`, who, JSON.stringify({ name, log: keep, seed })], ['HSET', `gd:${d}:who`, who, JSON.stringify({ name, driver: log.driver?.id || '' })],
        ['EXPIRE', `gd:${d}:times`, ttl], ['EXPIRE', `gd:${d}:runs`, ttl], ['EXPIRE', `gd:${d}:who`, ttl]);
    }
    const [rank] = await kv(['ZRANK', `gd:${d}:times`, who]);
    return send(res, 200, { ok: true, finished: true, timeMs: r.timeMs, best: better, rank: rank + 1, leader: rank === 0, beatGhost: !!lead && lead[0] !== who && r.timeMs < lead[1], ghostMs: lead ? lead[1] : null });
  }
  send(res, 400, { error: 'Nothing to do.' });
}

module.exports = async (req, res) => {
  try {
    const now = Date.now(), wk = weekOf(now), week = weekInfo(wk), url = new URL(req.url, 'http://x');
    if (url.searchParams.has('gotd')) return await gotd(req, res, now, url, req.method === 'POST' ? await body(req) : {});
    if (req.method === 'POST') { const b0 = await body(req); if (b0.gotd !== undefined) return await gotd(req, res, now, url, b0); req.body = b0; }
    await finalize(wk);
    if (req.method === 'GET') {
      if (url.searchParams.has('history')) { const from = Math.max(0, Math.min(1000, +url.searchParams.get('from') || 0)); const [h] = await kv(['LRANGE', 'mw:history', String(from), String(from + 19)]); return send(res, 200, { history: (h || []).map(x => JSON.parse(x)) }); }
      const who = await whoIs(req);
      const [coins, [hist]] = await Promise.all([coinRows(wk, 25), kv(['LRANGE', 'mw:history', '0', '11'])]);
      let me = null;
      if (who) {
        const [pledge, points, runs, best] = await kv(['HGET', `mw:${wk}:pledge`, who], ['ZSCORE', `mw:${wk}:players`, who], ['GET', `mw:${wk}:runs:${dayOf(now)}:${who}`], ['GET', `mw:${wk}:best:${who}`]);
        me = { wallet: who, pledge, points: +points || 0, runsToday: +runs || 0, runsPerDay: RUNS_PER_DAY, bestMs: +best || null };
      }
      return send(res, 200, { week, coins, me, history: (hist || []).map(x => JSON.parse(x)), points: POINTS });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST' });
    const b = await body(req), who = await whoIs(req);
    if (!who) return send(res, 401, { error: 'Sign in with your wallet to take part in Meme Wars.' });

    if (b.pledge !== undefined) {
      const key = coinKey(b.pledge); if (!key) return send(res, 400, { error: 'Pick one of the roster coins or a Starknet token address.' });
      const [cur, pts] = await kv(['HGET', `mw:${wk}:pledge`, who], ['ZSCORE', `mw:${wk}:players`, who]);
      if (cur && cur !== key && +pts > 0) return send(res, 400, { error: 'You already scored for your coin this week. You can switch next week.' });
      const meta = ROSTER[key] || await tokenMeta(key);
      if (!meta) return send(res, 400, { error: "Couldn't find that token on GeckoTerminal. It needs a trading pool." });
      await kv(['HSET', `mw:${wk}:pledge`, who, key], ['HSET', `mw:${wk}:meta:${key}`, 'sym', meta.sym, 'name', meta.name, 'img', meta.img],
        ['EXPIRE', `mw:${wk}:pledge`, String(5 * WEEK / 1000)], ['EXPIRE', `mw:${wk}:meta:${key}`, String(5 * WEEK / 1000)]);
      return send(res, 200, { ok: true, pledge: key, coin: meta });
    }

    if (b.attempt !== undefined) {
      const [pledge] = await kv(['HGET', `mw:${wk}:pledge`, who]);
      if (!pledge) return send(res, 400, { error: 'Pick the coin you race for first.' });
      const [n] = await kv(['INCR', `mw:att:${dayOf(now)}:${who}`]); await kv(['EXPIRE', `mw:att:${dayOf(now)}:${who}`, String(2 * DAY / 1000)]);
      if (n > ATTEMPTS_PER_DAY) return send(res, 429, { error: 'That is a lot of attempts today. Come back tomorrow.' });
      const nonce = crypto.randomBytes(9).toString('hex'), t = now, w = wk;
      const sig = hmac(`${w}|${who}|${nonce}|${t}`), seed = parseInt(hmac(`seed|${w}|${who}|${nonce}`).slice(0, 8), 16) >>> 0;
      return send(res, 200, { token: { k: 'mw', w, n: nonce, t, sig }, seed, map: week.map, laps: LAPS });
    }

    if (b.run !== undefined) {
      const log = b.run, tk = log?.attempt;
      if (!tk || tk.k !== 'mw' || typeof tk.n !== 'string' || !/^[0-9a-f]{18}$/.test(tk.n) || !Number.isInteger(tk.t) || !Number.isInteger(tk.w) || typeof tk.sig !== 'string') return send(res, 400, { error: 'This run has no Meme Wars attempt.' });
      const want = hmac(`${tk.w}|${who}|${tk.n}|${tk.t}`);
      if (want.length !== tk.sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(tk.sig))) return send(res, 400, { error: 'That attempt is not yours.' });
      if (tk.w !== wk) return send(res, 400, { error: 'That attempt was for last week.' });
      if (now - tk.t > ATTEMPT_TTL) return send(res, 400, { error: 'That attempt expired (15 minutes).' });
      const [fresh] = await kv(['SET', `mw:used:${tk.n}`, '1', 'NX']); await kv(['EXPIRE', `mw:used:${tk.n}`, String(2 * DAY / 1000)]);
      if (!fresh) return send(res, 400, { error: 'That attempt was already used.' });
      const seed = parseInt(hmac(`seed|${tk.w}|${who}|${tk.n}`).slice(0, 8), 16) >>> 0;
      const r = verifyKartRun(log, { map: week.map, laps: LAPS, seed, items: true }); // boost-only item boxes allowed
      if (!r.ok) return send(res, 400, { error: 'Run not counted: ' + r.reason });
      if (!r.finished) return send(res, 200, { ok: true, finished: false, points: 0, counted: false });
      const [pledge] = await kv(['HGET', `mw:${wk}:pledge`, who]);
      if (!pledge) return send(res, 400, { error: 'Pick the coin you race for first.' });
      const medal = medalOf(week.map, r.timeMs), points = POINTS[medal];
      const dk = `mw:${wk}:runs:${dayOf(now)}:${who}`, [runs] = await kv(['INCR', dk]); await kv(['EXPIRE', dk, String(2 * DAY / 1000)]);
      const [best] = await kv(['GET', `mw:${wk}:best:${who}`]);
      if (!best || r.timeMs < +best) await kv(['SET', `mw:${wk}:best:${who}`, String(r.timeMs)], ['EXPIRE', `mw:${wk}:best:${who}`, String(5 * WEEK / 1000)]);
      if (runs > RUNS_PER_DAY) return send(res, 200, { ok: true, finished: true, timeMs: r.timeMs, medal, points: 0, counted: false, note: `Only ${RUNS_PER_DAY} runs a day count. Your time is saved as your best if it is.` });
      const ttl = String(5 * WEEK / 1000);
      await kv(['ZINCRBY', `mw:${wk}:coins`, String(points), pledge], ['ZINCRBY', `mw:${wk}:players`, String(points), who], ['ZINCRBY', `mw:${wk}:cp:${pledge}`, String(points), who],
        ['EXPIRE', `mw:${wk}:coins`, ttl], ['EXPIRE', `mw:${wk}:players`, ttl], ['EXPIRE', `mw:${wk}:cp:${pledge}`, ttl]);
      return send(res, 200, { ok: true, finished: true, timeMs: r.timeMs, medal, points, counted: true, runsLeft: RUNS_PER_DAY - runs });
    }
    send(res, 400, { error: 'Nothing to do.' });
  } catch (e) {
    send(res, e.code === 400 ? 400 : 500, { error: e.code === 400 ? e.message.replace('Meme Wars scoring', 'Ranked scoring') : 'The server is busy. Try again in a moment.' });
  }
};
module.exports._test = { weekOf, weekInfo, medalOf, memCmd, mem, dayIdx, dayInfo };
