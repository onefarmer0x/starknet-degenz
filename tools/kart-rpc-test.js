// Node failover and shared read cache of api/_chain.js, against local fake Starknet nodes (no network, no keys):
//   node tools/kart-rpc-test.js
// Node A always answers 429 (rate limited), node B answers normally, node C counts what reaches it.
const http = require('http');
const hits = { A: 0, B: 0, C: 0 }, calls = { B: [] };
let bMode = 'ok', evStatus = 1, evPool = '0x470de4df820000';
const ev = () => ['0x5', '0x2386f26fc10000', '0x0', '0x4', '0x6a000000', '0x2', evPool, '0x0', '0x' + evStatus.toString(16), '0x6e69676874', '0x0', '0x1', '0xa11ce'];
function node(name, handler) {
  const s = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { hits[name]++; const j = JSON.parse(b); const out = handler(j); res.writeHead(out.http || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.http ? { error: 'Too Many Requests' } : { jsonrpc: '2.0', id: j.id, ...out })); }); });
  return new Promise(ok => s.listen(0, '127.0.0.1', () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })));
}
const answer = j => {
  if (j.method === 'starknet_specVersion') return { result: '0.9.0' };
  if (j.method === 'starknet_chainId') return { result: '0x534e5f5345504f4c4941' };
  if (j.method === 'starknet_blockNumber') return { result: 100 };
  if (j.method === 'starknet_call') return { result: ev() };
  if (j.method === 'starknet_getEvents') return { result: { events: [{ keys: ['0x1', '0x3', '0xb0b'], data: [], transaction_hash: '0x9' }] } };
  return { error: { code: -32601, message: 'no ' + j.method } };
};
let fails = 0; const check = (name, ok, extra = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? '  ' + extra : '')); if (!ok) fails++; };

