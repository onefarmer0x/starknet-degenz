// Read-only verification of a deployed DegenzTournaments contract: proves the money paths with the REAL contract and
// the REAL token, by simulation (starknet_simulateTransactions with SKIP_VALIDATE: the node runs the transactions
// against current state and throws the result away). Nothing is sent, nothing is signed, no keys are needed, it costs
// nothing. Run it right after the mainnet deploy and before announcing.
//
//   KART_RPC=<node> KART_TOURNAMENTS=0x… node tools/kart-mainnet-verify.js --network mainnet
//
// Optional expectations (each one checked when set):
//   KART_OPERATOR, KART_OWNER, KART_SIGNER_PUBKEY, KART_MAX_FEE, KART_MAX_POOL (whole tokens), KART_TOKEN,
//   KART_HOLDER  an account that holds at least one entry fee of the token (default: a large public $DEGENZ holder),
//                used only as the "player" inside the simulation.
//   --fee 50000  the entry fee to simulate (whole tokens, default the smallest planned fee)
// Also compares the deployed class hash with contracts/degenz_kart/target/dev (the CI build), when that is present.
//
// What it simulates, in one batch (state carries from one transaction to the next):
//   1. operator create_event(fee, 2 players, start in 1 h)        -> an event id, pool 0
//   2. holder   approve(fee) + join                                 -> exactly fee moves holder -> contract
//   3. operator cancel                                              -> status cancelled
//   4. holder   refund_many([holder]) (v3) / claim_refund (v2)      -> exactly fee moves contract -> holder
// and separately, each expected to FAIL: a fee above the cap, a pool above the cap, the operator rotating the signer,
// the operator unpausing, a second refund. And the operator's pause, expected to succeed.
const fs = require('fs'), path = require('path');
const { RpcProvider, hash, CallData, cairo, num } = require('./sn/node_modules/starknet');
const ss = t => '0x' + Buffer.from(String(t)).toString('hex'); // Cairo short string (felt)
const byteArr = str => { const b = Buffer.from(String(str)), w = []; let i = 0; for (; i + 31 <= b.length; i += 31) w.push('0x' + b.subarray(i, i + 31).toString('hex')); const r = b.subarray(i); return [String(w.length), ...w, r.length ? '0x' + r.toString('hex') : '0x0', String(r.length)]; };
const E = process.env, net = (process.argv.find((a, i) => process.argv[i - 1] === '--network') || '').toLowerCase();
const fail = m => { console.error(m); process.exit(2); };
if (!['mainnet', 'sepolia'].includes(net)) fail('Usage: node tools/kart-mainnet-verify.js --network mainnet|sepolia [--fee 50000]');
if (net === 'sepolia') for (const l of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^\s*(KART_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in E)) E[m[1]] = m[2]; }
const RPC = (E.KART_RPC || '').split(',')[0].trim() || (net === 'mainnet' ? 'https://starknet-rpc.publicnode.com' : 'https://starknet-sepolia-rpc.publicnode.com');
const T = E.KART_TOURNAMENTS; if (!/^0x[0-9a-fA-F]+$/.test(T || '')) fail('Set KART_TOURNAMENTS to the deployed contract.');
const DEGENZ = '0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100', STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const TOKEN = E.KART_TOKEN || (net === 'mainnet' ? DEGENZ : STRK);
const HOLDER = E.KART_HOLDER || (net === 'mainnet' ? '0x44339762438aae4514759180c650df162eb7131702b1aa34079dd97187ddada' : E.KART_PLAYER2_ADDRESS);
const feeArg = process.argv.find((a, i) => process.argv[i - 1] === '--fee');
const W = 10n ** 18n, FEE = feeArg ? BigInt(Math.round(+feeArg * 1e6)) * W / 1000000n : net === 'mainnet' ? 50000n * W : 10n ** 16n;
const provider = new RpcProvider({ nodeUrl: RPC });
let fails = 0, warns = 0;
const check = (ok, label, extra = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
const warn = (label) => { console.log(`  warn ${label}`); warns++; };
const view = async (to, fn, cd = []) => (await provider.callContract({ contractAddress: to, entrypoint: fn, calldata: cd })).map(BigInt);
const u256 = (r, i = 0) => r[i] + (r[i + 1] << 128n);
const sel = n => BigInt(hash.getSelectorFromName(n));
const fmt = x => (Number(x) / 1e18).toLocaleString('en-US', { maximumFractionDigits: 6 });
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 300)); return j.result;
}
// an INVOKE v3 from `sender` (any deployed account), signature skipped: the node runs __execute__ with these calls
const invoke = (sender, nonce, calls) => {
  const cd = [num.toHex(calls.length)];
  for (const c of calls) { const inner = c.calldata.map(x => num.toHex(x)); cd.push(num.toHex(c.to), num.toHex(sel(c.fn)), num.toHex(inner.length), ...inner); }
  const z = { max_amount: '0x0', max_price_per_unit: '0x0' };
  return { type: 'INVOKE', version: '0x3', sender_address: sender, calldata: cd, signature: [], nonce: num.toHex(nonce), resource_bounds: { l1_gas: z, l1_data_gas: z, l2_gas: z }, tip: '0x0', paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1' };
};
const simulate = txs => rpc('starknet_simulateTransactions', ['latest', txs, ['SKIP_VALIDATE', 'SKIP_FEE_CHARGE']]);
const revertOf = r => r?.transaction_trace?.execute_invocation?.revert_reason || null;
const eventsOf = r => { const out = []; const walk = c => { if (!c) return; for (const e of c.events || []) out.push({ ...e, from: c.contract_address }); (c.calls || []).forEach(walk); }; walk(r?.transaction_trace?.execute_invocation); return out; };
const transfers = (r, from, to) => eventsOf(r).filter(e => BigInt(e.from) === BigInt(TOKEN) && BigInt(e.keys[0]) === sel('Transfer') && BigInt(e.keys[1]) === BigInt(from) && BigInt(e.keys[2]) === BigInt(to)).reduce((s, e) => s + BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n), 0n);
const createCall = (fee, players, start) => ({ to: T, fn: 'create_event', calldata: [...CallData.compile([TOKEN, cairo.uint256(fee), players, start]), ...byteArr('verify'), ss('night'), '0', '1', HOLDER] });

