// Ghost of the Day server checks (api/memewars.js ?gotd routes) with the in-memory store: node tools/gotd-test.js
// Real autopilot runs in kart-sim, then the board, the leader's ghost (replayed to prove it's the same run), the day
// rollover and the ways to cheat.
process.env.KART_RESULT_KEY = 'test-key-only';
delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL;
const KS = require('../kart-sim.js'), MAPS = require('../kart-maps.json');
const handler = require('../api/memewars.js'), { mem, dayIdx, dayInfo } = handler._test;

let fails = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };
const sess = {};
function login(wallet) { const tok = 'G' + wallet.slice(2, 12); mem.kv.set('pf:sess:' + tok, wallet); sess[wallet] = 'pfs=' + tok; }
function call(method, wallet, bodyObj, query = '') {
  return new Promise(resolve => {
    const req = { method, url: '/api/memewars' + query, headers: { cookie: wallet ? sess[wallet] : '' }, body: bodyObj };
    const res = { statusCode: 200, setHeader() {}, end(s) { resolve({ code: this.statusCode, j: JSON.parse(s) }); } };
    handler(req, res);
  });
}
// la / div / dr tune the autopilot: different values give different (all legal) lap times
// items: run with the boost-only item boxes on, firing each item as soon as it lands
function drive(map, seed, token, la = 24, div = 20, dr = 24, driver = 'launchy', items = 0) {
  const M = MAPS[map].__sim || (MAPS[map].__sim = KS.loadMap(MAPS[map]));
  const k = KS.start(M, KS.driverStats({ id: driver }), 0, seed, { items }), inputs = [];
  for (let n = 0; n < 3 * 120 * KS.HZ && k.lap < 3; n++) {
    const t = (k.idx + la) % M.N, want = KS.iatan2(M.px[t] - k.x, M.pz[t] - k.z);
    let d = ((want - k.h) % KS.A + KS.A) % KS.A; if (d > KS.A / 2) d -= KS.A;
    const st = Math.max(-127, Math.min(127, Math.round(d / div))), b = KS.T | (Math.abs(d) > KS.A / dr ? KS.D : 0) | (k.item ? KS.I : 0);
    inputs.push([b, st]); KS.step(M, k, b, st, KS.RANKED.band, KS.RANKED.offCap);
  }
  return { v: 2, map, laps: 3, slot: 0, driver: { id: driver }, band: KS.RANKED.band, offCap: KS.RANKED.offCap, rocket: 0, items, attempt: token, rle: KS.encode(inputs) };
}
const att = async w => (await call('POST', w, { gotd: 'attempt' })).j;

