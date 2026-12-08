// Server replay of ranked / tournament Degenz Kart runs (docs/onchain-time-trials-plan.md, phase 1).
// The browser drives the player's kart with kart-sim.js and sends its input log; this replays the log with the very
// same file and returns the verified result. Never trust a time the client reports: use timeMs from here.
//   const verifyKartRun = require('./_kartverify');
//   const r = verifyKartRun(log, { map: event.map, laps: event.laps, seed });  // { ok, finished, timeMs, steps } or { ok: false, reason }
// seed: the uint32 seed of the attempt token the server issued for this run (check the token before calling). Logs are
// v:2 and ranked physics is pinned (KartSim.RANKED, roster drivers only); anything else is rejected.
// Files outside api/ need vercel.json "includeFiles" for the function that requires this (kart-sim.js, kart-maps.json).
const KS = require('../kart-sim.js');
let MAPS = null;
module.exports = function verifyKartRun(log, expect) {
  MAPS ||= require('../kart-maps.json');
  try { return KS.verifyRun(MAPS, log, expect); } catch (e) { return { ok: false, reason: 'replay error' }; }
};