(async () => {
  console.log(`Verify ${net} · contract ${T} · token ${TOKEN === DEGENZ ? '$DEGENZ' : TOKEN} · node ${new URL(RPC).host}\n`);
  const chain = await provider.getChainId();
  check(BigInt(chain) === BigInt(net === 'mainnet' ? '0x534e5f4d41494e' : '0x534e5f5345504f4c4941'), `node is ${net}`);

  console.log('Code');
  const deployed = await provider.getClassHashAt(T);
  try {
    const sierra = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'contracts', 'degenz_kart', 'target', 'dev', 'degenz_kart_DegenzTournaments.contract_class.json'), 'utf8'));
    check(BigInt(hash.computeContractClassHash(sierra)) === BigInt(deployed), 'deployed class = the CI-tested build', deployed);
  } catch { warn(`no local CI build to compare with (deployed class ${deployed})`); }
  const abi = (await provider.getClassAt(T)).abi; const abiS = typeof abi === 'string' ? abi : JSON.stringify(abi);
  const v3 = abiS.includes('refund_many');
  check(v3 || net !== 'mainnet', `contract version ${v3 ? 'v3' : 'v2'}${!v3 && net === 'mainnet' ? ' (mainnet must run v3)' : ''}`);

  console.log('Roles and settings');
  const owner = (await view(T, 'owner'))[0], count = Number((await view(T, 'event_count'))[0]);
  const operator = v3 ? (await view(T, 'operator'))[0] : owner;
  console.log(`  owner ${num.toHex(owner)} · operator ${num.toHex(operator)} · ${count} events so far`);
  if (v3) check(owner !== operator, 'owner and operator are different accounts');
  if (E.KART_OWNER) check(owner === BigInt(E.KART_OWNER), 'owner is the expected safe wallet');
  if (E.KART_OPERATOR) check(operator === BigInt(E.KART_OPERATOR), 'operator is the expected relayer');
  if (E.KART_SIGNER_PUBKEY) check((await view(T, 'result_signer'))[0] === BigInt(E.KART_SIGNER_PUBKEY), 'result signer is the expected public key');
  let capFee = 0n, capPool = 0n;
  if (v3) {
    check((await view(T, 'is_paused'))[0] === 0n, 'not paused');
    const cap = await view(T, 'token_cap', [TOKEN]); capFee = u256(cap); capPool = u256(cap, 2);
    console.log(`  caps: max fee ${fmt(capFee)}, max pool ${fmt(capPool)}`);
    if (E.KART_MAX_FEE) check(capFee === BigInt(E.KART_MAX_FEE) * W, 'max fee cap as planned');
    if (E.KART_MAX_POOL) check(capPool === BigInt(E.KART_MAX_POOL) * W, 'max pool cap as planned');
  }
  const holderBal = u256(await view(TOKEN, 'balance_of', [HOLDER]));
  if (holderBal < FEE) fail(`The simulated player ${HOLDER} holds ${fmt(holderBal)}, less than the ${fmt(FEE)} fee. Set KART_HOLDER to an account with enough.`);

  console.log(`Money round trip (simulated, fee ${fmt(FEE)})`);
  const id = count + 1, start = Math.floor(Date.now() / 1000) + 3600;
  const [nOp, nH] = await Promise.all([provider.getNonceForAddress(num.toHex(operator)), provider.getNonceForAddress(HOLDER)]);
  const trip = [
    invoke(num.toHex(operator), BigInt(nOp), [createCall(FEE, 2, start)]),
    invoke(HOLDER, BigInt(nH), [{ to: TOKEN, fn: 'approve', calldata: CallData.compile([T, cairo.uint256(FEE)]) }, { to: T, fn: 'join', calldata: [id] }]),
    invoke(num.toHex(operator), BigInt(nOp) + 1n, [{ to: T, fn: 'cancel', calldata: [id] }]),
    invoke(HOLDER, BigInt(nH) + 1n, [v3 ? { to: T, fn: 'refund_many', calldata: [id, 1, HOLDER] } : { to: T, fn: 'claim_refund', calldata: [id] }]),
  ];
  let sim; try { sim = await simulate(trip); } catch (e) { fail('The node refused the simulation: ' + e.message); }
  const r = sim.map(revertOf);
  check(!r[0], `operator creates event #${id}`, r[0] ? String(r[0]).slice(0, 160) : '');
  check(!r[1] && transfers(sim[1], HOLDER, T) === FEE, `the player pays: exactly ${fmt(FEE)} moves player → contract`, r[1] ? String(r[1]).slice(0, 160) : fmt(transfers(sim[1], HOLDER, T)));
  check(!r[2], 'operator cancels the event', r[2] ? String(r[2]).slice(0, 160) : '');
  check(!r[3] && transfers(sim[3], T, HOLDER) === FEE, `refund: exactly ${fmt(FEE)} moves contract → player`, r[3] ? String(r[3]).slice(0, 160) : fmt(transfers(sim[3], T, HOLDER)));
  if (v3) {
    const again = await simulate([...trip, invoke(HOLDER, BigInt(nH) + 2n, [{ to: T, fn: 'claim_refund', calldata: [id] }])]);
    check(!!revertOf(again[4]), 'a second refund of the same entry is refused', String(revertOf(again[4]) || 'went through!').match(/'[^']+'|Already refunded/)?.[0] || '');
  }

  if (v3) {
    console.log('Limits (each simulated alone, each must be refused)');
    const refused = async (sender, nonce, calls, label, want) => {
      const s = await simulate([invoke(sender, nonce, calls)]); const why = revertOf(s[0]);
      check(!!why && (!want || String(why).includes(ss(want).slice(2)) || String(why).includes(want)), label, why ? (String(why).match(/\('([^']+)'\)/)?.[1] || want || 'refused') : 'went through!');
    };
    const op = num.toHex(operator);
    await refused(op, BigInt(nOp), [createCall(capFee + 1n, 2, start)], 'a fee above the cap', 'Fee over cap');
    if (capFee > 0n) await refused(op, BigInt(nOp), [createCall(capFee, Number(capPool / capFee) + 1, start)], 'a pool above the cap', 'Pool over cap');
    await refused(op, BigInt(nOp), [{ to: T, fn: 'set_result_signer', calldata: ['0x1234'] }], 'the operator rotating the result signer', 'Caller is not the owner');
    await refused(op, BigInt(nOp), [{ to: T, fn: 'set_token_cap', calldata: CallData.compile([TOKEN, cairo.uint256(10n ** 40n), cairo.uint256(10n ** 40n)]) }], 'the operator raising the caps', 'Caller is not the owner');
    await refused(HOLDER, BigInt(nH), [{ to: T, fn: 'pause', calldata: [] }], 'a random account pausing', 'Caller is not the owner');
    const p = await simulate([invoke(op, BigInt(nOp), [{ to: T, fn: 'pause', calldata: [] }]), invoke(op, BigInt(nOp) + 1n, [createCall(FEE, 2, start)]), invoke(op, BigInt(nOp) + 2n, [{ to: T, fn: 'unpause', calldata: [] }])]);
    check(!revertOf(p[0]), 'kill switch: the operator can pause');
    check(!!revertOf(p[1]), 'while paused, creating an event is refused');
    check(!!revertOf(p[2]), 'only the owner can unpause (the operator is refused)');
  }

  console.log(fails ? `\n${fails} CHECK(S) FAILED${warns ? `, ${warns} warning(s)` : ''}. Do not open paid events.` : `\nALL CHECKS PASSED${warns ? ` (${warns} warning(s))` : ''}. Nothing was sent.`);
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('Failed:', e.message); process.exit(2); });
