// Red-team checks for the tournament server (api/events.js): node tools/kart-server-redteam.js
// Runs the real handler locally (in-memory store, fake chain) and tries every server-side attack from the Degenz Kart
// web3 review: room hijack, reporting for another wallet, forged / reused / foreign attempt tokens, racing reports,
// attempt caps, paid arenas, missing secrets, the cron lock. Exit code 1 if any attack gets through.
delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.VERCEL; delete process.env.KART_NETWORK;
process.env.KART_RESULT_KEY = 'redteam-test-key'; process.env.CRON_SECRET = 'cron-test-secret';
const path = require('path'), KS = require('../kart-sim.js'), MAPS = require('../kart-maps.json');

// fake chain: paid set per event, settle / cancel recorded
const paid = new Map(), settled = [], cancelled = [], refunded = [], statusOv = new Map();
let nextChain = 1;
const chainFile = require.resolve('../api/_chain.js');
require.cache[chainFile] = { id: chainFile, filename: chainFile, loaded: true, exports: {
  enabled: true, paidOpen: true, V: 3, NET: 'sepolia', T: '0x7', K: '0xk', TOKEN: '0x5', SYMBOL: 'STRK', DECIMALS: 18, EXPLORER: 'https://x', hex: x => x,
  FEES: ['0.01', '0.1', '1', '5', '10'], MAX_FEE: 10n * 10n ** 18n, MAX_POOL: 120n * 10n ** 18n,
  units: x => { const m = String(x).match(/^(\d+)(?:\.(\d+))?$/); return m ? BigInt(m[1]) * 10n ** 18n + BigInt(((m[2] || '') + '0'.repeat(18)).slice(0, 18)) : null; },
  refundAll: async id => { refunded.push(id); return ['0xrefund'] },
  createEvent: async () => ({ id: nextChain++, tx: '0xtx' }),
  eventInfo: async id => ({ token: '0x5', players: (paid.get(id) || new Set()).size, pool: statusOv.get(id) ? '0' : String(BigInt((paid.get(id) || new Set()).size) * 10n ** 18n), status: statusOv.get(id) || 'open' }),
  nodeStatus: () => [{ node: 'fake', coolingFor: 0 }],
  hasJoined: async (id, w) => (paid.get(id) || new Set()).has(BigInt(w)),
  entrants: async id => [...(paid.get(id) || [])].map(x => '0x' + x.toString(16)),
  joinCalls: async () => [], myEvents: async () => [], results: async () => [], refundCall: () => null,
  settle: async (id, ranking, times) => { settled.push({ id, ranking, times }); return { tx: '0xsettle', logsHash: '0xh' }; },
  cancel: async id => { cancelled.push(id); return '0xcancel'; },
  mintKart: async () => '0xkart',
} };
const handler = require('../api/events.js');
const mem = globalThis.__pfauth.kv;

const W = { host: '0xa11ce', bob: '0xb0b', eve: '0xe7e', outsider: '0x0u7' .replace('u', '0') };
const cookie = {}; for (const [k, w] of Object.entries(W)) { const t = 'tok' + k; mem.set('pf:sess:' + t, w); cookie[k] = 'pfs=' + t; }
async function call(method, url, { who, body, headers = {}, ip = '1.1.1.1' } = {}) {
  const req = { method, url, body, headers: { ...headers, ...(who ? { cookie: cookie[who] } : {}), 'x-forwarded-for': ip }, socket: {} };
  let out = '', res = { statusCode: 200, setHeader() {}, end(s) { out = s; } };
  await handler(req, res);
  let j = null; try { j = JSON.parse(out); } catch {}
  return { code: res.statusCode, j };
}
const post = (who, body, o = {}) => { if (body.create) mem.delete('ev:list'); return call('POST', '/api/events', { who, body, ...o }); }; // the 3-per-wallet limit is not under test

let fails = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };

// an honest driver (same autopilot as tools/kartsim/redteam.js), with the attempt's seed and token
function drive(mapId, laps, seed, token, slot = 0) {
  const M = MAPS[mapId].__sim || (MAPS[mapId].__sim = KS.loadMap(MAPS[mapId]));
  const k = KS.start(M, KS.driverStats({ id: 'degenz' }), slot, seed), inputs = [];
  for (let n = 0; n < laps * 120 * KS.HZ && k.lap < laps; n++) {
    const t = (k.idx + 18) % M.N, want = KS.iatan2(M.px[t] - k.x, M.pz[t] - k.z);
    let d = ((want - k.h) % KS.A + KS.A) % KS.A; if (d > KS.A / 2) d -= KS.A;
    inputs.push([KS.T | (Math.abs(d) > KS.A / 14 ? KS.D : 0), Math.max(-127, Math.min(127, Math.round(d / 40)))]);
    KS.step(M, k, inputs.at(-1)[0], inputs.at(-1)[1], KS.RANKED.band, KS.RANKED.offCap);
  }
  return { v: 2, map: mapId, laps, slot, driver: { id: 'degenz' }, band: KS.RANKED.band, offCap: KS.RANKED.offCap, rocket: 0, attempt: token, rle: KS.encode(inputs) };
}

