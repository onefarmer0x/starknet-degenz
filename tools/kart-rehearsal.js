// Sepolia dress rehearsal for paid Degenz Kart tournaments, through the real api/events.js handler and real
// Sepolia transactions, the way the page does it. Sepolia only: refuses to run for any other network.
//
//   node tools/kart-rehearsal.js            ~8 minutes (an event starts at least 5 minutes ahead)
//
// Wallets (.env, Sepolia throwaways, see tools/kart-sepolia.js): KART_DEPLOYER (also the relayer that creates and
// settles) and KART_PLAYER2. Nothing secret is printed.
//   (Sepolia only: $DEGENZ exists only on mainnet, so this pays 0.01 STRK. The mainnet fees are 50,000 / 150,000 /
//   500,000 $DEGENZ; check those with one tiny real event, docs/kart-mainnet-runbook.md step 6.)
//   A. race:    2-player 0.01 STRK event -> both pay (approve + join from joinCalls) -> each takes an attempt token
//               and drives a run with its seed -> the server replays both -> after the start it signs and settles:
//               1st 70%, 2nd 30% (2 finishers) -> balances checked to the wei (gas measured from receipts).
//   B. refund:  min 3 players, only 2 pay -> at the start the server cancels onchain -> both claim_refund with the
//               call the page gets from ?mine -> fee back exactly.
//   C. cleanup: any of these wallets' events still open long past their start (left by older test runs) are
//               cancelled by the relayer and refunded the same way.
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*(KART_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }
if (process.env.KART_NETWORK !== 'sepolia') { console.error('Sepolia only (KART_NETWORK=sepolia).'); process.exit(1); }
delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.VERCEL; // in-memory store
const { RpcProvider, Account } = require('starknet11');
const KS = require('../kart-sim.js'), MAPS = require('../kart-maps.json');
const events = require('../api/events.js'), CH = require('../api/_chain.js');
const kv = (globalThis.__pfauth ||= { kv: new Map() }).kv;
const provider = new RpcProvider({ nodeUrl: (process.env.KART_RPC || '').split(',')[0].trim() || 'https://starknet-sepolia-rpc.publicnode.com' });
const acct = w => new Account({ provider, address: process.env[`KART_${w}_ADDRESS`], signer: process.env[`KART_${w}_KEY`] });
const P = [acct('DEPLOYER'), acct('PLAYER2')];
const norm = a => '0x' + BigInt(a).toString(16).padStart(64, '0');
P.forEach((a, i) => kv.set('pf:sess:rh' + i, norm(a.address)));
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d', VOY = 'https://sepolia.voyager.online/tx/';
const bal = async a => { const r = await provider.callContract({ contractAddress: STRK, entrypoint: 'balance_of', calldata: [a] }); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const strk = x => (Number(x) / 1e18).toFixed(6);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0; const check = (cond, label) => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) fails++; };
const gasOf = async tx => { const r = await provider.getTransactionReceipt(tx); return BigInt(r.actual_fee?.amount ?? r.actual_fee ?? 0); };
let spent = [0n, 0n]; // gas each wallet paid during the run (relayer txs are paid by wallet 0)
async function exec(i, calls) { const tx = await P[i].execute(calls); await provider.waitForTransaction(tx.transaction_hash); spent[i] += await gasOf(tx.transaction_hash); return tx.transaction_hash; }