(async () => {
  const A = await node('A', () => ({ http: 429 }));
  const B = await node('B', j => { calls.B.push(j.method); return bMode === 'revert' && j.method === 'starknet_call' ? { error: { code: 40, message: 'Contract error', data: { revert_error: 'Event not open' } } } : answer(j); });
  const C = await node('C', answer);
  Object.assign(process.env, { KART_NETWORK: 'sepolia', KART_TOURNAMENTS: '0x7', KART_RESULT_KEY: '0xabc', KART_RELAYER_ADDRESS: '0x1', KART_RELAYER_KEY: '0x2', KART_RPC: [A.url, B.url, C.url].join(',') });
  const store = new Map(); // stands in for Redis, shared by two "server instances"
  const sharedCache = { get: async k => { const v = store.get(k); return v && v.exp > Date.now() ? v.v : null; }, set: async (k, v, ms) => { store.set(k, { v, exp: Date.now() + ms }); } };
  const load = () => { delete require.cache[require.resolve('../api/_chain.js')]; const c = require('../api/_chain.js'); c.setSharedCache(sharedCache); return c; };
  const one = load();

  const info = await one.eventInfo(3);
  check('A rate-limited: the read failed over to B and still answered', info.players === 2 && info.status === 'open' && hits.A >= 1 && hits.B >= 1, JSON.stringify(info));
  const a0 = hits.A; await one.eventInfo(4);
  check('A sits out after failing (the next read goes straight to B)', hits.A === a0);
  check('C was never needed', hits.C === 0);

  const b0 = calls.B.filter(m => m === 'starknet_call').length;
  await one.eventInfo(3);
  check('same event again within 5 s: served from the cache, no RPC call', calls.B.filter(m => m === 'starknet_call').length === b0);
  const two = load(); // a second server instance: its own memory is empty, Redis is shared
  await two.eventInfo(3);
  check('another server instance reads the shared cache, not the chain', calls.B.filter(m => m === 'starknet_call').length === b0);
  await two.eventInfo(3, { fresh: true });
  check('settle/cancel decisions read fresh (bypass the cache)', calls.B.filter(m => m === 'starknet_call').length === b0 + 1);

  const e1 = await two.entrants(3), g0 = calls.B.filter(m => m === 'starknet_getEvents').length;
  await two.entrants(3); await load().entrants(3);
  check('entrant list cached and shared too', e1[0] === '0xb0b' && calls.B.filter(m => m === 'starknet_getEvents').length === g0);

  bMode = 'revert'; const c0 = hits.C;
  let threw = null; try { await two.eventInfo(9, { fresh: true }); } catch (e) { threw = e; }
  check('a contract revert is a real answer: thrown, never retried on another node', !!threw && hits.C === c0, String(threw?.message).slice(0, 60));
  bMode = 'ok';

  check('node status shows hosts only and A cooling down', JSON.stringify(two.nodeStatus()).includes('coolingFor') && !JSON.stringify(two.nodeStatus()).includes('http'));

  // ---- money audits: the receipt's own events checked against the payout rules
  const { hash } = await import('starknet11'); const S = n => hash.getSelectorFromName(n);
  const TOK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d', W3 = ['0xa1', '0xa2', '0xa3'];
  const pool = 3n * 10n ** 16n + 1n, sh = two.expectedShares(3, pool);
  check('shares: 50/30/20, rounding dust to 1st', sh[1] === pool * 30n / 100n && sh[2] === pool * 20n / 100n && sh[0] + sh[1] + sh[2] === pool && sh[0] > pool / 2n);
  const s2 = two.expectedShares(2, 100n), s1 = two.expectedShares(1, 100n), s5 = two.expectedShares(5, 100n);
  check('shares: 2 finishers 70/30, 1 finisher 100%, 5 finishers still 50/30/20', s2.join() === '70,30' && s1.join() === '100' && s5.join() === '50,30,20');
  const rec = (amounts, who = W3) => ({ events: amounts.flatMap((a, i) => [
    { from_address: '0x7', keys: [S('Paid'), '0x3', who[i]], data: [String(i + 1), '0x' + a.toString(16), '0x0'] },
    { from_address: TOK, keys: [S('Transfer'), '0x7', who[i]], data: ['0x' + a.toString(16), '0x0'] }]) });
  evStatus = 2; evPool = '0x0';
  const good = await two.auditPayout(3, W3, pool, rec(sh));
  check('payout audit: a correct receipt passes', good.ok, JSON.stringify(good.problems));
  const bad = await two.auditPayout(3, W3, pool, rec([sh[0] - 5n, sh[1] + 5n, sh[2]]));
  check('payout audit: 5 wei moved between places is an alarm', !bad.ok, bad.problems[0]);
  const swapped = await two.auditPayout(3, W3, pool, rec(sh, ['0xa2', '0xa1', '0xa3']));
  check('payout audit: right amounts to the wrong wallets is an alarm', !swapped.ok, swapped.problems[0]);
  evPool = '0x5';
  const left = await two.auditPayout(3, W3, pool, rec(sh));
  check('payout audit: a pool not emptied after the settle is an alarm', !left.ok, left.problems.at(-1));
  evPool = '0x0';
  const fee = 10n ** 16n, rrec = { events: ['0xa1', '0xa2'].map(w => ({ from_address: '0x7', keys: [S('Refunded'), '0x3', w], data: ['0x' + fee.toString(16), '0x0'] })) };
  const rg = await two.auditRefunds(3, ['0xa1', '0xa2'], fee, [rrec]);
  check('refund audit: every player got exactly their fee back', rg.ok && rg.refunded === 2, JSON.stringify(rg.problems));
  const rm = await two.auditRefunds(3, W3, fee, [rrec]);
  check('refund audit: a player left without a refund is an alarm', !rm.ok && /0xa3/.test(rm.problems.join()), rm.problems[0]);
  console.log(fails ? `\n${fails} FAILED` : '\nall RPC checks passed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