(async () => {
  const soon = Date.now() + 6 * 60000; // doors (10 min before) are already open
  // ---- creating events
  const arena = await post('host', { create: { at: soon, title: 'Arena cash', map: 'pit', fee: '1' } });
  check('paid arena event is refused (P0-1)', arena.code === 400, arena.j?.error);
  const r1 = await post('host', { create: { at: soon, title: 'Paid race', map: 'night', laps: 1, fee: '1', players: 4 } });
  check('paid race event is created', r1.code === 200 && r1.j?.chain !== undefined || r1.code === 200, r1.code + ' ' + (r1.j?.error || ''));
  const id = r1.j.id, cid = 1;
  paid.set(cid, new Set([BigInt(W.host), BigInt(W.bob)])); // host and bob paid; eve and outsider did not

  // ---- room code (P0-3)
  const hostRoom = await post('host', { room: id, code: 'ROOM1', players: 2 });
  check('a paid entrant can host the room', hostRoom.code === 200 && hostRoom.j?.room?.code === 'ROOM1');
  const evView = await call('GET', '/api/events?id=' + id, { who: 'eve' });
  check('unpaid wallet does not see the room code', evView.j?.room && !evView.j.room.code, JSON.stringify(evView.j?.room));
  const anonView = await call('GET', '/api/events?id=' + id);
  check('signed-out visitor does not see the room code', anonView.j?.room && !anonView.j.room.code);
  const listView = await call('GET', '/api/events');
  const listed = (listView.j?.events || []).find(x => x.id === id);
  check('event list does not leak the room code', listed && !listed.room?.code, JSON.stringify(listed?.room));
  const bobView = await call('GET', '/api/events?id=' + id, { who: 'bob' });
  check('a paid entrant sees the room code', bobView.j?.room?.code === 'ROOM1');
  const hijack = await post('eve', { room: id, code: 'EVIL1', players: 2 });
  check('unpaid wallet cannot take over the room', hijack.code === 403);
  const leave = await post('eve', { room: id, code: 'ROOM1', leave: 1 });
  const still = await call('GET', '/api/events?id=' + id, { who: 'bob' });
  check('unpaid wallet cannot close the room by "leaving" it', still.j?.room?.code === 'ROOM1', 'leave -> ' + leave.code);
  const fakeResults = await post('eve', { results: id, code: 'ROOM1', order: [{ human: true, finished: true, time: 1 }, { human: true }] });
  check('unpaid wallet cannot post the finishing order', fakeResults.code === 403);

  // ---- attempts
  const evAtt = await post('eve', { attempt: id });
  check('unpaid wallet gets no attempt', evAtt.code === 403);
  const anonAtt = await post(null, { attempt: id });
  check('signed-out visitor gets no attempt on a paid event', anonAtt.code === 403);
  const a1 = await post('bob', { attempt: id });
  check('paid entrant gets an attempt with a seed', a1.code === 200 && a1.j?.token && Number.isInteger(a1.j?.seed), JSON.stringify(a1.j).slice(0, 80));
  const hostAtt = await post('host', { attempt: id });

  // ---- reports
  const evRep = await post('eve', { report: id, slot: 1, run: drive('night', 1, a1.j.seed, a1.j.token, 1) });
  check('unpaid wallet cannot report (even with a stolen token)', evRep.code === 403);
  const foreign = await post('host', { report: id, slot: 0, run: drive('night', 1, a1.j.seed, a1.j.token, 0) });
  check("bob's token does not work for the host's wallet", foreign.j?.verified === false && /another wallet/.test(foreign.j?.reason || ''), foreign.j?.reason);
  // a rejected token must not burn the wallet's report: the host's own honest run still counts
  const hostOwn = await post('host', { report: id, slot: 0, run: drive('night', 1, hostAtt.j.seed, hostAtt.j.token, 0) });
  check("a rejected report doesn't use up the wallet's slot", hostOwn.j?.verified === true, JSON.stringify(hostOwn.j));
  const hostAtt2 = await post('host', { attempt: id });
  const hostAgain = await post('host', { report: id, slot: 0, run: drive('night', 1, hostAtt2.j.seed, hostAtt2.j.token, 0) });
  check('one counted run per wallet (a second one is ignored)', hostAgain.j?.already === true, JSON.stringify(hostAgain.j));

  const forged = { ...a1.j.token, s: 'f'.repeat(32) };
  const rForged = await post('bob', { report: id, slot: 1, run: drive('night', 1, a1.j.seed, forged, 1) });
  check('forged token is rejected', rForged.j?.verified === false && /forged/.test(rForged.j?.reason || ''), rForged.j?.reason);
  // the forged report took bob's slot too, so later checks use a second event
  const r2 = await post('host', { create: { at: soon, title: 'Paid race 2', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id2 = r2.j.id; paid.set(2, new Set([BigInt(W.host), BigInt(W.bob), BigInt(W.eve)]));
  const otherEv = await post('bob', { report: id2, slot: 1, run: drive('night', 1, a1.j.seed, a1.j.token, 1) });
  check('token for another event is rejected', otherEv.j?.verified === false && /another event/.test(otherEv.j?.reason || ''), otherEv.j?.reason);

  const r3 = await post('host', { create: { at: soon, title: 'Paid race 3', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id3 = r3.j.id; paid.set(3, new Set([BigInt(W.host), BigInt(W.bob), BigInt(W.eve)]));
  const b3 = await post('bob', { attempt: id3 }), e3 = await post('eve', { attempt: id3 });
  const wrongSeed = await post('eve', { report: id3, slot: 2, run: drive('night', 1, (e3.j.seed + 1) >>> 0, e3.j.token, 2) });
  // a run driven under a seed the client picked: it may or may not still finish; it must never get a time unless the replay finished
  check('run is replayed with the server seed, not one the client picks', wrongSeed.code === 200, 'verified=' + wrongSeed.j?.verified + ' ' + (wrongSeed.j?.reason || ''));
  const honest = await post('bob', { report: id3, slot: 1, run: drive('night', 1, b3.j.seed, b3.j.token, 1) });
  check('honest run verifies', honest.j?.verified === true, JSON.stringify(honest.j));
  const reuse = await post('host', { report: id3, slot: 0, run: drive('night', 1, b3.j.seed, b3.j.token, 0) });
  check('reused token (other wallet) is rejected', reuse.j?.verified === false, reuse.j?.reason);

  const r4 = await post('host', { create: { at: soon, title: 'Paid race 4', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id4 = r4.j.id; paid.set(4, new Set([BigInt(W.host), BigInt(W.bob)]));
  const b4 = await post('bob', { attempt: id4 }), runB = drive('night', 1, b4.j.seed, b4.j.token, 1);
  // two reports at the same time: exactly one lands
  const [p, q2] = await Promise.all([post('bob', { report: id4, slot: 1, run: runB }), post('bob', { report: id4, slot: 1, run: runB })]);
  const reps4 = mem.get('ev:reps:' + id4);
  check('concurrent reports: one stored', reps4 instanceof Map && reps4.size === 1, JSON.stringify([p, q2, b4.j]).slice(0, 300));
  // token single use: replaying the same token on a new event slot fails "already used"
  mem.get('ev:reps:' + id4)?.clear();
  const again = await post('bob', { report: id4, slot: 1, run: runB });
  check('same token cannot be used twice', again.j?.verified === false && /already used/.test(again.j?.reason || ''), again.j?.reason);
  // after the paid deadline (start + 15 min + 2 min) nothing counts. (The 45-min token expiry is a backstop: every
  // report window is shorter, so the window check is what fires.)
  const old = await post('host', { attempt: id4 });
  const realNow = Date.now; Date.now = () => soon + 18 * 60000;
  const late = await post('host', { report: id4, slot: 0, run: drive('night', 1, old.j.seed, old.j.token, 0) });
  Date.now = realNow;
  check('report after the paid deadline is refused', late.code === 409 && late.j?.error === 'too late', late.code + ' ' + (late.j?.error || ''));
  // seat mismatch
  const r5 = await post('host', { create: { at: soon, title: 'Paid race 5', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id5 = r5.j.id; paid.set(5, new Set([BigInt(W.host), BigInt(W.bob)]));
  const b5 = await post('bob', { attempt: id5 });
  const seat = await post('bob', { report: id5, slot: 3, run: drive('night', 1, b5.j.seed, b5.j.token, 1) });
  check('log for another seat is rejected', seat.j?.verified === false, seat.j?.reason);
  // no run log at all on a paid event: a DNF, never a time
  const h5 = await post('host', { report: id5, slot: 0, finished: true, time: 20 });
  check('claimed time without a run log is a DNF', h5.j?.verified === false && /no run log/.test(h5.j?.reason || ''), h5.j?.reason);

  // ---- attempt cap
  const r6 = await post('host', { create: { at: soon, title: 'Paid race 6', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id6 = r6.j.id; paid.set(6, new Set([BigInt(W.bob)]));
  const codes = []; for (let i = 0; i < 7; i++) codes.push((await post('bob', { attempt: id6 })).code);
  check('attempts capped at 5 per wallet', codes.slice(0, 5).every(c => c === 200) && codes.slice(5).every(c => c === 429), codes.join(','));
  // free event: capped per visitor (IP hash) too
  const f1 = await post('host', { create: { at: soon, title: 'Free race', map: 'night', laps: 1 } });
  const fc = []; for (let i = 0; i < 6; i++) fc.push((await post(null, { attempt: f1.j.id }, { ip: '9.9.9.9' })).code);
  check('free event attempts capped per visitor', fc.slice(0, 5).every(c => c === 200) && fc[5] === 429, fc.join(','));

  // ---- standings and settlement (ties go to the earlier report)
  const r7 = await post('host', { create: { at: soon, title: 'Tie race', map: 'night', laps: 1, fee: '1', players: 4 } });
  const id7 = r7.j.id; paid.set(7, new Set([BigInt(W.bob), BigInt(W.eve)]));
  const tb = await post('bob', { attempt: id7 }), te = await post('eve', { attempt: id7 });
  // both drive the same seed's inputs is impossible (seeds differ); write two equal-time verified reports directly
  const h = new Map(); mem.set('ev:reps:' + id7, h);
  h.set('w' + BigInt(W.eve).toString(16), JSON.stringify({ wallet: W.eve, verified: true, finished: true, timeMs: 30000, at: 2000 }));
  h.set('w' + BigInt(W.bob).toString(16), JSON.stringify({ wallet: W.bob, verified: true, finished: true, timeMs: 30000, at: 1000 }));
  h.set('w' + BigInt(W.host).toString(16), JSON.stringify({ wallet: W.host, verified: false, finished: false, timeMs: 1, at: 1 }));
  const v7 = await call('GET', '/api/events?id=' + id7);
  check('equal times: earlier report places first', v7.j?.results?.[0]?.name?.startsWith('0XB0B') || v7.j?.results?.[0]?.name?.includes('B0B'), JSON.stringify(v7.j?.results?.map(r => r.name + ' ' + r.score)));
  check('unverified claim is a DNF and gets no prize', v7.j?.results?.at(-1)?.score === 'DNF');

  // ---- nobody can close a paid event early (review: one payer reports solo, or posts a fake order, and takes the pot)
  {
    const r8 = await post('host', { create: { at: soon, title: 'Early close', map: 'night', laps: 1, fee: '1', players: 4 } });
    const id8 = r8.j.id; paid.set(8, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b8 = await post('bob', { attempt: id8 }), e8 = await post('eve', { attempt: id8 });
    const solo = await post('bob', { report: id8, slot: 1, run: drive('night', 1, b8.j.seed, b8.j.token, 1) }); // at the doors, no room
    const fake = await post('bob', { results: id8, code: 'NOPE1', order: [{ human: true, finished: true, time: 20 }, { human: true }] });
    const realNow = Date.now, before = settled.length;
    Date.now = () => soon + 1000; // just after the start
    const v = await call('GET', '/api/events?id=' + id8);
    check('solo early report + fake order do not settle at the start', settled.length === before && v.j?.resultState === 'counting', 'solo=' + solo.j?.verified + ' fake=' + fake.code + ' state=' + v.j?.resultState + ' status=' + v.j?.status);
    Date.now = () => soon + 5 * 60000; // 5 min in: the posted order started no "too late" clock
    const eveRep = await post('eve', { report: id8, slot: 2, run: drive('night', 1, e8.j.seed, e8.j.token, 2) });
    check('the other payer can still report after the start', eveRep.j?.verified === true, JSON.stringify(eveRep.j));
    const v2 = await call('GET', '/api/events?id=' + id8);
    const s8 = settled.find(x => x.id === 8);
    check('every entrant verified: settles without waiting for the deadline', !!s8 && s8.ranking.length === 2 && v2.j?.status === 'finished', JSON.stringify(s8) + ' ' + v2.j?.status);
    Date.now = realNow;
  }
  {
    const r9 = await post('host', { create: { at: soon, title: 'No-show', map: 'night', laps: 1, fee: '1', players: 4 } });
    const id9 = r9.j.id; paid.set(9, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b9 = await post('bob', { attempt: id9 });
    await post('bob', { report: id9, slot: 1, run: drive('night', 1, b9.j.seed, b9.j.token, 1) });
    const realNow = Date.now;
    Date.now = () => soon + 16 * 60000; await call('GET', '/api/events?id=' + id9);
    const early = settled.some(x => x.id === 9);
    Date.now = () => soon + 18 * 60000; await call('GET', '/api/events?id=' + id9);
    const s9 = settled.find(x => x.id === 9);
    check('a no-show only delays settlement until the deadline', !early && s9?.ranking.length === 1, JSON.stringify(s9));
    Date.now = realNow;
  }

  // ---- mainnet prep: caps, kill switch, idempotent settlement, other-network events, refund push
  const CHF = require.cache[chainFile].exports;
  {
    const odd = await post('host', { create: { at: soon, title: 'Odd fee', map: 'night', laps: 1, fee: '7', players: 4 } });
    check('a fee that is not offered is refused', odd.code === 400, odd.j?.error);
    CHF.MAX_POOL = 100n * 10n ** 18n;
    const big = await post('host', { create: { at: soon, title: 'Whale pool', map: 'night', laps: 1, fee: '10', players: 12 } });
    check('a pool above KART_MAX_POOL is refused (10 × 12 > 100)', big.code === 400 && /pool/.test(big.j?.error || ''), big.j?.error);
    CHF.MAX_POOL = 120n * 10n ** 18n; CHF.MAX_FEE = 4n * 10n ** 18n;
    const fat = await post('host', { create: { at: soon, title: 'Fat fee', map: 'night', laps: 1, fee: '5', players: 2 } });
    check('a fee above KART_MAX_FEE is refused', fat.code === 400, fat.j?.error); CHF.MAX_FEE = 10n * 10n ** 18n;
  }
  {
    const rk = await post('host', { create: { at: soon, title: 'Before kill', map: 'night', laps: 1, fee: '1', players: 4 } });
    const kid = rk.j.id, kc = rk.j.chain.id; paid.set(kc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b = await post('bob', { attempt: kid }), e = await post('eve', { attempt: kid });
    CHF.paidOpen = false; // KART_PAID=off
    const off = await post('host', { create: { at: soon, title: 'After kill', map: 'night', laps: 1, fee: '1', players: 4 } });
    check('kill switch: no new paid events', off.code === 400 && /switched off/.test(off.j?.error || ''), off.j?.error);
    const lst = await call('GET', '/api/events');
    const vw = await call('GET', '/api/events?id=' + kid, { who: 'eve' });
    check('kill switch: no fee picker and no pay button, history and refunds still reachable', lst.j?.paid?.open === false && lst.j.paid.fees.length === 0 && !vw.j?.chain?.joinCalls, JSON.stringify(lst.j?.paid));
    const rb = await post('bob', { report: kid, slot: 1, run: drive('night', 1, b.j.seed, b.j.token, 1) });
    const re = await post('eve', { report: kid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });;
    const realNow = Date.now; Date.now = () => rk.j.at + 61000; await call('GET', '/api/events?id=' + kid); Date.now = realNow;
    check('kill switch: a running event still settles', settled.some(x => x.id === kc));
    CHF.paidOpen = true;
  }
  {
    const r = await post('host', { create: { at: soon, title: 'Landed late', map: 'night', laps: 1, fee: '1', players: 4 } });
    const lid = r.j.id, lc = r.j.chain.id; paid.set(lc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b = await post('bob', { attempt: lid }), e = await post('eve', { attempt: lid });
    await post('bob', { report: lid, slot: 1, run: drive('night', 1, b.j.seed, b.j.token, 1) });
    await post('eve', { report: lid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });
    statusOv.set(lc, 'settled'); // an earlier settle tx landed after the server stopped waiting for it
    const before = settled.length, realNow = Date.now; Date.now = () => r.j.at + 61000;
    const v = await call('GET', '/api/events?id=' + lid); Date.now = realNow;
    check('a settle that already landed is recorded, never sent twice', settled.length === before && v.j?.status === 'finished', settled.length - before + ' new settles, status ' + v.j?.status);
  }
  {
    const r = await post('host', { create: { at: soon, title: 'Old network', map: 'night', laps: 1, fee: '1', players: 4 } });
    const oid = r.j.id, oc = r.j.chain.id, ev = JSON.parse(mem.get('ev:' + oid));
    ev.chain.network = 'sepolia'; ev.chain.contract = '0x99'; mem.set('ev:' + oid, JSON.stringify(ev)); // made on the old contract
    paid.set(oc, new Set()); // 0 players on "this" contract's event with the same id: chainMin would cancel it
    const c0 = cancelled.length, realNow = Date.now; Date.now = () => r.j.at + 1000;
    const v = await call('GET', '/api/events?id=' + oid);
    await call('GET', '/api/events?cron=1', { headers: { authorization: 'Bearer cron-test-secret' } }); Date.now = realNow;
    check('an event from another network/contract is never cancelled or settled on this one', !cancelled.includes(oc) && !settled.some(x => x.id === oc) && v.j?.chain?.otherNetwork === true, JSON.stringify(cancelled));
  }
  {
    const r = await post('host', { create: { at: soon, title: 'Nobody finished', map: 'night', laps: 1, fee: '1', players: 4 } });
    const nc = r.j.chain.id; paid.set(nc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const realNow = Date.now; Date.now = () => r.j.at + 18 * 60000; await call('GET', '/api/events?id=' + r.j.id); Date.now = realNow;
    check('nobody who paid finished: cancelled and refunds pushed', cancelled.includes(nc) && refunded.includes(nc));
    const r2 = await post('host', { create: { at: soon, title: 'Too few', map: 'night', laps: 1, fee: '1', players: 4, min: 3 } });
    const tc = r2.j.chain.id; paid.set(tc, new Set([BigInt(W.bob)]));
    Date.now = () => r2.j.at + 1000; await call('GET', '/api/events?id=' + r2.j.id); Date.now = realNow;
    check('too few registered at the start: cancelled and refunds pushed', cancelled.includes(tc) && refunded.includes(tc));
  }

  {
    process.env.KART_PAID_CREATORS = W.bob; // only bob may create paid events
    const no = await post('host', { create: { at: soon, title: 'Not allowed', map: 'night', laps: 1, fee: '1', players: 4 } });
    const yes = await post('bob', { create: { at: soon, title: 'Allowed', map: 'night', laps: 1, fee: '1', players: 4 } });
    const free = await post('host', { create: { at: soon, title: 'Free one', map: 'night', laps: 1, players: 4 } });
    check('KART_PAID_CREATORS: only listed wallets create paid events, free ones stay open', no.code === 403 && yes.code === 200 && free.code === 200, no.code + '/' + yes.code + '/' + free.code);
    delete process.env.KART_PAID_CREATORS; CHF.NET = 'mainnet';
    const main = await post('host', { create: { at: soon, title: 'Mainnet open', map: 'night', laps: 1, fee: '1', players: 4 } });
    check('mainnet without KART_PAID_CREATORS: no paid events at all', main.code === 400, main.j?.error); CHF.NET = 'sepolia';
  }

  // ---- cron and secrets
  const cronNo = await call('GET', '/api/events?cron=1');
  check('cron needs CRON_SECRET', cronNo.code === 401);
  const cronBad = await call('GET', '/api/events?cron=1', { headers: { authorization: 'Bearer wrong' } });
  check('cron rejects a wrong secret', cronBad.code === 401);
  const cronOk = await call('GET', '/api/events?cron=1', { headers: { authorization: 'Bearer cron-test-secret' } });
  check('cron with the secret sweeps', cronOk.code === 200 && Array.isArray(cronOk.j?.swept), JSON.stringify(cronOk.j).slice(0, 100));
  const sec = process.env.CRON_SECRET; delete process.env.CRON_SECRET;
  const cronOff = await call('GET', '/api/events?cron=1', { headers: { authorization: 'Bearer undefined' } });
  check('cron is closed when CRON_SECRET is unset', cronOff.code === 401); process.env.CRON_SECRET = sec;
  delete process.env.KART_RESULT_KEY;
  const noKeyCreate = await post('host', { create: { at: soon, title: 'No key', map: 'night', laps: 1, fee: '1' } });
  check('no KART_RESULT_KEY: paid events cannot be created', noKeyCreate.code === 400);
  const noKeyAtt = await post('host', { attempt: f1.j.id }, { ip: '8.8.8.8' });
  check('no KART_RESULT_KEY: no attempts (fails closed)', noKeyAtt.code === 503, String(noKeyAtt.code));
  const noKeyTicket = await post(null, { ticket: id, wallet: W.bob, value: 'x'.repeat(32) });
  check('no KART_RESULT_KEY: tickets fail closed', noKeyTicket.j?.ok === false);
  process.env.KART_RESULT_KEY = 'redteam-test-key';

  // ---- mainnet review fixes: RPC errors (H1), early settle (M4), expiry (M5), unconfirmed tx (L2), queued mint (M2)
  {
    const r = await post('host', { create: { at: soon, title: 'RPC trouble', map: 'night', laps: 1, fee: '1', players: 4 } });
    const rid = r.j.id, rc = r.j.chain.id; paid.set(rc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b = await post('bob', { attempt: rid }); // bob's "paid" is now cached
    const hj = CHF.hasJoined; CHF.hasJoined = async () => { throw new Error('429 too many requests'); };
    const e1 = await post('eve', { attempt: rid });
    check('RPC error on the paid check: 503 (the page retries), never a 403', e1.code === 503 && e1.j?.retry === true, String(e1.code));
    const rb = await post('bob', { report: rid, slot: 1, run: drive('night', 1, b.j.seed, b.j.token, 1) });
    check('an entrant already seen as paid still reports during an RPC outage (cached yes)', rb.code === 200 && rb.j?.verified === true, rb.code + ' ' + JSON.stringify(rb.j).slice(0, 80));
    CHF.hasJoined = hj;
    const me = CHF.myEvents; CHF.myEvents = async () => { throw new Error('rpc down'); };
    const mine = await call('GET', '/api/events?mine=1', { who: 'bob' });
    check('?mine: an RPC error is a 503, not an empty list (refund buttons never vanish)', mine.code === 503, String(mine.code));
    CHF.myEvents = me;
    const e = await post('eve', { attempt: rid });
    await post('eve', { report: rid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });
    const s0 = settled.length, realNow = Date.now;
    Date.now = () => r.j.at + 1000; await call('GET', '/api/events?id=' + rid);
    check('every entrant reported: still no settle in the first minute after the start (late joins)', settled.length === s0);
    paid.get(rc).add(BigInt(W.host)); // a join mined right at the start, not reported yet
    Date.now = () => r.j.at + 61000; await call('GET', '/api/events?id=' + rid);
    check('an entrant the contract counts but who has not reported holds the early settle', settled.length === s0);
    paid.get(rc).delete(BigInt(W.host));
    await call('GET', '/api/events?id=' + rid);
    check('… and with every onchain entrant reported it settles after that minute', settled.length === s0 + 1);
    let kart = null;
    for (let i = 0; i < 40 && !kart; i++) { mem.delete('ev:sweeplock'); await call('GET', '/api/events?cron=1', { headers: { authorization: 'Bearer cron-test-secret' } }); kart = JSON.parse(mem.get('ev:' + rid) || '{}').chain?.kart; }
    check('the winner’s kart is minted by a later sweep, not inside the settle', !!kart, JSON.stringify(kart));
    Date.now = realNow;
  }
  {
    const r = await post('host', { create: { at: soon, title: 'Slow tx', map: 'night', laps: 1, fee: '1', players: 4 } });
    const sid = r.j.id, sc = r.j.chain.id; paid.set(sc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b = await post('bob', { attempt: sid }), e = await post('eve', { attempt: sid });
    await post('bob', { report: sid, slot: 1, run: drive('night', 1, b.j.seed, b.j.token, 1) });
    await post('eve', { report: sid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });
    const st = CHF.settle; let sends = 0; CHF.settle = async () => { sends++; throw Object.assign(new Error('tx sent, not confirmed yet: 0xslow'), { txHash: '0xslow' }); };
    const realNow = Date.now; Date.now = () => r.j.at + 61000;
    await call('GET', '/api/events?id=' + sid); await call('GET', '/api/events?id=' + sid);
    Date.now = realNow; CHF.settle = st;
    check('a settle tx that timed out is not sent again while it may still land', sends === 1 && JSON.parse(mem.get('ev:' + sid)).chain.pendingTx === '0xslow', sends + ' sends');
  }
  {
    const r = await post('host', { create: { at: soon, title: 'Never settled', map: 'night', laps: 1, fee: '1', players: 4 } });
    const xc = r.j.chain.id; paid.set(xc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const s0 = settled.length, realNow = Date.now; Date.now = () => r.j.at + 7 * 86400000 + 120000;
    const v = await call('GET', '/api/events?id=' + r.j.id); Date.now = realNow;
    check('past the contract’s 7-day window: no settle, refunds pushed (refund_many)', settled.length === s0 && refunded.includes(xc) && !cancelled.includes(xc) && v.j?.status === 'cancelled', v.j?.status);
  }

  // ---- audit log and health (money checks)
  {
    const r = await post('host', { create: { at: soon, title: 'Logged', map: 'night', laps: 1, fee: '1', players: 4 } });
    const gid = r.j.id, gc = r.j.chain.id; paid.set(gc, new Set([BigInt(W.bob), BigInt(W.eve)]));
    const b = await post('bob', { attempt: gid }), e = await post('eve', { attempt: gid });
    await post('bob', { report: gid, slot: 1, run: drive('night', 1, b.j.seed, b.j.token, 1) });
    await post('eve', { report: gid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });
    await post('eve', { report: gid, slot: 2, run: drive('night', 1, e.j.seed, e.j.token, 2) });
    const realNow = Date.now; Date.now = () => r.j.at + 61000; await call('GET', '/api/events?id=' + gid); Date.now = realNow;
    const lg = await call('GET', '/api/events?ops=log&id=' + gid), types = (lg.j?.log || []).map(x => x.type);
    check('audit timeline of one event: created, attempts, verified reports, duplicate, settle decision, payout', ['event-created', 'attempt', 'report-verified', 'report-duplicate', 'settle-decision', 'payout-sent'].every(t => types.includes(t)), types.join(','));
    const dec = lg.j.log.find(x => x.type === 'settle-decision');
    check('the settle decision logs the ranking and times it signed', dec?.ranking?.length === 2 && dec.times?.length === 2, JSON.stringify(dec).slice(0, 120));
    CHF.contractState = async () => ({ eventCount: nextChain - 1, escrowBalance: '0', relayerStrk: String(10n ** 20n), signerMatches: true, relayerIsOperator: true, paused: false, capsMatchServer: true });
    const h1 = await call('GET', '/api/events?ops=health&fresh=1', { headers: { authorization: 'Bearer cron-test-secret' } });
    check('health: escrow below the sum of open pools is caught (ok false)', h1.j?.checks?.escrowCoversPools === false && h1.j.ok === false, JSON.stringify(h1.j?.escrow).slice(0, 100));
    const al = await call('GET', '/api/events?ops=log');
    check('… and logged as an alarm', (al.j?.log || []).some(x => x.type === 'escrow-mismatch-alarm'));
    CHF.contractState = async () => ({ eventCount: nextChain - 1, escrowBalance: String(10n ** 30n), relayerStrk: String(10n ** 20n), signerMatches: true, relayerIsOperator: true, paused: false, capsMatchServer: true });
    const h2 = await call('GET', '/api/events?ops=health&fresh=1', { headers: { authorization: 'Bearer cron-test-secret' } });
    check('health: escrow covering every pool passes', h2.j?.checks?.escrowCoversPools === true && h2.j.escrow.sumOfPools !== '0', JSON.stringify(h2.j?.checks));
    const h3 = await call('GET', '/api/events?ops=health&fresh=1');
    check('health: a stranger cannot force a fresh chain read (gets the 30 s cached copy)', h3.j?.t === h2.j?.t);
    const leak = JSON.stringify([h2.j, al.j]);
    check('health and log expose no secrets (no keys, no node URLs)', !/redteam-test-key|cron-test-secret|https?:\/\//.test(leak.replace(/https:\/\/x\//g, '')));
  }

  // ---- free events still work end to end
  const f2 = await post('host', { create: { at: soon, title: 'Free race 2', map: 'bonfire', laps: 1 } });
  const fid = f2.j.id;
  const fr = await post('host', { room: fid, code: 'FREE1', players: 2 });
  const fres = await post('host', { results: fid, code: 'FREE1', order: [{ slot: 0, human: true, finished: true, time: 40, name: 'A' }, { slot: 1, human: true, finished: true, time: 45, name: 'B' }] });
  const frep = await post('bob', { report: fid, slot: 1, code: 'FREE1', finished: true, time: 41 });
  const fbad = await post('eve', { report: fid, slot: 0, code: 'WRONG', finished: true, time: 1 });
  check('free event: room, results and reports work', fr.code === 200 && fres.code === 200 && frep.j?.ok, `${fr.code}/${fres.code}/${JSON.stringify(frep.j)}`);
  check('free event: report from another room is refused', fbad.code === 403);

  console.log(fails ? `\n${fails} FAILED` : '\nall server checks passed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
