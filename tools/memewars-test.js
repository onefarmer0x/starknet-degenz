// Meme Wars server checks (api/memewars.js) with the in-memory store: node tools/memewars-test.js
// Drives real runs with an autopilot in kart-sim, scores them, then tries the ways to cheat or break a week.
process.env.KART_RESULT_KEY = 'test-key-only';
delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL;
const KS = require('../kart-sim.js'), MAPS = require('../kart-maps.json');
const handler = require('../api/memewars.js'), { mem, weekOf } = handler._test;

let fails = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };
const sess = {}; // wallet -> cookie
function login(wallet) { const tok = 'T' + wallet.slice(2, 12); mem.kv.set('pf:sess:' + tok, wallet); sess[wallet] = 'pfs=' + tok; }
function call(method, wallet, bodyObj, query = '') {
  return new Promise(resolve => {
    const req = { method, url: '/api/memewars' + query, headers: { cookie: wallet ? sess[wallet] : '' }, body: bodyObj };
    const res = { statusCode: 200, setHeader() {}, end(s) { resolve({ code: this.statusCode, j: JSON.parse(s) }); } };
    handler(req, res);
  });
}
function drive(map, seed, token, la = 24, div = 20, dr = 24, driver = 'launchy') {
  const M = MAPS[map].__sim || (MAPS[map].__sim = KS.loadMap(MAPS[map]));
  const k = KS.start(M, KS.driverStats({ id: driver }), 0, seed), inputs = [];
  for (let n = 0; n < 3 * 120 * KS.HZ && k.lap < 3; n++) {
    const t = (k.idx + la) % M.N, want = KS.iatan2(M.px[t] - k.x, M.pz[t] - k.z);
    let d = ((want - k.h) % KS.A + KS.A) % KS.A; if (d > KS.A / 2) d -= KS.A;
    const st = Math.max(-127, Math.min(127, Math.round(d / div))), b = KS.T | (Math.abs(d) > KS.A / dr ? KS.D : 0);
    inputs.push([b, st]); KS.step(M, k, b, st, KS.RANKED.band, KS.RANKED.offCap);
  }
  return { v: 2, map, laps: 3, slot: 0, driver: { id: driver }, band: KS.RANKED.band, offCap: KS.RANKED.offCap, rocket: 0, attempt: token, rle: KS.encode(inputs) };
}

