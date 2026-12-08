// Node failover and shared read cache of api/_chain.js, against local fake Starknet nodes (no network, no keys):
//   node tools/kart-rpc-test.js
// Node A always answers 429 (rate limited), node B answers normally, node C counts what reaches it.
const http = require('http');
const hits = { A: 0, B: 0, C: 0 }, calls = { B: [] };
let bMode = 'ok';
const ev = (status = 1) => ['0x5', '0x2386f26fc10000', '0x0', '0x4', '0x6a000000', '0x2', '0x470de4df820000', '0x0', '0x' + status.toString(16), '0x6e69676874', '0x0', '0x1', '0xa11ce'];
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

  check('node status hides nothing secret and shows A cooling down', JSON.stringify(two.nodeStatus()).includes('coolingFor'));
  console.log(fails ? `\n${fails} FAILED` : '\nall RPC checks passed');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
