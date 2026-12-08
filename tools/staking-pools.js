// Builds api/_staking-pools.json: every Starknet delegation pool (from the staking contract's NewDelegationPool
// events) with the token it holds (STRK or a BTC wrapper). The portfolio reads this list and only fetches pools
// created after `lastBlock` at runtime. Run: node tools/staking-pools.js [rpcUrl]
const fs = require('fs'), path = require('path'), { hash } = require('starknet');
const U = process.argv[2] || 'https://api.zan.top/public/starknet-mainnet';
const STAKING = '0x00ca1702e64c81d9a07b86bd2c540188d92a2c73cf5cc0e508d949015e7e84a7', OUT = path.join(__dirname, '../api/_staking-pools.json');
const post = async body => { for (let a = 0; ; a++) { try { const r = await (await fetch(U, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); if (r.error) throw new Error(JSON.stringify(r.error)); return r; } catch (e) { if (a > 5) throw e; await new Promise(w => setTimeout(w, 2000 * (a + 1))); } } };
(async () => {
  const old = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { lastBlock: 900000, pools: [] };
  const have = new Set(old.pools.map(p => p[0])), fresh = []; let token, last = old.lastBlock;
  do {
    const { result: r } = await post({ jsonrpc: '2.0', id: 1, method: 'starknet_getEvents', params: { filter: { from_block: { block_number: old.lastBlock + 1 }, to_block: 'latest', address: STAKING, keys: [[hash.getSelectorFromName('NewDelegationPool')]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } } });
    for (const e of r.events) { last = Math.max(last, e.block_number); if (!have.has(e.keys[2])) { have.add(e.keys[2]); fresh.push(e.keys[2]); } }
    token = r.continuation_token;
  } while (token);
  const sel = hash.getSelectorFromName('contract_parameters_v1'), out = [...old.pools];
  for (let i = 0; i < fresh.length; i += 100) {
    const ch = fresh.slice(i, i + 100), body = ch.map((a, id) => ({ jsonrpc: '2.0', id, method: 'starknet_call', params: { request: { contract_address: a, entry_point_selector: sel, calldata: [] }, block_id: 'latest' } }));
    let rows; for (let a = 0; ; a++) { try { rows = await (await fetch(U, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); if (Array.isArray(rows)) break; throw 0; } catch { if (a > 5) throw new Error('batch'); await new Promise(w => setTimeout(w, 2000)); } }
    const byId = new Map(rows.map(x => [x.id, x]));
    ch.forEach((a, id) => { const x = byId.get(id); out.push([a, x?.result ? '0x' + BigInt(x.result[3]).toString(16).padStart(64, '0') : null]); });
  }
  fs.writeFileSync(OUT, JSON.stringify({ lastBlock: last, pools: out }));
  const by = {}; for (const [, t] of out) by[t] = (by[t] || 0) + 1;
  console.log(`${out.length} pools (${fresh.length} new) up to block ${last}`, by);
})().catch(e => { console.error(e.message); process.exit(1); });