(async () => {
  const A = '0xaaa1', B = '0xbbb2'; login(A); login(B);
  let r = await call('GET', null);
  const map = r.j.week.map;
  check('GET works signed out, shows the week map', r.code === 200 && MAPS[map] && r.j.me === null, map + ' week ' + r.j.week.id);
  check('run without sign-in is refused', (await call('POST', null, { attempt: 1 })).code === 401);
  check('attempt before pledging is refused', (await call('POST', A, { attempt: 1 })).code === 400);
  check('pledge to a made-up roster id is refused', (await call('POST', A, { pledge: 'notacoin' })).code === 400);
  check('pledge to a prototype key is refused', (await call('POST', A, { pledge: 'constructor' })).code === 400);
  r = await call('POST', A, { pledge: 'degenz' }); check('A pledges DEGENZ', r.code === 200 && r.j.pledge === 'degenz');
  r = await call('POST', B, { pledge: 'slay' }); check('B pledges SLAY', r.code === 200);

  // a real run
  let at = await call('POST', A, { attempt: 1 });
  check('A gets an attempt for the week map', at.code === 200 && at.j.map === map && Number.isInteger(at.j.seed));
  const log = drive(map, at.j.seed, at.j.token);
  r = await call('POST', A, { run: log });
  check('A scores a verified run', r.code === 200 && r.j.counted && r.j.points > 0, JSON.stringify({ t: r.j.timeMs, medal: r.j.medal, pts: r.j.points }));
  const firstPts = r.j.points;
  check('the same attempt cannot be used twice', (await call('POST', A, { run: log })).code === 400);
  check('B cannot submit A\'s attempt', (await call('POST', B, { run: drive(map, at.j.seed, at.j.token) })).code === 400);
  at = await call('POST', A, { attempt: 1 });
  const forged = { ...at.j.token, sig: at.j.token.sig.replace(/^./, c => c === 'a' ? 'b' : 'a') };
  check('a forged signature is refused', (await call('POST', A, { run: drive(map, at.j.seed, forged) })).code === 400);
  check('a run under someone else\'s seed does not finish or is refused', await (async () => { const x = await call('POST', A, { run: drive(map, (at.j.seed + 99) >>> 0, at.j.token) }); return x.code === 400 || !x.j.counted || x.j.finished === false; })());
  check('a different map is refused', await (async () => { const a2 = await call('POST', A, { attempt: 1 }); const other = Object.keys(MAPS).find(m => m !== map); const x = await call('POST', A, { run: drive(other, a2.j.seed, a2.j.token) }); return x.code === 400; })());
  check('band forgery is refused', await (async () => { const a2 = await call('POST', A, { attempt: 1 }); const l = drive(map, a2.j.seed, a2.j.token); l.band = 9000; return (await call('POST', A, { run: l })).code === 400; })());
  check('an expired attempt is refused', await (async () => { const a2 = await call('POST', A, { attempt: 1 }); const real = Date.now; Date.now = () => real() + 16 * 60000; const x = await call('POST', A, { run: drive(map, a2.j.seed, a2.j.token) }); Date.now = real; return x.code === 400; })());
  check('switching coin after scoring is refused', (await call('POST', A, { pledge: 'alf' })).code === 400);

  // daily cap: 5 counted runs (1 already counted)
  let counted = 1, extra = null;
  for (let i = 0; i < 5; i++) { const a2 = await call('POST', A, { attempt: 1 }); const x = await call('POST', A, { run: drive(map, a2.j.seed, a2.j.token) }); if (x.j.counted) counted++; else extra = x.j; }
  check('only 5 runs a day count', counted === 5 && extra && extra.counted === false, `counted ${counted}`);

  // B scores once; standings
  at = await call('POST', B, { attempt: 1 }); await call('POST', B, { run: drive(map, at.j.seed, at.j.token) });
  r = await call('GET', A);
  const deg = r.j.coins.find(c => c.key === 'degenz'), sl = r.j.coins.find(c => c.key === 'slay');
  check('standings: DEGENZ leads with A\'s points', r.j.coins[0].key === 'degenz' && deg.points === r.j.me.points && deg.players === 1, `degenz ${deg?.points} slay ${sl?.points}`);
  check('me: pledge, points and runs today', r.j.me.pledge === 'degenz' && r.j.me.runsToday === 6 && r.j.me.points >= firstPts * 5);

  // the week ends: next request closes it into the history, with the winner and standings
  const real = Date.now; Date.now = () => real() + 7 * 86400000;
  r = await call('GET', null);
  check('new week has a fresh board', r.j.week.id === weekOf(real()) + 1 && r.j.coins.length === 0);
  check('last week is in the history with the winner', r.j.history[0]?.winner?.key === 'degenz' && r.j.history[0].standings.length === 2 && r.j.history[0].players === 2);
  r = await call('GET', null); check('the week is written only once', r.j.history.length === 1);
  r = await call('GET', null, undefined, '?history=1'); check('history endpoint', r.j.history.length === 1);
  check('an attempt from last week is refused', await (async () => { Date.now = real; const a2 = await call('POST', B, { attempt: 1 }); Date.now = () => real() + 7 * 86400000; const x = await call('POST', B, { run: drive(map, a2.j.seed, a2.j.token) }); return x.code === 400; })());
  Date.now = real;

  // fails closed without the key
  delete process.env.KART_RESULT_KEY;
  check('no KART_RESULT_KEY: attempts refused', (await call('POST', A, { attempt: 1 })).code === 400);

  console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
  process.exit(fails ? 1 : 0);
})();
