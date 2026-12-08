// Degenz Kart tournaments: races booked for a set time with a set number of human players.
//
// An event is a stored record (it outlives any browser). The race itself still runs peer-to-peer in a player's
// browser: when doors open, the first player to arrive hosts the room and reports its code here, everyone else
// with the link joins that room, and if the host drops out the next player re-hosts. Nothing is ever deleted by
// hand: every stage has an end time and Redis drops the data when it passes.
//
//   GET  /api/events?list=1              -> { events: [...] }            upcoming and open events
//   GET  /api/events?id=ABC123           -> event (with its live status)
//   GET  /api/events?card=ABC123         -> 1200×630 PNG card for X / link previews
//   GET  /api/events?share=ABC123        -> tiny HTML page with the card as og:image, then on to the race page
//                                           (vercel.json maps /e/<id> here, so that's the link people share)
//   POST { create: { title, at, tz, players, map, laps, mins } }   (signed in)  -> event
//   POST { cancel: id }                  (the creator, before it opens)
//   POST { room: id, code, players }     host heartbeat while the room is up  -> { room } (the room everyone should join)
//   POST { room: id, code, leave: true } the host is leaving: free the slot so the next player re-hosts at once
//   POST { results: id, code, order }    the host, once, when the race ends
//   POST { report: id, code, slot, finished, time, kills }   every player's own result, to check the host's
//
// Results settle themselves by fixed rules, with nobody approving anything. Each player's browser drives its own
// kart (the host only relays it), so each player's own report is the source for their own time or kills, and the
// host can't change anyone else's result. A time faster than physically possible (15 s a lap, or 85% of the map's
// world record) is disqualified automatically. A player whose report never arrives falls back to the host's record.
// The standings are rebuilt from those numbers.
//
// Paid events (only when api/_chain.js is configured; KART_NETWORK picks Sepolia or mainnet, KART_PAID=off is the kill
// switch): create takes { fee } in the event token (STRK on Sepolia, $DEGENZ on mainnet) and the server
// creates the event onchain (contracts/degenz_kart). Players pay the entry fee from their own wallet (approve + join,
// sent by the page). Each player's report carries their signed-in wallet. Once the results are final, the server
// signs the ranking (wallets of finishers who paid, in finishing order) and sends settle(): the contract pays
// 50/30/20 straight from the pool, and the winner gets a kart NFT. If nobody who paid finished, the event is
// cancelled onchain and players claim refunds. GET ?id also returns { chain } with the pool and whether you paid.
//
// Status: scheduled (until 10 min before) -> open (until 15 min after the start, or until results) -> finished |
// expired (nobody played) | cancelled. Records expire 7 days after the start time.
const crypto = require('crypto');
const RURL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RTOK = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const SITE = (process.env.SITE_URL || 'https://www.starknetdegenz.fun').replace(/\/+$/, '');
const mem = globalThis.__pfauth || (globalThis.__pfauth = { kv: new Map() }); // shares the sign-in sessions in local dev
const REG = 24 * 3600000; // paid registration opens 24h before the start (or at creation) and closes at the start
const MIN = 60000, DOORS = 10 * MIN, GRACE = 15 * MIN, KEEP = 7 * 86400000, MAX_AHEAD = 30 * 86400000, PER_WALLET = 3;
const MAPS = {
  bonfire: ['race', 'Bonfire Bay'], night: ['race', 'Night Rally'], halloween: ['race', 'Pumpkin Pass'], chain: ['race', 'Block Runner'], quantum: ['race', 'Quantum Loop'], frost: ['race', 'Frostbite Pass'], canyon: ['race', 'Canyon Eight'], moon: ['race', 'Moon Speedway'],
  pit: ['arena', 'The Pit'], degenz: ['arena', 'Degen Plaza'], stack: ['arena', 'Sky Stack'], maze: ['arena', 'Rug Maze'],
};

