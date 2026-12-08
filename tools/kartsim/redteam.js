// Red-team checks for ranked run verification (kart-sim.js verifyRun): node tools/kartsim/redteam.js
// An autopilot drives the sim live (closed loop, like a player reacting to the screen) with the attempt's seed, then
// every forgery from the web3 review is tried against the server's replay. Exit code 1 if any forgery gets through.
const KS = require('../../kart-sim.js'), MAPS = require('../../kart-maps.json');
const verify = (log, exp) => KS.verifyRun(MAPS, log, exp);

// a "player": steers toward a point ~18 track samples ahead, drifts on sharp bends
function drive(mapId, laps, seed, slot = 0, driver = 'degenz') {
  const M = MAPS[mapId].__sim || (MAPS[mapId].__sim = KS.loadMap(MAPS[mapId]));
  const k = KS.start(M, KS.driverStats({ id: driver }), slot, seed), inputs = [];
  for (let n = 0; n < laps * 120 * KS.HZ && k.lap < laps; n++) {
    const t = (k.idx + 18) % M.N, want = KS.iatan2(M.px[t] - k.x, M.pz[t] - k.z);
    let d = ((want - k.h) % KS.A + KS.A) % KS.A; if (d > KS.A / 2) d -= KS.A;
    const steer = Math.max(-127, Math.min(127, Math.round(d / 40))), bits = KS.T | (Math.abs(d) > KS.A / 14 ? KS.D : 0);
    inputs.push([bits, steer]); KS.step(M, k, bits, steer, KS.RANKED.band, KS.RANKED.offCap);
  }
  return { v: 2, map: mapId, laps, slot, driver: { id: driver }, band: KS.RANKED.band, offCap: KS.RANKED.offCap, rocket: 0, attempt: 'tok', rle: KS.encode(inputs) };
}

let fails = 0;
const check = (name, ok, extra = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };
const rejected = r => !r.ok || !r.finished;

for (const map of Object.keys(MAPS)) {
  const seed = 0x1234567 + map.length * 977, exp = { map, laps: 1, seed };
  const log = drive(map, 1, seed);
  const good = verify(log, exp);
  check(`${map}: live run verifies`, good.ok && good.finished, good.finished ? good.timeMs + ' ms' : JSON.stringify(good));
  if (!good.finished) continue;
  // the same inputs under other attempts' seeds. The seed is a second layer only (the attempt token is what stops reuse):
  // this only reports how often a reused log fails; it is not a pass/fail check.
  let dnf = 0, n = 40;
  for (let i = 1; i <= n; i++) { const r = verify(log, { ...exp, seed: (seed + i * 2654435761) >>> 0 }); if (!r.finished) dnf++; }
  console.log(`INFO ${map}: an old log replayed under new seeds fails to finish ${dnf}/${n} times (seed layer only; the attempt token must block reuse)`);
}

const map = 'night', seed = 424242, exp = { map, laps: 1, seed }, log = drive(map, 1, seed);
check('night baseline finishes', verify(log, exp).finished);
const forge = (name, mut, e = exp) => { const l = JSON.parse(JSON.stringify(log)); mut(l); const r = verify(l, e); check('rejects ' + name, rejected(r), r.reason || (r.finished ? 'FINISHED ' + r.timeMs : 'dnf')); };
forge('speed band 10000 -> 9000 (any non-pinned band)', l => { l.band = 9000; });
forge('phone off-road cap 6500', l => { l.offCap = 6500; });
forge('rocket start claim', l => { l.rocket = 1; });
forge('custom-coin driver with ground 9/9/9 address', l => { l.driver = { id: 'c_' + 'f'.repeat(10), addr: '0x' + 'f'.repeat(64) }; });
forge('prototype driver id', l => { l.driver = { id: 'constructor' }; });
forge('old v:1 log', l => { l.v = 1; });
forge('no attempt seed from the server', () => {}, { map, laps: 1 });
forge('wrong map', l => { l.map = 'bonfire'; });
forge('steer out of range', l => { l.rle[0][2] = 500; });
forge('extra input bits', l => { l.rle[0][1] = 16; });
forge('swapped driver (slay 9 speed)', l => { l.driver = { id: 'slay' }; });

console.log(fails ? `\n${fails} check(s) FAILED` : '\nall checks passed');
process.exit(fails ? 1 : 0);