function call(method, query, bodyObj, who) {
  return new Promise(resolve => {
    const req = { method, url: '/api/events' + (query || ''), headers: { cookie: who != null ? 'pfs=rh' + who : '', 'x-forwarded-for': '10.0.0.' + (who ?? 9) }, body: bodyObj, socket: {} };
    const res = { statusCode: 200, setHeader() {}, end(b) { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: this.statusCode, j }); } };
    events(req, res);
  });
}
// honest autopilot (tools/kartsim/redteam.js style), driven with the attempt's seed; la tunes the line so the two
// players get different, legal times
function drive(map, laps, seed, token, slot, la) {
  const M = MAPS[map].__sim || (MAPS[map].__sim = KS.loadMap(MAPS[map]));
  const k = KS.start(M, KS.driverStats({ id: 'degenz' }), slot, seed), inputs = [];
  for (let n = 0; n < laps * 120 * KS.HZ && k.lap < laps; n++) {
    const t = (k.idx + la) % M.N, want = KS.iatan2(M.px[t] - k.x, M.pz[t] - k.z);
    let d = ((want - k.h) % KS.A + KS.A) % KS.A; if (d > KS.A / 2) d -= KS.A;
    const b = KS.T | (Math.abs(d) > KS.A / 14 ? KS.D : 0), st = Math.max(-127, Math.min(127, Math.round(d / 40)));
    inputs.push([b, st]); KS.step(M, k, b, st, KS.RANKED.band, KS.RANKED.offCap);
  }
  return { v: 2, map, laps, slot, driver: { id: 'degenz' }, band: KS.RANKED.band, offCap: KS.RANKED.offCap, rocket: 0, attempt: token, rle: KS.encode(inputs) };
}
const pay = async (id, i) => { const v = await call('GET', '?id=' + id, null, i); const calls = v.j.chain.joinCalls.map(x => ({ contractAddress: x.contract_address, entrypoint: x.entry_point, calldata: x.calldata })); return exec(i, calls); };
async function refundBoth(chainId, label) {
  for (const i of [0, 1]) {
    const mine = await call('GET', '?mine=1', null, i), x = mine.j.events?.find(e => e.id === chainId);
    if (!x?.refundCall) { check(x?.refunded, `${label}: wallet ${i + 1} ${x?.refunded ? 'already refunded' : 'has no refund button'}`); continue; }
    const before = await bal(P[i].address), g0 = spent[i];
    const tx = await exec(i, x.refundCall.map(c => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })));
    const back = (await bal(P[i].address)) - before + (spent[i] - g0);
    check(back === BigInt(x.fee), `${label}: wallet ${i + 1} got its ${strk(x.fee)} STRK back  ${VOY}${tx}`);
  }
}

