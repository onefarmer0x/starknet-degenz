// Degenz Kart tournaments admin (v3 contract). Reads KART_NETWORK / KART_TOURNAMENTS / KART_RPC from the environment
// (or .env). Nothing secret is printed.
//
//   node tools/kart-admin.js status                  roles, signer, pause state, caps, open events
//   node tools/kart-admin.js pause --yes             KILL SWITCH: the relayer (operator) pauses the contract: no new
//                                                    events, joins or settles. Cancel and refunds keep working.
//                                                    Needs KART_RELAYER_ADDRESS / KART_RELAYER_KEY (the operator).
//   node tools/kart-admin.js owner-calls             what the OWNER sends from their own wallet (Voyager's "Write
//                                                    contract" tab, or any wallet that can call a contract):
//                                                    unpause, set_token_cap, set_operator, set_result_signer
// Full stop for paid play = Vercel env KART_PAID=off (no new paid events, no pay buttons) + this pause.
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
if (fs.existsSync(path.join(ROOT, '.env'))) for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*(KART_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }
const { RpcProvider, Account } = require('./sn/node_modules/starknet');
const E = process.env, NET = E.KART_NETWORK, T = E.KART_TOURNAMENTS, cmd = process.argv[2], yes = process.argv.includes('--yes');
const fail = m => { console.error(m); process.exit(1); };
if (!['mainnet', 'sepolia'].includes(NET) || !/^0x[0-9a-fA-F]+$/.test(T || '')) fail('Set KART_NETWORK (mainnet|sepolia) and KART_TOURNAMENTS.');
const RPC = (E.KART_RPC || '').split(',')[0].trim() || (NET === 'mainnet' ? null : 'https://starknet-sepolia-rpc.publicnode.com');
if (!RPC) { console.error('Set KART_RPC to your mainnet node (RPC 0.9+). Public mainnet nodes rate-limit after a few calls.'); process.exit(1); }
const EXPLORER = NET === 'mainnet' ? 'https://voyager.online/' : 'https://sepolia.voyager.online/';
const provider = new RpcProvider({ nodeUrl: RPC });
const v = async (f, c = []) => (await provider.callContract({ contractAddress: T, entrypoint: f, calldata: c })).map(BigInt);
const hex = x => '0x' + BigInt(x).toString(16);
const fmt = x => (Number(x) / 1e18).toLocaleString('en', { maximumFractionDigits: 4 });

(async () => {
  if (cmd === 'status') {
    const [owner] = await v('owner'), [signer] = await v('result_signer'), [count] = await v('event_count');
    let op = null, paused = null; try { [op] = await v('operator'); [paused] = await v('is_paused'); } catch { console.log('(v2 contract: no operator, pause or caps)'); }
    console.log(`${NET} DegenzTournaments ${T}\n  owner ${hex(owner)}\n  operator ${op == null ? '-' : hex(op)}\n  result signer ${hex(signer)}\n  paused ${paused == null ? '-' : paused === 1n}\n  events ${count}`);
    if (E.KART_TOKEN && op != null) { const c = await v('token_cap', [E.KART_TOKEN]); console.log(`  caps for ${E.KART_TOKEN}: fee ≤ ${fmt(c[0] + (c[1] << 128n))}, pool ≤ ${fmt(c[2] + (c[3] << 128n))}`); }
    for (let id = Number(count); id >= 1 && id > Number(count) - 20; id--) {
      const e = await v('event', [id]), st = ['none', 'open', 'settled', 'cancelled'][Number(e[8])];
      if (st === 'open') console.log(`  #${id} open · players ${e[5]} · pool ${fmt(e[6] + (e[7] << 128n))} · start ${new Date(Number(e[4]) * 1000).toISOString()}`);
    }
    return;
  }
  if (cmd === 'pause') {
    if (!/^0x[0-9a-fA-F]+$/.test(E.KART_RELAYER_ADDRESS || '') || !/^0x[0-9a-fA-F]+$/.test(E.KART_RELAYER_KEY || '')) fail('Needs KART_RELAYER_ADDRESS / KART_RELAYER_KEY (the operator account).');
    const [op] = await v('operator');
    if (op !== BigInt(E.KART_RELAYER_ADDRESS)) fail(`The relayer ${E.KART_RELAYER_ADDRESS} is not this contract's operator (${hex(op)}). The owner can pause from their wallet instead.`);
    if (!yes) { console.log('Nothing sent. Add --yes to pause the contract now.'); return; }
    const acct = new Account({ provider, address: E.KART_RELAYER_ADDRESS, signer: E.KART_RELAYER_KEY });
    const tx = await acct.execute([{ contractAddress: T, entrypoint: 'pause', calldata: [] }]);
    await provider.waitForTransaction(tx.transaction_hash);
    const [p] = await v('is_paused');
    console.log(`${p === 1n ? 'PAUSED' : 'NOT paused?'}  ${EXPLORER}tx/${tx.transaction_hash}`);
    return;
  }
  if (cmd === 'owner-calls') {
    console.log(`Send these from the OWNER wallet to ${T} (${EXPLORER}contract/${T}#writeContract):
  unpause()                                       resume after a pause
  set_token_cap(token, max_fee, max_pool)         u256 values in base units (× 10^18); max_pool 0 disallows the token
  set_operator(new_relayer_address)               after rotating KART_RELAYER_* in Vercel
  set_result_signer(new_public_key)               after rotating KART_SIGNER_KEY (node tools/kart-result-sign.js --mainnet-keys)
  pause()                                         the owner can pause too`);
    return;
  }
  fail('Usage: node tools/kart-admin.js status | pause [--yes] | owner-calls');
})().catch(e => fail('Failed: ' + (e.message || e)));
