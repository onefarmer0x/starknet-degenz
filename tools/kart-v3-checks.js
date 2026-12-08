// Sepolia checks for DegenzTournaments v3: roles, caps and the pause (kill switch), against the deployed contract.
// Run after tools/kart-mainnet-deploy.js deploy --network sepolia, with the v3 address in KART_TOURNAMENTS:
//
//   KART_TOURNAMENTS=0x… node tools/kart-v3-checks.js
//
// Wallets (.env, Sepolia throwaways): KART_RELAYER = the operator, KART_PLAYER2 = the owner (stands in for the safe
// wallet). Calls that must fail are only simulated (fee estimate), so they cost nothing. Real txs: one small event
// create, pause, cancel while paused, unpause. Nothing secret is printed.
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..');
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*(KART_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }
const E = process.env;
if (E.KART_NETWORK !== 'sepolia') { console.error('Sepolia only (KART_NETWORK=sepolia).'); process.exit(1); }
const { RpcProvider, Account, CallData, cairo } = require('./sn/node_modules/starknet');
const ss = t => '0x' + Buffer.from(String(t)).toString('hex'); // Cairo short string (felt)
const byteArr = str => { const b = Buffer.from(String(str)), w = []; let i = 0; for (; i + 31 <= b.length; i += 31) w.push('0x' + b.subarray(i, i + 31).toString('hex')); const r = b.subarray(i); return [String(w.length), ...w, r.length ? '0x' + r.toString('hex') : '0x0', String(r.length)]; };
const provider = new RpcProvider({ nodeUrl: (E.KART_RPC || '').split(',')[0].trim() || 'https://starknet-sepolia-rpc.publicnode.com' });
const acct = w => new Account({ provider, address: E[`KART_${w}_ADDRESS`], signer: E[`KART_${w}_KEY`] });
const OP = acct('RELAYER'), OWNER = acct('PLAYER2'), T = E.KART_TOURNAMENTS;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7'; // not on the allowlist
const VOY = 'https://sepolia.voyager.online/tx/', W = 10n ** 18n;
let fails = 0; const check = (c, l) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${l}`); if (!c) fails++; };
const view = async (fn, cd = []) => (await provider.callContract({ contractAddress: T, entrypoint: fn, calldata: cd })).map(BigInt);
const u256 = (r, i = 0) => r[i] + (r[i + 1] << 128n);
const call = (entrypoint, calldata = []) => ({ contractAddress: T, entrypoint, calldata });
const createCall = (token, fee, players, startS) => call('create_event', [...CallData.compile([token, cairo.uint256(fee), players, startS]), ...byteArr('v3 check'), ss('night'), '0', '1', OP.address]);
async function reverts(who, calls, reason, label) {
  try { await who.estimateInvokeFee(calls); check(false, `${label}: went through (should fail with '${reason}')`); }
  catch (e) { const m = String(e.message || e); check(m.includes(reason) || m.includes(ss(reason).slice(2)), `${label}: refused ('${reason}')`); }
}
async function send(who, calls, label) { const r = await who.execute(calls); await provider.waitForTransaction(r.transaction_hash); console.log(`  sent ${label}  ${VOY}${r.transaction_hash}`); return r.transaction_hash; }

(async () => {
  console.log(`v3 checks · contract ${T}`);
  const owner = (await view('owner'))[0], operator = (await view('operator'))[0];
  check(owner === BigInt(OWNER.address), 'owner is the owner wallet (PLAYER2)');
  check(operator === BigInt(OP.address), 'operator is the relayer');
  check((await view('is_paused'))[0] === 0n, 'not paused');
  const cap = await view('token_cap', [STRK]);
  console.log(`  STRK caps: max fee ${u256(cap) / W}, max pool ${u256(cap, 2) / W}`);
  const maxFee = u256(cap), maxPool = u256(cap, 2), start = Math.floor(Date.now() / 1000) + 3600;

  console.log('Caps');
  await reverts(OP, [createCall(STRK, maxFee + 1n, 2, start)], 'Fee over cap', 'fee above max fee');
  await reverts(OP, [createCall(STRK, maxFee, Number(maxPool / maxFee) + 1, start)], 'Pool over cap', 'fee × players above max pool');
  await reverts(OP, [createCall(ETH, 10n ** 16n, 2, start)], 'Token not allowed', 'a token not on the allowlist');
  await reverts(OP, [createCall(STRK, 1n, 65, start)], 'Too many players', '65 players');

  console.log('Roles: the operator cannot do owner things');
  await reverts(OP, [call('set_result_signer', ['0x123'])], 'Caller is not the owner', 'operator → set_result_signer');
  await reverts(OP, [call('set_operator', [OP.address])], 'Caller is not the owner', 'operator → set_operator');
  await reverts(OP, [call('set_token_cap', CallData.compile([STRK, cairo.uint256(10n ** 30n), cairo.uint256(10n ** 30n)]))], 'Caller is not the owner', 'operator → set_token_cap');
  try { await OWNER.estimateInvokeFee([call('pause')]); check(true, 'owner may pause (simulated)'); } catch (e) { check(false, 'owner may pause: ' + String(e.message).slice(0, 80)); }

  console.log('Pause (kill switch)');
  await send(OP, [createCall(STRK, 10n ** 16n, 2, start)], 'operator creates a small open event');
  const id = Number((await view('event_count'))[0]);
  await send(OP, [call('pause')], 'operator pauses');
  check((await view('is_paused'))[0] === 1n, 'paused');
  await reverts(OP, [createCall(STRK, 10n ** 16n, 2, start)], 'Paused', 'create while paused');
  await reverts(OWNER, [{ contractAddress: STRK, entrypoint: 'approve', calldata: CallData.compile([T, cairo.uint256(10n ** 16n)]) }, call('join', [id])], 'Paused', 'join while paused');
  await reverts(OP, [call('unpause')], 'Caller is not the owner', 'operator → unpause');
  await send(OP, [call('cancel', [id])], `cancel event #${id} while paused (refunds keep working)`);
  check(Number((await view('event', [id]))[8]) === 3, `event #${id} cancelled`);
  await send(OWNER, [call('unpause')], 'owner unpauses');
  check((await view('is_paused'))[0] === 0n, 'live again');

  console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nV3 CHECKS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('Failed:', e.stack || e); process.exit(1); });