// Sepolia test deployments keep their tournaments apart from the live ones (same Redis): ev:* -> sep:ev:*
const KP = process.env.KART_NETWORK === 'sepolia' && process.env.VERCEL_ENV !== 'production' ? 'sep:' : ''; // production uses the live keys even while paid events run on Sepolia
const pk = k => KP && typeof k === 'string' && k.startsWith('ev:') ? KP + k : k;
async function kv(...cmds) {
  if (KP) cmds = cmds.map(([c, ...a]) => c === 'MGET' ? [c, ...a.map(pk)] : [c, pk(a[0]), ...a.slice(1)]);
  if (!RURL) return cmds.map(([c, k, ...a]) => {
    const m = mem.kv;
    const exp = m.get('exp:' + k); if (exp && exp < Date.now()) { m.delete(k); m.delete('exp:' + k); } // EX / PX like Redis
    if (c === 'GET') return m.get(k) ?? null;
    if (c === 'DEL') { m.delete(k); return 1; }
    if (c === 'SET') { if (a.includes('NX') && m.has(k)) return null; m.set(k, a[0]); const i = a.findIndex(x => x === 'EX' || x === 'PX'); if (i > 0) m.set('exp:' + k, Date.now() + +a[i + 1] * (a[i] === 'EX' ? 1000 : 1)); else m.delete('exp:' + k); return 'OK'; }
    if (c === 'EXPIRE') return 1;
    if (c === 'ZADD') { const z = m.get(k) || new Map(); z.set(a[1], +a[0]); m.set(k, z); return 1; }
    if (c === 'ZRANGEBYSCORE') { const z = m.get(k) || new Map(); return [...z].filter(([, s]) => s >= +a[0]).sort((x, y) => x[1] - y[1]).map(([v]) => v); }
    if (c === 'ZREM') { m.get(k)?.delete(a[0]); return 1; }
    if (c === 'MGET') return [k, ...a].map(x => m.get(x) ?? null);
    if (c === 'INCR') { const v = (+m.get(k) || 0) + 1; m.set(k, String(v)); return v; }
    if (c === 'HSETNX') { const h = m.get(k) || new Map(); if (h.has(a[0])) return 0; h.set(a[0], a[1]); m.set(k, h); return 1; }
    if (c === 'HGETALL') { const h = m.get(k); return h instanceof Map ? [...h].flat() : []; }
    if (c === 'LPUSH') { const l = m.get(k) || []; l.unshift(...a.reverse()); m.set(k, l); return l.length; }
    if (c === 'LTRIM') { const l = m.get(k) || []; m.set(k, l.slice(+a[0], +a[1] + 1)); return 'OK'; }
    if (c === 'LRANGE') return (m.get(k) || []).slice(+a[0], +a[1] === -1 ? undefined : +a[1] + 1);
    if (c === 'ZCARD') return (m.get(k) || new Map()).size;
    if (c === 'PEXPIRE' || c === 'ZRANGE') return c === 'ZRANGE' ? [] : 1;
    return null;
  });
  const r = await fetch(RURL + '/pipeline', { method: 'POST', headers: { authorization: 'Bearer ' + RTOK, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('store ' + r.status);
  return (await r.json()).map(x => x.result);
}
function body(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise(res => { let s = ''; req.on('data', c => { s += c; if (s.length > 200000) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(s)); } catch { res({}); } }); });
}
function send(res, code, obj) { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(obj)); }
const clean = (v, max) => String(v ?? '').replace(/[<>\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const int = (v, lo, hi, d) => { v = +v; return Number.isInteger(v) && v >= lo && v <= hi ? v : d; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const validId = id => /^[A-Z2-9]{6}$/.test(String(id || ''));
async function whoIs(req) {
  const tok = (String(req.headers.cookie || '').match(/(?:^|;\s*)pfs=([A-Za-z0-9]+)/) || [])[1];
  return tok ? (await kv(['GET', 'pf:sess:' + tok]))[0] : null;
}

async function fastestBelievable(e) {
  const board = (e.map === 'bonfire' ? 'race' : e.map) + e.laps;
  let wr = 0; try { const [z] = await kv(['ZRANGE', 'kart:' + board, '0', '0', 'WITHSCORES']); wr = +(z?.[1] || 0); } catch {}
  return Math.max(15 * e.laps, wr ? wr * 0.85 : 0);
}
function statusOf(e, now = Date.now()) {
  if (e.cancelled) return 'cancelled';
  if (e.results || e.chain?.settleTx || e.chain?.recovered === 'settled') return 'finished';
  if (now < e.at - DOORS) return 'scheduled';
  if (now <= e.at + GRACE) return 'open';
  return 'expired';
}
// reports live in their own hash (ev:reps:<id>), one field per wallet (paid) or seat (free), written with HSETNX so
// two players reporting at once can't overwrite each other. Older events kept them inside the event blob.
async function load(id) {
  const [raw] = await kv(['GET', 'ev:' + id]); if (!raw) return null;
  const e = JSON.parse(raw), [h] = await kv(['HGETALL', 'ev:reps:' + id]).catch(() => [null]), reps = { ...(e.reports || {}) };
  if (Array.isArray(h)) for (let i = 0; i < h.length; i += 2) { try { reps[h[i]] = JSON.parse(h[i + 1]); } catch {} }
  e.reports = reps; return e;
}
// paid events are kept 30 days: the contract's refund window opens 7 days after the start, and the record must outlive it
const ttl = e => String(Math.max(MIN, e.at + (e.chain ? 30 * 86400000 : KEEP) - Date.now()));
const save = e => { const { reports, ...rest } = e; return kv(['SET', 'ev:' + e.id, JSON.stringify(rest), 'PX', ttl(e)]); };
const repKey = w => 'w' + BigInt(w).toString(16); // paid: one report per wallet
// secrets fail closed: no KART_RESULT_KEY means no tickets and no attempts (never a public fallback key)
const KEY = () => { const k = process.env.KART_RESULT_KEY; if (!k) throw Object.assign(new Error('KART_RESULT_KEY is not set'), { closed: true }); return k; };
const hmac = (msg, tag) => crypto.createHmac('sha256', KEY()).update(tag + '|' + msg).digest('hex');
// ranked attempts: the server hands out { token, seed } before a race; the run log must carry the token, and the
// seed (derived here, never sent back by the client) feeds the replay. Each token works once, for one event and one
// wallet (paid) and only until shortly after the event closes. At most ATTEMPTS per wallet (or visitor) per event.
const ATTEMPTS = 5, ATTEMPT_TTL = 45 * MIN;
const seedOf = (id, w, n) => parseInt(hmac(`${id}|${w}|${n}`, 'seed').slice(0, 8), 16) >>> 0;
function issueAttempt(id, w) {
  const n = crypto.randomBytes(8).toString('hex'), t = Date.now();
  return { token: { e: id, w, n, t, s: hmac(`${id}|${w}|${n}|${t}`, 'att').slice(0, 32) }, seed: seedOf(id, w, n) };
}
async function checkAttempt(tok, e, wallet) {
  if (!tok || typeof tok !== 'object') return { ok: false, reason: 'no attempt' };
  const { e: id, w, n, t, s } = tok;
  if (typeof s !== 'string' || s.length !== 32 || typeof n !== 'string' || !Number.isFinite(t)) return { ok: false, reason: 'bad attempt' };
  if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(hmac(`${id}|${w}|${n}|${t}`, 'att').slice(0, 32)))) return { ok: false, reason: 'forged attempt' };
  if (id !== e.id) return { ok: false, reason: 'attempt is for another event' };
  if (e.chain && (!wallet || !/^0x[0-9a-f]+$/i.test(String(w)) || BigInt(w) !== BigInt(wallet))) return { ok: false, reason: 'attempt is for another wallet' };
  if (Date.now() - t > ATTEMPT_TTL || t < e.at - DOORS - 5 * MIN) return { ok: false, reason: 'attempt expired' };
  const [fresh] = await kv(['SET', 'ev:attused:' + n, '1', 'NX', 'EX', String(3 * 86400)]);
  if (!fresh) return { ok: false, reason: 'attempt already used' };
  return { ok: true, seed: seedOf(id, w, n) };
}
const CH = () => { const c = require('./_chain.js'); if (!c.__locked) { c.__locked = true; c.setRelayerLock?.(relayerLock); c.setSharedCache?.({ get: async k => (await kv(['GET', k]))[0], set: (k, v, ms) => kv(['SET', k, v, 'PX', String(ms)]) }); c.setLogger?.(klog); } return c; }; // onchain side, loaded only when used
// every relayer tx goes through one global lock, so server instances never collide on the relayer's nonce
async function relayerLock(fn) {
  const tok = crypto.randomBytes(8).toString('hex');
  for (let i = 0; i < 30; i++) {
    const [ok] = await kv(['SET', 'ev:relayer', tok, 'NX', 'EX', '90']);
    if (ok) { try { return await fn(); } finally { const [cur] = await kv(['GET', 'ev:relayer']); if (cur === tok) await kv(['DEL', 'ev:relayer']); } }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('The relayer is busy, try again in a moment.');
}
// ---- audit log: every paid-tournament step as one JSON line in the Vercel logs ({"ev":"kart",...}) and in Redis: the
// last 1000 steps (ev:klog) and each event's own timeline (ev:log:<id>, 30 days), served by ?ops=log. Only public
// facts go in (wallets, amounts, tx hashes, times); URLs are cut to the host, keys never pass through here.
// Levels: info, and "alarm" for anything where money did not move as the rules say (search the logs for "alarm").
const scrub = v => typeof v === 'string' ? v.replace(/https?:\/\/([^/\s]+)\S*/g, '$1').slice(0, 300) : v;
function klog(type, data = {}) {
  const alarm = /alarm|mismatch|reverted|error/.test(type);
  const row = { t: Date.now(), type, ...data };
  const s = JSON.stringify(row, (k, v) => typeof v === 'bigint' ? String(v) : scrub(v));
  (alarm ? console.error : console.log)('{"ev":"kart","level":"' + (alarm ? 'alarm' : 'info') + '",' + s.slice(1));
  const cmds = [['LPUSH', 'ev:klog', s], ['LTRIM', 'ev:klog', '0', '999']];
  if (row.id) cmds.push(['LPUSH', 'ev:log:' + row.id, s], ['LTRIM', 'ev:log:' + row.id, '0', '299'], ['EXPIRE', 'ev:log:' + row.id, String(30 * 86400)]);
  if (alarm) cmds.push(['LPUSH', 'ev:kalarm', s], ['LTRIM', 'ev:kalarm', '0', '99']);
  return kv(...cmds).catch(() => {});
}
const EXPIRY = 7 * 86400000; // the contract's settle window: after start + 7 days only refunds are possible
// a paid entrant stays paid (the contract never un-joins), so a yes is cached; an RPC error is NOT a no
async function joinedCached(e, who) {
  const k = 'ev:joined:' + e.chain.contract + ':' + e.chain.id + ':' + BigInt(who).toString(16);
  const [hit] = await kv(['GET', k]); if (hit) return true;
  const yes = await CH().hasJoined(e.chain.id, who); // throws on RPC trouble
  if (yes) await kv(['SET', k, '1', 'EX', String(40 * 86400)]);
  return yes;
}
// entry fees offered, caps and the kill switch come from api/_chain.js (env): KART_FEES, KART_MAX_FEE, KART_MAX_POOL, KART_PAID
// open: new paid events and pay buttons. With the kill switch on it is false, but history and refunds stay reachable.
const paidCfg = () => CH().enabled ? { open: CH().paidOpen, network: CH().NET, fees: CH().paidOpen ? CH().FEES : [], symbol: CH().SYMBOL, decimals: CH().DECIMALS, tournaments: CH().T, karts: CH().K, explorer: CH().EXPLORER } : null;
const REPORT_WAIT = 2 * MIN; // after this, players who never reported keep the host's record
// paid events: runs count from the doors until this deadline. Standings go final earlier only when every paid entrant
// has a verified run and registration has closed (the start); nobody can close the window by reporting or posting early.
const paidDeadline = e => e.at + GRACE + REPORT_WAIT;
const fmtTime = t => { const m = Math.floor(t / 60), x = t - m * 60; return `${m}:${x.toFixed(2).padStart(5, '0')}`; };
// final standings: own reports first, host record as fallback, impossible results disqualified, then re-sorted
function settle(e, now = Date.now()) {
  if (e.chain) return settlePaid(e, now);
  if (!e.results) return null;
  const rows = e.results.map(r => {
    const rep = e.reports?.['s' + r.slot] || e.reports?.[r.slot], own = r.human && rep && (!e.resultsCode || rep.code === e.resultsCode) ? rep : null, src = own || r; // reports from another room don't count
    const finished = !!src.finished, time = +src.time || 0, kills = +src.kills || 0;
    const dq = e.mode === 'race' ? finished && time < (e.minTime || 15 * e.laps) : kills > 25 * e.mins;
    return { slot: r.slot, name: r.name, human: r.human, finished, time, kills, dq, own: !!own, hostPlace: r.place };
  });
  rows.sort((a, b) => (a.dq - b.dq) || (e.mode === 'race'
    ? (b.finished - a.finished) || (a.finished ? a.time - b.time : a.hostPlace - b.hostPlace)
    : (b.kills - a.kills) || (a.hostPlace - b.hostPlace)));
  const out = rows.map((r, i) => ({ place: i + 1, name: r.name, human: r.human, dq: r.dq, score: r.dq ? 'DQ' : e.mode === 'race' ? (r.finished ? fmtTime(r.time) : 'DNF') : `${r.kills} kills` }));
  const waiting = rows.some(r => r.human && !r.own) && now < (e.finishedAt || 0) + REPORT_WAIT;
  const prize = rows.filter(r => r.human && !r.dq && (e.mode !== 'race' || r.finished)).map(r => r.slot);
  return { rows: out, state: waiting ? 'counting' : 'final', prize };
}
// paid events: standings come only from paid entrants' own reports (one per wallet), never from the host's order.
// Only replay-verified finishes count; impossible times are disqualified; equal times go to the earlier report.
function settlePaid(e, now) {
  const reps = Object.entries(e.reports || {}).filter(([k, r]) => k.startsWith('w') && r.wallet);
  if (!reps.length && !e.results) return null;
  const rows = reps.map(([, r]) => {
    const finished = !!(r.verified && r.finished), timeMs = finished ? +r.timeMs || 0 : 0;
    return { wallet: r.wallet, name: r.name || ('0x' + BigInt(r.wallet).toString(16).slice(0, 4) + '…' + BigInt(r.wallet).toString(16).slice(-4)).toUpperCase(), finished, timeMs, at: +r.at || 0, dq: finished && timeMs < (e.minTime || 15 * e.laps) * 1000 };
  });
  rows.sort((a, b) => (a.dq - b.dq) || (b.finished - a.finished) || (a.finished ? a.timeMs - b.timeMs : 0) || a.at - b.at);
  const out = rows.map((r, i) => ({ place: i + 1, name: r.name, human: true, dq: r.dq, score: r.dq ? 'DQ' : r.finished ? fmtTime(r.timeMs / 1000) : 'DNF' }));
  const waiting = !e.chain.done && !e.allIn && now < paidDeadline(e); // allIn: chainSettle saw every entrant's verified run
  return { rows: out, state: waiting ? 'counting' : 'final', prize: rows.filter(r => r.finished && !r.dq).map(r => r.wallet) };
}
// an event's onchain id only means something on the contract it was made on. When the site moves network or
// contract (Sepolia -> mainnet), older events must never be read, settled or cancelled against the new one.
const RPC_DOWN = Symbol('rpc'), RPC_MSG = { error: 'Could not check your entry on the chain right now. Trying again…', retry: true };
const onThisChain = e => !!e.chain && CH().enabled && e.chain.network === CH().NET && !!e.chain.contract && BigInt(e.chain.contract) === BigInt(CH().T);
// registration closes at the start: too few paid players -> cancel onchain so everyone can claim their entry back
async function chainMin(e) {
  if (!e.chain || e.chain.done || e.cancelled || !onThisChain(e) || Date.now() < e.at) return e;
  let info; try { info = await CH().eventInfo(e.chain.id, { fresh: true }); } catch { return e; }
  if (info.players >= (e.minPlayers || 2) || info.status !== 'open') return e;
  const [lock] = await kv(['SET', 'ev:chainlock:' + e.id, '1', 'NX', 'EX', '300']); if (!lock) return e;
  try {
    const fresh = await load(e.id) || e;
    fresh.chain.cancelTx = await CH().cancel(e.chain.id); fresh.chain.done = Date.now();
    fresh.cancelled = Date.now(); fresh.cancelReason = 'min'; fresh.registeredAtClose = info.players;
    klog('cancel-min-players', { id: e.id, chainId: e.chain.id, players: info.players, min: e.minPlayers || 2, pool: info.pool, tx: fresh.chain.cancelTx });
    await save(fresh); await kv(['ZREM', 'ev:list', e.id]); // record the landed cancel before anything slower
    if (await pushRefunds(fresh)) await save(fresh);
    return fresh;
  } catch (err) { e.chain.error = String(err.message || err).slice(0, 200); await kv(['DEL', 'ev:chainlock:' + e.id]); return e; }
}
// once the standings are final: sign the ranking and pay out onchain (or cancel so everyone can refund)
async function chainSettle(e) {
  if (!e.chain || e.chain.done || !onThisChain(e)) return e;
  let chk = settle(e) || (Date.now() > paidDeadline(e) ? { state: 'final', prize: [] } : null);
  if (chk && chk.state !== 'final' && Date.now() >= e.at + MIN) { // everyone who paid has a verified run: no need to wait
    // (a minute after the start, so a join mined just before start_time is in; the entrant list must match the contract's count)
    try { const [ent, info] = await Promise.all([CH().entrants(e.chain.id, { fresh: true }), CH().eventInfo(e.chain.id, { fresh: true })]); if (ent?.length && ent.length === info.players && ent.every(w => e.reports?.[repKey(w)]?.verified)) { e.allIn = true; chk = settle(e); } } catch {}
  }
  const expired = Date.now() > e.at + EXPIRY - 5 * MIN; // too close to the contract's deadline for a settle to land safely
  if (!expired && (!chk || chk.state !== 'final')) return e;
  const [lock] = await kv(['SET', 'ev:chainlock:' + e.id, '1', 'NX', 'EX', '300']); if (!lock) return e;
  try {
    // a settle or cancel whose tx landed after this server gave up waiting: never send a second one, just record it
    const info = await CH().eventInfo(e.chain.id, { fresh: true });
    if (info.status === 'settled' || info.status === 'cancelled') {
      const fresh = await load(e.id) || e; fresh.chain.done = Date.now(); fresh.chain.recovered = info.status; delete fresh.chain.error;
      klog('recovered-landed-tx', { id: e.id, chainId: e.chain.id, status: info.status, pendingTx: e.chain.pendingTx || null });
      if (info.status === 'cancelled') fresh.cancelled ||= Date.now();
      await save(fresh);
      if (info.status === 'cancelled' && await pushRefunds(fresh)) await save(fresh);
      return fresh;
    }
    if (expired) { // never settled in time: the contract now only refunds. v3 pushes them; on v2 players claim.
      if (Date.now() < e.at + EXPIRY + MIN) { await kv(['DEL', 'ev:chainlock:' + e.id]); return e; } // wait until it's really expired onchain
      const fresh = await load(e.id) || e; fresh.chain.done = Date.now(); fresh.chain.expired = true; fresh.cancelled ||= Date.now(); fresh.cancelReason ||= 'expired';
      klog('expired-refunding', { id: e.id, chainId: e.chain.id, pool: info.pool, players: info.players });
      await save(fresh); if (await pushRefunds(fresh)) await save(fresh);
      return fresh;
    }
    const seen = new Set(), ranking = [], keys = [];
    for (const w of chk.prize) { if (!seen.has(BigInt(w))) { seen.add(BigInt(w)); ranking.push(w); keys.push(repKey(w)); } }
    const times = keys.map(k => e.reports[k].timeMs);
    const logs = keys.length ? ((await kv(['MGET', ...keys.map(k => 'ev:run:' + e.id + ':' + k)]))[0] || []).map(x => x || '') : [];
    const fresh = await load(e.id) || e; // pick up anything saved meanwhile
    if (ranking.length) {
      klog('settle-decision', { id: e.id, chainId: e.chain.id, why: e.allIn ? 'every entrant reported' : 'report window closed', ranking, times, reports: Object.keys(e.reports || {}).length });
      const st = await CH().settle(e.chain.id, ranking, times, logs);
      fresh.chain.audit = st.audit;
      klog(!st.audit ? 'payout-sent' : st.audit.ok ? 'payout-verified' : 'payout-mismatch-alarm', { id: e.id, chainId: e.chain.id, tx: st.tx, ...st.audit });
      fresh.chain.settleTx = st.tx; fresh.chain.logsHash = st.logsHash; fresh.chain.times = times;
      fresh.chain.ranking = ranking; fresh.chain.done = Date.now(); if (CH().K) fresh.chain.mintPending = 1;
      await save(fresh); await kv(['DEL', 'ev:results']); // the payout is recorded first; the kart mint is a later sweep step
      return fresh;
    }
    klog('cancel-no-finisher', { id: e.id, chainId: e.chain.id, reports: Object.keys(e.reports || {}).length });
    fresh.chain.cancelTx = await CH().cancel(e.chain.id); // nobody who paid finished: everyone gets their entry back
    fresh.chain.done = Date.now(); await save(fresh);
    if (await pushRefunds(fresh)) await save(fresh);
    return fresh;
  } catch (err) {
    e.chain.error = String(err.message || err).slice(0, 200);
    klog('settle-error', { id: e.id, chainId: e.chain.id, err: e.chain.error, tx: err.txHash || null, pending: !!(err.txHash && !err.reverted) });
    if (err.txHash && !err.reverted) { e.chain.pendingTx = err.txHash; await save(e); return e; } // keep the lock (5 min): it may still land
    await kv(['DEL', 'ev:chainlock:' + e.id]); return e;
  }
}
// the winner's kart NFT, sent after the payout by a later sweep (a slow mint must never hold up a settle). 3 tries.
async function chainMint(e) {
  if (!e.chain?.mintPending || !e.chain.ranking?.length || !onThisChain(e)) return e;
  const [lock] = await kv(['SET', 'ev:mintlock:' + e.id, '1', 'NX', 'EX', '300']); if (!lock) return e;
  const fresh = await load(e.id) || e;
  try { fresh.chain.kart = await CH().mintKart(fresh.chain.ranking[0], e.id); delete fresh.chain.mintPending; delete fresh.chain.kartError; klog('kart-minted', { id: e.id, to: fresh.chain.ranking[0], kart: fresh.chain.kart }); }
  catch (err) { fresh.chain.kartError = String(err.message || err).slice(0, 120); if (err.txHash || ++fresh.chain.mintPending > 3) delete fresh.chain.mintPending; else await kv(['DEL', 'ev:mintlock:' + e.id]); }
  await save(fresh); return fresh;
}
// v3 contract: after a cancel the server pushes every entry fee back (refund_many), so nobody has to claim.
// Best effort: if it fails, players can still claim_refund themselves (the page shows the button).
// Returns true when it changed the record (the caller saves again). Always called after the cancel is saved.
async function pushRefunds(e) {
  if (CH().V < 3) return false;
  try {
    const txs = await CH().refundAll(e.chain.id); if (txs.length) e.chain.refundTxs = [...txs];
    if (txs.audit) { e.chain.refundAudit = txs.audit; klog(txs.audit.ok ? 'refunds-verified' : 'refund-mismatch-alarm', { id: e.id, chainId: e.chain.id, txs: [...txs], ...txs.audit }); }
  } catch (err) { e.chain.refundError = String(err.message || err).slice(0, 160); klog('refund-push-error', { id: e.id, chainId: e.chain.id, err: e.chain.refundError, note: 'players can still claim_refund under Mine' }); }
  return true;
}
// settlement sweep: every paid event past its start gets its minimum-players check and its payout (or cancel),
// even if nobody opens its page. Run by the cron (daily on Hobby) and, at most once a minute, by the event list.
async function sweep(reason) {
  const [ids] = await kv(['ZRANGEBYSCORE', 'ev:chainpending', '0', String(Date.now())]), out = [];
  for (const id of (ids || []).slice(0, 2)) { // at most 2 per run: each can wait up to 40 s per tx and the function stops at 60 s
    let e = await load(id); if (!e) { await kv(['ZREM', 'ev:chainpending', id]); continue; }
    e = await chainMint(await chainSettle(await chainMin(e)));
    if (!e.chain || ((e.chain.done || e.cancelled) && !e.chain.mintPending) || !onThisChain(e)) await kv(['ZREM', 'ev:chainpending', id]); // another network's events leave the queue
    else await kv(['ZADD', 'ev:chainpending', String(Date.now()), id]); // to the back of the queue: events still waiting must not starve the rest (2 per run)
    out.push({ id, done: !!e.chain?.done, cancelled: !!e.cancelled, error: e.chain?.error || null });
    if (e.chain?.error) console.log(JSON.stringify({ ev: 'kart-settle-error', id, reason, err: e.chain.error }));
  }
  await kv(['SET', 'ev:lastsweep', JSON.stringify({ t: Date.now(), reason, due: (ids || []).length, handled: out.length })]);
  if (out.length) klog('sweep', { reason, due: (ids || []).length, handled: out });
  return out;
}
// ---- health: is everything that keeps money safe in place right now?
// escrow: the contract's token balance must equal the sum of every event's pool (the contract lowers a pool on each
// payout and refund). Events that ended with an empty pool are final and remembered, so only live ones are re-read.
async function health() {
  const C = CH(), out = { t: Date.now(), enabled: C.enabled, paidOpen: C.paidOpen, network: C.NET || null, version: C.V, token: C.TOKEN || null, symbol: C.SYMBOL, fees: C.FEES, maxFee: String(C.MAX_FEE ?? ''), maxPool: String(C.MAX_POOL ?? ''), nodes: C.nodeStatus?.() || [], checks: {} };
  if (!C.enabled) return out;
  try {
    out.contract = await C.contractState();
    let sum = 0n; const open = [];
    for (let id = out.contract.eventCount; id >= 1; id--) {
      const fk = 'ev:final:' + C.T + ':' + id; const [fin] = await kv(['GET', fk]); if (fin) continue;
      const info = await C.eventInfo(id);
      if (info.token && BigInt(info.token) !== BigInt(C.TOKEN)) continue;
      sum += BigInt(info.pool);
      if (info.pool === '0' && info.status !== 'open') await kv(['SET', fk, '1', 'EX', String(400 * 86400)]); else open.push({ chainId: id, status: info.status, pool: info.pool, players: info.players });
    }
    out.escrow = { balance: out.contract.escrowBalance, sumOfPools: String(sum), ok: BigInt(out.contract.escrowBalance) >= sum, live: open.slice(0, 50) };
    const strk = BigInt(out.contract.relayerStrk);
    out.checks = {
      escrowCoversPools: out.escrow.ok,
      signerMatchesContract: out.contract.signerMatches === true,
      relayerIsOperator: out.contract.relayerIsOperator === true,
      notPaused: out.contract.paused !== true,
      capsMatch: out.contract.capsMatchServer === true || out.contract.capsMatchServer === undefined,
      relayerGasOk: strk >= 5n * 10n ** 18n,
    };
  } catch (err) { out.error = String(err.message || err).slice(0, 200); }
  const [last, q, alarms] = await kv(['GET', 'ev:lastsweep'], ['ZCARD', 'ev:chainpending'], ['LRANGE', 'ev:kalarm', '0', '9']);
  out.lastSweep = last ? JSON.parse(last) : null; out.queue = q; out.recentAlarms = (alarms || []).map(x => JSON.parse(x));
  out.ok = !out.error && Object.values(out.checks).every(Boolean) && out.recentAlarms.every(a => Date.now() - a.t > 86400000);
  if (!out.escrow?.ok && out.escrow) klog('escrow-mismatch-alarm', { balance: out.escrow.balance, sumOfPools: out.escrow.sumOfPools });
  await kv(['SET', 'ev:health', JSON.stringify(out), 'EX', '30']);
  return out;
}
// a paid ticket: proof for the room host that this wallet paid the entry (signed here, checked here)
const ticketOf = (id, wallet) => hmac(id + ':' + BigInt(wallet).toString(16), 'kart-ticket').slice(0, 32); // throws if the key is missing
async function chainView(e, who) {
  if (!e.chain) return null;
  const here = onThisChain(e);
  const c = { network: e.chain.network, contract: e.chain.contract, id: e.chain.id, fee: e.chain.fee, token: e.chain.token, symbol: e.chain.symbol || 'STRK', decimals: e.chain.decimals ?? 18, explorer: CH().EXPLORER, refundTxs: e.chain.refundTxs || null,
    createTx: e.chain.tx, settleTx: e.chain.settleTx || null, times: e.chain.times || null, logsHash: e.chain.logsHash || null, cancelTx: e.chain.cancelTx || null, ranking: e.chain.ranking || null, kart: e.chain.kart || null, kartError: e.chain.kartError || null, error: e.chain.error || null };
  if (!here) return { ...c, otherNetwork: true }; // made on another network or contract: show what's stored, read nothing
  try { Object.assign(c, await CH().eventInfo(e.chain.id)); } catch {}
  if (who) { try { c.paid = await joinedCached(e, who); } catch { c.paid = null; } c.you = who; if (c.paid) { try { c.ticket = { wallet: who, value: ticketOf(e.id, who) }; } catch {} } }
  try { c.registered = await CH().entrants(e.chain.id); } catch { c.registered = null; }
  if (CH().paidOpen && c.status === 'open') c.joinCalls = await CH().joinCalls(e.chain.id, e.chain.fee); // kill switch: no pay button
  return c;
}
async function view(e, showRoom = !e.chain) {
  const [room] = await kv(['GET', 'ev:room:' + e.id]);
  const { creator, ...pub } = e;
  const chk = settle(e); delete pub.reports; delete pub.minTime; delete pub.verdict;
  if (chk) pub.results = chk.rows;
  return { ...pub, resultState: chk?.state || null, by: creator ? creator.slice(0, 6) + '…' + creator.slice(-4) : '', mine: false, status: statusOf(e), regAt: Math.max(e.created || 0, e.at - REG), doorsAt: e.at - DOORS, closesAt: e.at + GRACE, room: room ? (showRoom ? JSON.parse(room) : { live: true }) : null, link: `${SITE}/e/${e.id}` };
}

// ---------------- share card (PNG) ----------------
// fonts ship with the code (api/_fonts, Latin subsets of Anton and Archivo, open licence): no download per cold start
const FONTS = [['Anton', 400, 'anton-400'], ['Archivo', 500, 'archivo-500'], ['Archivo', 700, 'archivo-700']]
  .map(([name, weight, file]) => { try { return { name, weight, style: 'normal', data: require('fs').readFileSync(require('path').join(__dirname, '_fonts', file + '.woff')) }; } catch { return null; } }).filter(Boolean);
let wolfP; // the wolf picture, fetched once per warm server instance and kept in memory (≈60 KB)
const wolf = () => (wolfP ||= fetch(`${SITE}/racers/degenz.png`).then(r => r.ok ? r.arrayBuffer() : null).then(b => b && 'data:image/png;base64,' + Buffer.from(b).toString('base64')).catch(() => { wolfP = null; return null; }));
const h = (type, style, children) => ({ type, props: { style: { display: 'flex', ...style }, children } });
function when(e) {
  const d = new Date(e.at), f = (o, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...o }).format(d);
  let local = '', zone = e.tz;
  try { local = f({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }, e.tz); zone = f({ timeZoneName: 'short' }, e.tz).split(' ').pop(); } catch { zone = 'UTC'; local = f({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }, 'UTC'); }
  return { local: `${local} ${zone}`, utc: f({ hour: '2-digit', minute: '2-digit', hour12: false }, 'UTC') + ' UTC' };
}
async function card(e) {
  const { ImageResponse } = await import('@vercel/og'), wolfSrc = await wolf();
  const st = statusOf(e), [world, mapName] = MAPS[e.map] || ['race', e.map], t = when(e);
  const pill = (txt, bg, fg = '#150b05') => h('div', { background: bg, color: fg, borderRadius: 999, padding: '8px 22px', fontSize: 26, fontFamily: 'Archivo', fontWeight: 700 }, txt);
  const settled = settle(e), rs = settled?.state;
  const badge = st === 'finished' ? (rs === 'counting' ? ['RESULTS COMING IN', '#e9c46a'] : ['🏆 FINAL RESULTS', '#e9c46a'])
    : { scheduled: ['UPCOMING', '#ff7a1f'], open: ['DOORS OPEN · JOIN NOW', '#4fd27a'], expired: ['ENDED', '#8f8079'], cancelled: ['CANCELLED', '#ff4b4b'] }[st];
  const top3 = (settled?.rows || []).filter(r => !r.dq).slice(0, 3);
  const body = top3.length
    ? h('div', { flexDirection: 'column', gap: 10, marginTop: 26 }, top3.map((r, i) => h('div', { alignItems: 'center', gap: 18, fontSize: i ? 38 : 52, fontFamily: 'Archivo', fontWeight: 700, color: i ? '#ece4dc' : '#ffd23f' }, [`${['🥇', '🥈', '🥉'][i]}`, h('div', {}, r.name), h('div', { color: '#8f8079', fontSize: 28, fontWeight: 500 }, r.score || '')])))
    : h('div', { flexDirection: 'column', gap: 14, marginTop: 30 }, [
      h('div', { fontSize: 44, fontFamily: 'Archivo', fontWeight: 700, color: '#ece4dc' }, `🗓️ ${t.local}`),
      h('div', { fontSize: 30, fontFamily: 'Archivo', fontWeight: 500, color: '#8f8079' }, `${t.utc} · times shown in your own zone on the page`),
    ]);
  const el = h('div', { width: '100%', height: '100%', flexDirection: 'column', justifyContent: 'space-between', padding: '56px 64px', background: 'radial-gradient(circle at 78% 18%, #4a2312 0%, #160c0b 45%, #070506 100%)', color: '#ece4dc', fontFamily: 'Archivo' }, [
    ...(wolfSrc ? [{ type: 'img', props: { src: wolfSrc, width: 300, height: 300, style: { position: 'absolute', right: 56, top: 170, borderRadius: 150, border: '8px solid #ff7a1f' } } }] : []),
    h('div', { flexDirection: 'column' }, [
      h('div', { alignItems: 'center', gap: 16, fontSize: 28, fontWeight: 700, color: '#ff7a1f', letterSpacing: 3 }, [h('div', {}, '🏁 DEGENZ KART TOURNAMENT'), pill(badge[0], badge[1])]),
      h('div', { fontFamily: 'Anton', fontSize: e.title.length > 26 ? 76 : 96, lineHeight: 1.02, marginTop: 18, textTransform: 'uppercase', color: '#fff6e3', maxWidth: 740 }, e.title),
      body,
    ]),
    h('div', { alignItems: 'center', justifyContent: 'space-between' }, [
      h('div', { gap: 14 }, [pill(`👥 ${e.players} PLAYERS`, '#2b2022', '#ece4dc'), pill(`${world === 'race' ? '🏁' : '💥'} ${mapName.toUpperCase()}`, '#2b2022', '#ece4dc'), pill(world === 'race' ? `${e.laps} LAP${e.laps > 1 ? "S" : ""}` : `${e.mins} MIN`, '#2b2022', '#ece4dc')]),
      h('div', { fontSize: 26, color: '#8f8079', fontWeight: 500 }, 'starknetdegenz.fun'),
    ]),
  ]);
  const r = new ImageResponse(el, { width: 1200, height: 630, fonts: FONTS, emoji: 'twemoji' });
  return Buffer.from(await r.arrayBuffer());
}
// Cards are drawn on demand and never stored by us. Each look has its own URL (status + result state + reports),
// so Vercel's CDN can cache it for good and forgets it when nobody asks any more. Creating or cancelling a tournament
// requests the new URL once so the CDN already has it when the link gets shared (X gives up on slow images).
const cardVer = e => statusOf(e) + (e.results ? '-' + settle(e).state + '-' + Object.keys(e.reports || {}).length : '');
const warmCard = e => process.env.VERCEL ? fetch(`${SITE}/api/events?card=${e.id}&v=${cardVer(e)}`, { signal: AbortSignal.timeout(9000) }).then(r => r.arrayBuffer()).catch(() => {}) : Promise.resolve();
// ---------------- daily sign-in card (no wallet address anywhere; values come from a signed token) ----------------
async function streakCard(c) {
  const { ImageResponse } = await import('@vercel/og'), wolfSrc = await wolf();
  const gain = d => c.claimXp(d) + (c.bonus[d] || 0), first = Math.max(1, c.streak - 4);
  const next = [7, 30, 100].find(n => n > c.streak), badge = { 7: 'Week Wolf', 30: 'Iron Howl', 100: 'Eternal Flame' }[next];
  const day = d => { const done = d <= c.streak, today = d === c.streak;
    return h('div', { flexDirection: 'column', alignItems: 'center', justifyContent: 'center', width: 104, height: 112, borderRadius: 16, gap: 4, background: today ? '#ff7a1f' : done ? 'rgba(255,122,31,.18)' : '#1d1516', border: `3px solid ${done ? '#ff7a1f' : '#3a2c2e'}`, color: today ? '#150b05' : done ? '#ffb27a' : '#8f8079' }, [
      h('div', { fontSize: 20, fontWeight: 700 }, `DAY ${d}`), h('div', { fontSize: 30 }, done ? '✅' : c.bonus[d] ? '🎁' : '🔒'), h('div', { fontSize: 19, fontWeight: 500 }, `+${gain(d)}`)]); };
  const el = h('div', { width: '100%', height: '100%', flexDirection: 'column', justifyContent: 'space-between', padding: '50px 64px', background: 'radial-gradient(circle at 78% 18%, #4a2312 0%, #160c0b 45%, #070506 100%)', color: '#ece4dc', fontFamily: 'Archivo' }, [
    ...(wolfSrc ? [{ type: 'img', props: { src: wolfSrc, width: 250, height: 250, style: { position: 'absolute', right: 60, top: 50, borderRadius: 125, border: '8px solid #ff7a1f' } } }] : []),
    h('div', { flexDirection: 'column' }, [
      h('div', { fontSize: 28, fontWeight: 700, color: '#ff7a1f', letterSpacing: 3 }, '🎁 DAILY SIGN-IN · STARKNET DEGENZ'),
      h('div', { fontFamily: 'Anton', fontSize: 108, lineHeight: 1.05, marginTop: 14, color: '#fff6e3' }, `🔥 ${c.streak}-DAY STREAK`),
      h('div', { fontSize: 34, fontWeight: 700, marginTop: 8 }, `${c.xp.toLocaleString('en')} XP · Level ${c.level}`),
    ]),
    h('div', { gap: 12 }, Array.from({ length: 7 }, (_, i) => day(first + i))),
    h('div', { justifyContent: 'space-between', fontSize: 25, color: '#8f8079', fontWeight: 500 }, [h('div', {}, next ? `${next - c.streak} more day${next - c.streak > 1 ? 's' : ''} to the ${badge} badge` : 'Eternal Flame unlocked'), h('div', {}, 'starknetdegenz.fun')]),
  ]);
  return Buffer.from(await new ImageResponse(el, { width: 1200, height: 630, fonts: FONTS, emoji: 'twemoji' }).arrayBuffer());
}
function streakPage(tok, c) {
  const title = `🔥 ${c.streak}-day streak on Starknet Degenz`, desc = `Level ${c.level} · ${c.xp} XP. Sign in daily, keep your streak, collect badges.`, img = `${SITE}/api/events?sc=${tok}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:type" content="website"><meta property="og:site_name" content="$DEGENZ"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:image" content="${img}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="${SITE}/s/${tok}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@StarknetDegenz"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${img}">
<style>body{background:#070506;color:#ece4dc;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}a{color:#ff7a1f}</style></head><body><p>Opening… <a href="/profile">tap here if nothing happens</a></p><script>location.replace('/profile')</script></body></html>`;
}
function sharePage(e) {
  const st = statusOf(e), t = when(e), [, mapName] = MAPS[e.map] || ['', e.map];
  const title = st === 'finished' ? `${e.title}: results` : `${e.title} · Degenz Kart tournament`;
  const desc = st === 'finished' ? `🥇 ${settle(e).rows.find(r => !r.dq)?.name || ''} won. ${e.players}-player ${mapName} race on Starknet Degenz.` : `${t.local} (${t.utc}) · ${e.players} players · ${mapName}. Join with the link: free, in your browser.`;
  // same image address format that worked on X from the start; the version makes every new look a new URL
  const ver = cardVer(e), img = `${SITE}/api/events?card=${e.id}&v=${ver}`, go = `/race?t=${e.id}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="$DEGENZ"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${img}"><meta property="og:image:type" content="image/png"><meta property="og:image:alt" content="${esc(title)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:url" content="${SITE}/e/${e.id}?v=${ver}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@StarknetDegenz"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${img}">
<style>body{background:#070506;color:#ece4dc;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}a{color:#ff7a1f}</style></head>
<body><p>Opening the tournament… <a href="${go}">tap here if nothing happens</a></p><script>location.replace(${JSON.stringify(go)})</script></body></html>`;
}

module.exports = async (req, res) => {
  try {
    if (!RURL && process.env.VERCEL) return send(res, 503, { error: 'store not configured' });
    const q = new URL(req.url, 'http://x').searchParams;
    if (req.method === 'GET') {
      if (q.get('sc') || q.get('ss')) {
        const tok = q.get('sc') || q.get('ss'), c = require('./_rewards.js').readShare(tok);
        if (!c) return send(res, 404, { error: 'bad link' });
        if (q.get('ss')) {
          if (process.env.VERCEL) await fetch(`${SITE}/api/events?sc=${tok}`, { signal: AbortSignal.timeout(9000) }).then(r => r.arrayBuffer()).catch(() => {}); // card ready before X asks
          res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('cache-control', 'public, max-age=60, s-maxage=86400');
          return res.end(streakPage(tok, c));
        }
        const png = await streakCard(c);
        res.statusCode = 200; res.setHeader('content-type', 'image/png'); res.setHeader('content-length', png.length); res.setHeader('cache-control', 'public, max-age=86400, s-maxage=31536000, immutable');
        return res.end(png);
      }
      if (q.get('card') || q.get('share')) {
        const id = String(q.get('card') || q.get('share')).toUpperCase(), e = validId(id) ? await load(id) : null;
        if (q.get('share')) {
          res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('cache-control', 'public, max-age=60, s-maxage=60');
          if (!e) { res.statusCode = 404; return res.end('<!doctype html><meta http-equiv="refresh" content="0; url=/race"><p>That tournament is gone. <a href="/race">Play Degenz Kart</a></p>'); }
          // make sure the card sits in the CDN near this server before X (or anyone) asks for the image: a hit takes
          // ~0.1 s, a miss draws it once (~3 s) and caches it. Slow first images are what make X show no picture.
          await warmCard(e);
          return res.end(sharePage(e));
        }
        if (!e) return send(res, 404, { error: 'no such event' });
        const png = await card(e);
        res.statusCode = 200; res.setHeader('content-type', 'image/png'); res.setHeader('content-length', png.length);
        // a versioned URL (/e/<id>/card-<look>.png) never changes content: the CDN may keep it; the bare ?card= form only briefly
        res.setHeader('cache-control', q.get('f') || q.get('v') ? 'public, max-age=86400, s-maxage=31536000, immutable' : 'public, max-age=60, s-maxage=300');
        return res.end(png);
      }
      if (q.get('ops')) {
        // public, read-only operations view: ?ops=health (config, contract roles, escrow check, relayer gas, queue,
        // recent alarms), ?ops=log (last steps), ?ops=log&id=<event> (one event's timeline). Public facts only.
        const what = q.get('ops');
        if (what === 'log') {
          const eid = q.get('id') && validId(String(q.get('id')).toUpperCase()) ? String(q.get('id')).toUpperCase() : null;
          const [rows] = await kv(['LRANGE', eid ? 'ev:log:' + eid : 'ev:klog', '0', String(Math.min(500, +q.get('n') || 200) - 1)]);
          res.setHeader('cache-control', 'no-store');
          return send(res, 200, { id: eid, log: (rows || []).map(x => JSON.parse(x)) });
        }
        if (what === 'health') {
          const [hit] = await kv(['GET', 'ev:health']); // 30 s: the escrow check reads every unsettled event
          const fresh = q.get('fresh') && process.env.CRON_SECRET && req.headers.authorization === 'Bearer ' + process.env.CRON_SECRET; // only the operator forces a re-read
          if (hit && !fresh) return send(res, 200, JSON.parse(hit));
          return send(res, 200, await health());
        }
        return send(res, 400, { error: 'ops=health | log' });
      }
      if (q.get('cron')) {
        const secret = process.env.CRON_SECRET; // Vercel sends it as a bearer token; without it the endpoint is closed
        if (!secret || req.headers.authorization !== 'Bearer ' + secret) return send(res, 401, { error: 'no' });
        return send(res, 200, { swept: await sweep('cron') });
      }
      if (q.get('results')) {
        // every finished paid tournament, from the contract (cached a minute: it reads all events)
        if (!CH().enabled) return send(res, 200, { events: [], network: null });
        const [hit] = await kv(['GET', 'ev:results']);
        if (hit) return send(res, 200, JSON.parse(hit));
        const out = { events: await CH().results(), explorer: CH().EXPLORER, network: CH().NET, symbol: CH().SYMBOL, at: Date.now() };
        await kv(['SET', 'ev:results', JSON.stringify(out), 'EX', '60']);
        return send(res, 200, out);
      }
      if (q.get('mine') || q.get('player')) {
        // a wallet's paid tournaments: your own (?mine=1, with refund buttons) or anyone's (?player=0x…, public: it's all onchain)
        const me = await whoIs(req).catch(() => null), pl = q.get('player');
        if (pl && !/^0x[0-9a-fA-F]{1,64}$/.test(pl)) return send(res, 400, { error: 'bad address' });
        const who = pl || me;
        if (!who) return send(res, 401, { error: 'Sign in to see your tournaments.' });
        if (!CH().enabled) return send(res, 200, { events: [], paid: null });
        let list; try { list = await CH().myEvents(who); } catch { return send(res, 503, { error: 'Could not read the chain right now. Try again in a moment.', retry: true }); }
        const metas = list.length ? (await kv(['MGET', ...list.map(x => 'ev:chainmeta:' + CH().T + ':' + x.id)]))[0] || [] : [];
        const self = !!me && BigInt(me) === BigInt(who);
        const events = list.map((x, i) => { const m = metas[i] ? JSON.parse(metas[i]) : null; return { ...x, title: x.title || m?.title || `Tournament #${x.id}`, link: m?.id || null, refundCall: self && x.refundable ? CH().refundCall(x.id) : null }; });
        return send(res, 200, { events, self, explorer: CH().EXPLORER, network: CH().NET, symbol: CH().SYMBOL });
      }
      if (q.get('id')) {
        const id = String(q.get('id')).toUpperCase(), e = validId(id) ? await load(id) : null;
        if (!e) return send(res, 404, { error: 'That tournament does not exist or has ended.' });
        if (e.chain && !e.chain.done && !e.cancelled) await kv(['ZADD', 'ev:chainpending', String(e.at), e.id]); // events made before the sweep existed
        const ev = await chainSettle(await chainMin(e)), who = await whoIs(req).catch(() => null), cv = await chainView(ev, who);
        return send(res, 200, { ...(await view(ev, !ev.chain || !!cv?.paid)), chain: cv, mine: !!who && who === e.creator });
      }
      if (CH().enabled) { const [go] = await kv(['SET', 'ev:sweeplock', '1', 'NX', 'EX', '60']); if (go) await sweep('list').catch(() => {}); }
      // list: everything not yet finished or expired, soonest first
      const ids = await kv(['ZRANGEBYSCORE', 'ev:list', String(Date.now() - GRACE), '+inf']);
      const raws = (ids[0] || []).length ? (await kv(['MGET', ...ids[0].slice(0, 60).map(i => 'ev:' + i)]))[0] : [];
      const events = [];
      for (const raw of raws || []) { if (!raw) continue; const e = JSON.parse(raw), st = statusOf(e); if (st === 'scheduled' || st === 'open') events.push(await view(e)); }
      return send(res, 200, { events: events.slice(0, 30), paid: paidCfg() });
    }
    if (req.method !== 'POST') return send(res, 405, { error: 'method' });
    const b = await body(req), now = Date.now();

    if (b.create) {
      const who = await whoIs(req); if (!who) return send(res, 401, { error: 'Sign in on the site first (wallet icon at the top of any page).' });
      const c = b.create, at = Math.round(+c.at / MIN) * MIN;
      if (!Number.isFinite(at) || at < now + 5 * MIN || at > now + MAX_AHEAD) return send(res, 400, { error: 'Pick a start time between 5 minutes and 30 days from now.' });
      const title = clean(c.title, 40); if (title.length < 3) return send(res, 400, { error: 'Give it a name (3 to 40 characters).' });
      const map = MAPS[c.map] ? c.map : 'bonfire';
      let tz = clean(c.tz, 40); try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { tz = 'UTC'; }
      // at most 3 upcoming events per wallet
      const ids = (await kv(['ZRANGEBYSCORE', 'ev:list', String(now), '+inf']))[0] || [];
      const mine = ids.length ? ((await kv(['MGET', ...ids.map(i => 'ev:' + i)]))[0] || []).filter(Boolean).map(x => JSON.parse(x)).filter(e => e.creator === who && !e.cancelled) : [];
      if (mine.length >= PER_WALLET) return send(res, 429, { error: `You already have ${PER_WALLET} upcoming tournaments. Cancel one or wait for it to finish.` });
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const id = Array.from(crypto.randomBytes(6), x => alphabet[x % alphabet.length]).join('');
      const e = { id, title, creator: who, at, tz, players: int(c.players, 2, 12, 4), map, mode: MAPS[map][0], laps: int(c.laps, 1, 9, 3), mins: int(c.mins, 1, 10, 3), created: now };
      e.minPlayers = int(c.min, 2, e.players, 2);
      if (c.fee && c.fee !== '0') {
        if (!CH().paidOpen || !process.env.KART_RESULT_KEY) return send(res, 400, { error: 'Paid tournaments are switched off right now.' });
        // KART_PAID_CREATORS (comma-separated wallets): only these may create paid events. The relayer pays the gas for every
        // create / settle / mint, so on mainnet an open create button is a way to drain it. Unset = any signed-in wallet.
        const creators = String(process.env.KART_PAID_CREATORS || '').split(',').map(x => x.trim()).filter(x => /^0x[0-9a-fA-F]{1,64}$/.test(x));
        if (creators.length && !creators.some(x => BigInt(x) === BigInt(who))) return send(res, 403, { error: 'Paid tournaments are made by the Degenz team for now. Free ones are open to everyone.' });
        if (CH().NET === 'mainnet' && !creators.length) return send(res, 400, { error: 'Paid tournaments are switched off right now.' }); // mainnet: the allowlist is required
        if (e.mode !== 'race') return send(res, 400, { error: 'Arena maps are free only: paid entry is for races, where every run is replayed and checked.' });
        if (!CH().FEES.includes(String(c.fee))) return send(res, 400, { error: 'Pick one of the entry fees offered.' });
        const fee = CH().units(c.fee);
        if (!fee || fee > CH().MAX_FEE) return send(res, 400, { error: 'That entry fee is above the limit.' });
        if (fee * BigInt(e.players) > CH().MAX_POOL) return send(res, 400, { error: `That pool would be too big: fewer players or a smaller fee (max pool ${(CH().MAX_POOL / 10n ** BigInt(CH().DECIMALS)).toLocaleString('en-US')} ${CH().SYMBOL}).` });
        try {
          const made = await CH().createEvent(fee, e.players, at, { title: e.title, map: e.map, mode: e.mode, length: e.mode === 'race' ? e.laps : e.mins, creator: who });
          e.chain = { network: CH().NET, contract: CH().T, token: CH().TOKEN, symbol: CH().SYMBOL, decimals: CH().DECIMALS, id: made.id, fee: fee.toString(), feeLabel: c.fee, tx: made.tx };
          klog('event-created', { id: e.id, chainId: made.id, tx: made.tx, fee: fee.toString(), players: e.players, min: e.minPlayers || 2, start: e.at, creator: who });
          await kv(['SET', 'ev:chainmeta:' + CH().T + ':' + made.id, JSON.stringify({ id, title, at, map })], ['ZADD', 'ev:chainpending', String(at), id]);
        } catch (err) { return send(res, 502, { error: 'Could not create the paid event onchain: ' + String(err.message || err).slice(0, 160) }); }
      }
      await save(e); await kv(['ZADD', 'ev:list', String(at), id]);
      await warmCard(e); // the CDN has the card before anyone shares the link
      return send(res, 200, { ...(await view(e)), mine: true });
    }

    const id = String(b.cancel || b.room || b.results || b.report || b.ticket || b.attempt || '').toUpperCase();
    if (!validId(id)) return send(res, 400, { error: 'bad event' });
    const e = await load(id); if (!e) return send(res, 404, { error: 'That tournament does not exist or has ended.' });
    const st = statusOf(e);

    if (b.ticket) {
      // the room host asks: did this guest pay? (paid events only)
      let ok = !e.chain; try { ok ||= /^0x[0-9a-fA-F]{1,64}$/.test(String(b.wallet || '')) && typeof b.value === 'string' && b.value.length === 32 && crypto.timingSafeEqual(Buffer.from(b.value), Buffer.from(ticketOf(id, b.wallet))); } catch { ok = false; }
      return send(res, 200, { ok });
    }
    if (b.cancel) {
      const who = await whoIs(req); if (!who || who !== e.creator) return send(res, 403, { error: 'Only the creator can cancel it.' });
      if (st !== 'scheduled') return send(res, 409, { error: 'It can only be cancelled before doors open.' });
      if (e.chain && !e.chain.done && onThisChain(e)) { try { e.chain.cancelTx = await CH().cancel(e.chain.id); e.chain.done = now; e.cancelled = now; await save(e); await pushRefunds(e); } catch (err) { return send(res, 502, { error: 'Could not cancel onchain: ' + String(err.message || err).slice(0, 160) }); } }
      e.cancelled = now; await save(e); await kv(['ZREM', 'ev:list', id]); await warmCard(e);
      return send(res, 200, await view(e));
    }
    // paid events: only a signed-in wallet that paid the entry may host the room, post the order or report
    const paidWho = async () => { if (!e.chain) return null; if (!onThisChain(e)) return false; const who = await whoIs(req).catch(() => null); if (!who) return false; try { return (await joinedCached(e, who)) ? who : false; } catch (err) { klog('paid-check-rpc-error', { id: e.id, wallet: who, err: String(err.message || err).slice(0, 120) }); return RPC_DOWN; } };
    if (b.attempt) {
      // a ranked attempt for this event: { token, seed }. Paid: entrants only. Free: anyone, still capped.
      if (st !== 'open') return send(res, 409, { error: 'Attempts open with the doors.', status: st });
      if (e.mode !== 'race') return send(res, 400, { error: 'Only races are ranked.' });
      const who = e.chain ? await paidWho() : await whoIs(req).catch(() => null);
      if (who === RPC_DOWN) return send(res, 503, RPC_MSG);
      if (e.chain && !who) return send(res, 403, { error: 'Pay the entry with your signed-in wallet first.' });
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || 'anon';
      const w = who ? '0x' + BigInt(who).toString(16) : 'guest', capKey = 'ev:atn:' + id + ':' + (who ? w : 'ip:' + crypto.createHash('sha256').update(ip).digest('hex').slice(0, 16));
      const [n] = await kv(['INCR', capKey], ['EXPIRE', capKey, String(2 * 86400)]);
      if (n > ATTEMPTS) return send(res, 429, { error: `You've used all ${ATTEMPTS} attempts for this event.` });
      if (e.chain) klog('attempt', { id, wallet: w, n });
      try { return send(res, 200, { ...issueAttempt(id, w), left: ATTEMPTS - n }); } catch (err) { return send(res, 503, { error: 'Ranked attempts are switched off here.' }); }
    }
    if (b.room) {
      // first host to report a room wins; everyone else is told to join that one
      if (st !== 'open') return send(res, 409, { error: 'not open', status: st });
      const host = e.chain ? await paidWho() : null; if (host === RPC_DOWN) return send(res, 503, RPC_MSG);
      if (e.chain && !host) return send(res, 403, { error: 'Only paid entrants can host this room.' }); // leaving too: a stranger with the code must not drop it
      const code = String(b.code || '').toUpperCase();
      if (!/^[A-Z0-9]{5}$/.test(code)) return send(res, 400, { error: 'bad code' });
      if (b.leave) { const [cur] = await kv(['GET', 'ev:room:' + id]); if (cur && JSON.parse(cur).code === code) await kv(['DEL', 'ev:room:' + id]); return send(res, 200, { ok: true }); }
      const mine = JSON.stringify({ code, players: int(b.players, 1, 12, 1), at: now });
      const [ok] = await kv(['SET', 'ev:room:' + id, mine, 'NX', 'EX', '20']);
      if (ok) return send(res, 200, { room: JSON.parse(mine) });
      const [cur] = await kv(['GET', 'ev:room:' + id]), live = cur ? JSON.parse(cur) : null;
      if (!live || live.code === code) { await kv(['SET', 'ev:room:' + id, mine, 'EX', '20']); return send(res, 200, { room: JSON.parse(mine) }); }
      return send(res, 200, { room: live });
    }
    if (b.results) {
      // the host's finishing order. Free events: standings come from it (checked against each player's report).
      // Paid events: it only marks the race as finished; standings come from paid entrants' own reports.
      if (e.results) return send(res, 200, await view(e)); // first report wins
      if (st !== 'open' || now < e.at - DOORS) return send(res, 409, { error: 'not open' });
      if (e.chain) { const w = await paidWho(); return w === RPC_DOWN ? send(res, 503, RPC_MSG) : w ? send(res, 200, await view(e, true)) : send(res, 403, { error: 'Only paid entrants can post the result.' }); }
      const [cur] = await kv(['GET', 'ev:room:' + id]);
      if (cur && JSON.parse(cur).code !== String(b.code || '').toUpperCase()) return send(res, 403, { error: 'not the event room' });
      const min = e.mode === 'race' ? await fastestBelievable(e) : 0;
      const order = (Array.isArray(b.order) ? b.order : []).slice(0, 12).map((r, i) => {
        const finished = !!r?.finished, time = Math.round(+r?.time * 100) / 100 || 0, kills = int(r?.kills, 0, 999, 0);
        return { place: i + 1, slot: int(r?.slot, 0, 11, i), name: clean(r?.name, 14).toUpperCase() || 'PLAYER', human: !!r?.human, finished, time, kills };
      });
      if (order.filter(r => r.human).length < 2) return send(res, 400, { error: 'needs at least 2 players' });
      e.minTime = min; e.results = order; e.finishedAt = now; e.resultsCode = String(b.code || '').toUpperCase();
      await save(e); await kv(['ZREM', 'ev:list', id]);
      return send(res, 200, await view(e));
    }
    if (b.report) {
      // each player's own result. Paid: one per paid wallet (not per seat), only with a replay-verified run log
      // carrying this event's attempt token. Free: one per seat, from the event's room. First report wins (HSETNX).
      if (e.chain) { if (now < e.at - DOORS || e.chain.done || e.cancelled) return send(res, 409, { error: 'not open' }); if (now > paidDeadline(e)) return send(res, 409, { error: 'too late' }); }
      else { if (!e.results && st !== 'open') return send(res, 409, { error: 'not open' }); if (e.finishedAt && now > e.finishedAt + 10 * MIN) return send(res, 409, { error: 'too late' }); }
      const slot = int(b.slot, 0, 11, -1); if (slot < 0) return send(res, 400, { error: 'bad seat' });
      let wallet = null;
      if (e.chain) { wallet = await paidWho(); if (wallet === RPC_DOWN) return send(res, 503, RPC_MSG); if (!wallet) return send(res, 403, { error: 'Only paid entrants can report, from the wallet that paid.' }); }
      else if (e.resultsCode && String(b.code || '').toUpperCase() !== e.resultsCode) return send(res, 403, { error: 'not the event room' });
      const field = wallet ? repKey(wallet) : 's' + slot;
      if (e.reports?.[field]) { if (e.chain) klog('report-duplicate', { id, wallet }); return send(res, 200, { ok: true, already: true }); }
      // the run log (kart-sim.js inputs) is replayed here with the attempt's seed: its time replaces the one the
      // browser claims. Paid events count only replayed runs; a missing or rejected log is a DNF.
      let replay = null;
      if (e.mode === 'race' && (b.run || e.chain)) {
        try {
          const att = !b.run ? null : await checkAttempt(b.run.attempt, e, wallet);
          replay = !b.run ? { ok: false, reason: 'no run log' } : !att.ok ? att : +b.run.slot !== slot ? { ok: false, reason: 'log is for another seat' } : require('./_kartverify')(b.run, { map: e.map, laps: e.laps, seed: att.seed });
        } catch (err) { replay = { ok: false, reason: 'replay failed' }; }
        if (replay.ok && replay.finished) { b.finished = true; b.time = replay.timeMs / 1000; b.timeMs = replay.timeMs; } else { b.finished = false; b.time = 0; }
      }
      if (e.chain && !(replay?.ok && replay.finished)) { klog('report-rejected', { id, wallet, reason: String(replay?.reason || 'not finished').slice(0, 60) }); return send(res, 200, { ok: false, verified: false, reason: String(replay?.reason || 'not finished').slice(0, 60) }); }
      if (e.chain && e.mode === 'race' && !e.minTime) { e.minTime = await fastestBelievable(e); await save(e); }
      const rep = { wallet, name: clean(b.name, 14).toUpperCase() || undefined, timeMs: b.timeMs || null, verified: replay ? !!(replay.ok && replay.finished) : null, replayReason: replay && !replay.ok ? String(replay.reason || '').slice(0, 60) : undefined, code: String(b.code || '').toUpperCase().slice(0, 5), finished: !!b.finished, time: Math.round(+b.time * 100) / 100 || 0, kills: e.chain ? 0 : int(b.kills, 0, 999, 0), at: now };
      const [won] = await kv(['HSETNX', 'ev:reps:' + id, field, JSON.stringify(rep)], ['PEXPIRE', 'ev:reps:' + id, ttl(e)]);
      if (e.chain) klog(won ? 'report-verified' : 'report-duplicate', { id, wallet, timeMs: rep.timeMs });
      if (won && b.run && e.chain) await kv(['SET', 'ev:run:' + id + ':' + field, JSON.stringify(b.run), 'PX', String(KEEP + 30 * 86400000)]); // kept past the event: the onchain logs hash commits to it
      return send(res, 200, { ok: true, verified: rep.verified, reason: rep.replayReason });
    }
    send(res, 400, { error: 'unknown request' });
  } catch (err) {
    send(res, 500, { error: 'Tournaments are unavailable right now.', detail: KP ? String(err?.stack || err).slice(0, 400) : undefined }); // detail on Sepolia test deployments only
  }
};