(async () => {
  console.log(`Sepolia rehearsal · contract ${CH.T} · v${CH.V} · fees ${CH.FEES.join('/')} ${CH.SYMBOL}`);
  const l = await call('GET', '?list=1');
  check(l.j?.paid?.network === 'sepolia' && l.j.paid.symbol === 'STRK', `paid events on: ${JSON.stringify(l.j?.paid?.fees)}`);
  const start0 = [await bal(P[0].address), await bal(P[1].address)];

  // ---- C. cleanup first (also rehearses cancel + claim_refund on events nobody settled)
  console.log('C. Old open events of these wallets, long past their start');
  for (const i of [0, 1]) {
    const mine = await call('GET', '?mine=1', null, i);
    for (const x of (mine.j.events || []).filter(e => e.status === 'open' && e.start < Date.now())) {
      try { const tx = await CH.cancel(x.id); console.log(`  cancelled stray event #${x.id}  ${VOY}${tx}`); } catch (e) { console.log(`  #${x.id}: ${String(e.message).slice(0, 80)}`); }
      await refundBoth(x.id, `stray #${x.id}`);
    }
  }

  // ---- A + B created together, so one wait covers both
  const before = [await bal(P[0].address), await bal(P[1].address)], g0 = [...spent];
  const at = Date.now() + 6 * 60000;
  console.log('A. Race event (2 players, 0.01 STRK)  ·  B. Refund event (min 3 players)');
  const a = await call('POST', '', { create: { title: 'Rehearsal Race', at, tz: 'UTC', players: 2, map: 'night', laps: 1, fee: '0.01' } }, 1);
  const b = await call('POST', '', { create: { title: 'Rehearsal Refund', at, tz: 'UTC', players: 4, min: 3, map: 'night', laps: 1, fee: '0.01' } }, 1);
  check(a.status === 200 && a.j.chain?.id && b.status === 200 && b.j.chain?.id, `created onchain #${a.j.chain?.id} ${VOY}${a.j.chain?.tx}  and #${b.j.chain?.id} ${VOY}${b.j.chain?.tx}`);
  if (!a.j.chain || !b.j.chain) process.exit(1);
  const A = a.j.id, B = b.j.id;
  for (const i of [0, 1]) { console.log(`  wallet ${i + 1} paid A  ${VOY}${await pay(A, i)}`); console.log(`  wallet ${i + 1} paid B  ${VOY}${await pay(B, i)}`); }
  let v = await call('GET', '?id=' + A, null, 0);
  check(v.j.chain.paid && v.j.chain.players === 2 && v.j.chain.pool === String(2n * 10n ** 16n), `A: 2 paid, pool ${strk(v.j.chain.pool)} STRK`);
  const unpaid = await call('POST', '', { attempt: A }, null);
  check(unpaid.status === 403, 'A: a signed-out visitor gets no attempt');

  // runs: each wallet takes an attempt and drives with its seed; the server replays it
  const times = [];
  for (const [i, la] of [[0, 22], [1, 16]]) {
    const att = await call('POST', '', { attempt: A }, i);
    const run = drive('night', 1, att.j.seed, att.j.token, i, la);
    const r = await call('POST', '', { report: A, slot: i, name: 'P' + (i + 1), run }, i);
    const want = KS.verifyRun(MAPS, run, { map: 'night', laps: 1, seed: att.j.seed });
    times.push(want.timeMs);
    check(r.j?.verified === true, `A: wallet ${i + 1}'s run replayed and verified (${want.timeMs} ms)`);
  }
  const replayAgain = await call('POST', '', { report: A, slot: 0, run: drive('night', 1, 1, null, 0, 22) }, 0);
  check(replayAgain.j?.already === true, 'A: a second report from the same wallet is ignored');
  v = await call('GET', '?id=' + A, null, 0);
  check(!v.j.chain.settleTx, 'A: nothing settles before the start time');

  process.stdout.write('  waiting for the start time');
  while (Date.now() < at + 20000) { await sleep(15000); process.stdout.write('.'); }
  console.log();

  console.log('A. Settle');
  let tries = 0;
  do { v = await call('GET', '?id=' + A, null, 0); if (!v.j.chain.settleTx) await sleep(15000); } while (!v.j.chain.settleTx && ++tries < 8);
  check(!!v.j.chain.settleTx, `settled  ${VOY}${v.j.chain.settleTx}${v.j.chain.error ? '  (error: ' + v.j.chain.error + ')' : ''}`);
  const winner = times[0] <= times[1] ? 0 : 1, second = 1 - winner;
  check(v.j.chain.ranking?.length === 2 && BigInt(v.j.chain.ranking[0]) === BigInt(P[winner].address), `ranking: wallet ${winner + 1} first (${Math.min(...times)} ms vs ${Math.max(...times)} ms)`);
  check(JSON.stringify(v.j.chain.times) === JSON.stringify([...times].sort((x, y) => x - y)), `signed times ${JSON.stringify(v.j.chain.times)} = the server's replays`);
  check(v.j.chain.status === 'settled' && v.j.chain.pool === '0', 'A: onchain status settled, pool empty');
  const relayerGasA = v.j.chain.settleTx ? await gasOf(v.j.chain.settleTx) : 0n;

  console.log('B. Too few registered: cancelled at the start, then refunds');
  tries = 0; let vb;
  do { vb = await call('GET', '?id=' + B, null, 1); if (!vb.j.chain.cancelTx) await sleep(10000); } while (!vb.j.chain.cancelTx && ++tries < 6);
  check(vb.j.status === 'cancelled' && vb.j.chain.status === 'cancelled', `B: cancelled onchain  ${VOY}${vb.j.chain.cancelTx}`);
  const relayerGasB = vb.j.chain.cancelTx ? await gasOf(vb.j.chain.cancelTx) : 0n;
  if (CH.V >= 3) check(vb.j.chain.refundTxs?.length > 0, `B: v3 pushed the refunds itself (refund_many)  ${(vb.j.chain.refundTxs || []).map(t => VOY + t).join(' ')}${vb.j.chain.refundError ? '  error: ' + vb.j.chain.refundError : ''}`);
  await refundBoth(b.j.chain.id, 'B');

  // money: each wallet paid 2 × 0.01 (A and B), got B back; A paid 70% / 30% of 0.02. Wallet 1 is also the relayer:
  // it paid the create / settle / cancel / kart-mint gas, which the receipts account for.
  const after = [await bal(P[0].address), await bal(P[1].address)];
  const fee = 10n ** 16n, pool = 2n * fee, prize = [pool - pool * 30n / 100n, pool * 30n / 100n];
  const relayerTx = [a.j.chain.tx, b.j.chain.tx, v.j.chain.kart?.tx, ...(vb.j.chain.refundTxs || [])].filter(Boolean); // v3: refund_many paid by the relayer
  let relayerGas = relayerGasA + relayerGasB; for (const t of relayerTx) relayerGas += await gasOf(t);
  for (const i of [0, 1]) {
    const won = i === winner ? prize[0] : prize[1], gas = spent[i] - g0[i] + (i === 0 ? relayerGas : 0n);
    const net = after[i] - before[i] + gas;
    check(net === won - fee, `wallet ${i + 1}: ${i === winner ? '1st, 70%' : '2nd, 30%'} = +${strk(won)} STRK prize − ${strk(fee)} entry (B refunded); gas ${strk(gas)}`);
  }
  console.log(`\nTotal STRK spent on gas: wallet 1 ${strk(start0[0] - after[0] + (winner === 0 ? prize[0] : prize[1]) - fee)} (incl. relayer), wallet 2 ${strk(spent[1])}`);
  console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nREHEARSAL PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('Failed:', e.stack || e); process.exit(1); });