(async () => {
  const A = '0xa11ce', B = '0xb0b', C = '0xc4a1';
  [A, B, C].forEach(login);
  let r = await call('GET', null, undefined, '?gotd=1');
  const day = r.j.day, map = day.map;
  check('GET works signed out: today\'s map, empty board', r.code === 200 && MAPS[map] && r.j.top.length === 0 && r.j.me === null, `${map} ${day.date}`);
  { const { weekInfo, weekOf } = handler._test, days = Array.from({ length: 56 }, (_, i) => dayInfo(dayIdx() + i));
    check('the day\'s map: same for everyone, varies, never that week\'s Meme Wars map', dayInfo(dayIdx()).map === map && new Set(days.slice(0, 8).map(x => x.map)).size >= 6 && days.every(x => x.map !== weekInfo(weekOf(x.from + 43200000)).map)); }
  check('no ghost before anyone races', (await call('GET', null, undefined, '?gotd=ghost')).j.ghost === null);
  check('attempt without sign-in is refused', (await call('POST', null, { gotd: 'attempt' })).code === 401);

  // A sets a time (a slower driving style), B beats it
  let a = await att(A); const logA = drive(map, a.seed, a.token, 30, 24, 20);
  r = await call('POST', A, { gotd: 'run', run: logA, name: 'Alice' });
  check('A posts a verified time and leads', r.code === 200 && r.j.finished && r.j.rank === 1 && r.j.leader && !r.j.beatGhost, JSON.stringify({ t: r.j.timeMs }));
  const tA = r.j.timeMs;
  let g = (await call('GET', null, undefined, '?gotd=ghost')).j.ghost;
  check('the ghost is A\'s run, inputs only (no token)', g?.name === 'Alice' && g.ms === tA && !g.log.attempt && Number.isInteger(g.seed));
  const replay = KS.verifyRun(MAPS, g.log, { map, laps: 3, seed: g.seed });
  check('the stored ghost replays to the same time', replay.finished && replay.timeMs === tA, replay.timeMs + ' ms');

  let b = await att(B); const logB = drive(map, b.seed, b.token);
  r = await call('POST', B, { gotd: 'run', run: logB, name: 'Bob' });
  const tB = r.j.timeMs;
  check('B posts a run that differs from A\'s', r.code === 200 && r.j.finished && tB !== tA, `A ${tA} B ${tB}`);
  const fast = tB < tA ? 'Bob' : 'Alice';
  if (tB < tA) check('B beats the ghost and takes the lead', r.j.beatGhost && r.j.leader && r.j.ghostMs === tA);
  else check('B is behind: rank 2, did not beat the ghost', r.j.rank === 2 && !r.j.beatGhost && !r.j.leader);
  g = (await call('GET', null, undefined, '?gotd=ghost')).j.ghost;
  check('the ghost is always the leader\'s run', g.name === fast && g.ms === Math.min(tA, tB));

  // item boxes: C drives B's line with boosts and takes the lead; the ghost replays with its boxes
  let c = await att(C); r = await call('POST', C, { gotd: 'run', run: drive(map, c.seed, c.token, 24, 20, 24, 'launchy', 1), name: 'Cara' });
  check('a run with item boxes is verified and is faster', r.code === 200 && r.j.finished && r.j.timeMs < Math.min(tA, tB) && r.j.leader, r.j.timeMs + ' ms');
  const tC = r.j.timeMs; g = (await call('GET', null, undefined, '?gotd=ghost')).j.ghost;
  check('an item ghost keeps its boxes and replays to its time', g.name === 'Cara' && g.log.items === 1 && KS.verifyRun(MAPS, g.log, { map, laps: 3, seed: g.seed, items: true }).timeMs === tC);
  c = await att(C); { const l = drive(map, c.seed, c.token, 24, 20, 24, 'launchy', 1); l.items = 2; check('an unknown items mode is refused', (await call('POST', C, { gotd: 'run', run: l })).code === 400); }

  // a worse time doesn't replace your best
  a = await att(A); r = await call('POST', A, { gotd: 'run', run: drive(map, a.seed, a.token, 40, 30, 16), name: 'Alice' });
  const top = (await call('GET', A, undefined, '?gotd=1')).j;
  check('a slower run keeps your best', top.top.find(x => x.name === 'Alice').ms === Math.min(tA, r.j.finished ? Math.min(tA, r.j.timeMs) : tA) && (r.j.finished ? r.j.best === (r.j.timeMs < tA) : true));
  check('board: 3 players, fastest first, me shows rank and best', top.top.length === 3 && top.top[0].ms <= top.top[1].ms && top.me.bestMs != null && top.me.rank >= 1);

  // cheats
  check('the same attempt twice is refused', (await call('POST', B, { gotd: 'run', run: logB })).code === 400);
  b = await att(B);
  check('C can\'t use B\'s attempt', (await call('POST', C, { gotd: 'run', run: drive(map, b.seed, b.token) })).code === 400);
  b = await att(B);
  check('a forged signature is refused', (await call('POST', B, { gotd: 'run', run: drive(map, b.seed, { ...b.token, sig: b.token.sig.replace(/^./, ch => ch === 'a' ? 'b' : 'a') }) })).code === 400);
  b = await att(B);
  check('a Meme Wars token is not a Ghost attempt', (await call('POST', B, { gotd: 'run', run: drive(map, b.seed, { ...b.token, k: 'mw', w: b.token.d }) })).code === 400);
  b = await att(B); const other = Object.keys(MAPS).find(m => m !== map);
  check('a different map is refused', (await call('POST', B, { gotd: 'run', run: drive(other, b.seed, b.token) })).code === 400);
  b = await att(B); { const l = drive(map, b.seed, b.token); l.band = 9000; check('band forgery is refused', (await call('POST', B, { gotd: 'run', run: l })).code === 400); }
  b = await att(B); { const l = drive(map, (b.seed + 7) >>> 0, b.token); const x = await call('POST', B, { gotd: 'run', run: l }); check('a run under another seed does not count as a new time', x.code === 400 || !x.j.finished || x.j.timeMs !== l.timeMs); }
  b = await att(B); { const real = Date.now; Date.now = () => real() + 16 * 60000; const x = await call('POST', B, { gotd: 'run', run: drive(map, b.seed, b.token) }); Date.now = real; check('an expired attempt is refused', x.code === 400 || x.j.error); }

  // the day ends: new map, empty board, yesterday's winner kept
  const real = Date.now; Date.now = () => real() + 86400000;
  r = await call('GET', null, undefined, '?gotd=1');
  check('next day: fresh board and a new map', r.j.top.length === 0 && r.j.day.id === day.id + 1 && r.j.day.map !== map);
  check('yesterday\'s winner is kept', r.j.yesterday?.winner?.name === 'Cara' && r.j.yesterday.map === map);
  check('no ghost yet on the new day', (await call('GET', null, undefined, '?gotd=ghost')).j.ghost === null);
  Date.now = real; a = await att(A); Date.now = () => real() + 86400000;
  check('yesterday\'s attempt is refused today', (await call('POST', A, { gotd: 'run', run: drive(map, a.seed, a.token) })).code === 400);
  Date.now = real;

  // Meme Wars still works next to it
  check('Meme Wars GET still answers', (await call('GET', null)).j.week?.map != null);
  delete process.env.KART_RESULT_KEY;
  check('no KART_RESULT_KEY: attempts refused', (await call('POST', A, { gotd: 'attempt' })).code === 400);

  console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
  process.exit(fails ? 1 : 0);
})();
