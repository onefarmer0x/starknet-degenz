// Signs a Degenz Kart tournament result the way contracts/degenz_kart (DegenzTournaments.settle) checks it.
//
//   node tools/kart-result-sign.js --key                make the result key in .env if none, show its public half
//   node tools/kart-result-sign.js --key --new          replace it (then call set_result_signer on the contract)
//   node tools/kart-result-sign.js --network sepolia --contract 0x... --event 7 --ranking 0xA,0xB,0xC --times 41200,44900,50000 [--logs 0x...]
//                                                       print hash, r, s for settle(event, ranking, times, logs, r, s)
//   node tools/kart-result-sign.js --selftest           check against the Cairo test vector, sign + verify
//   node tools/kart-result-sign.js --mainnet-keys --out C:safekart-mainnet.secret
//                                                       NEW mainnet secrets, written only to that file (outside the
//                                                       repo): KART_SIGNER_KEY (Stark key that signs results) and
//                                                       KART_RESULT_KEY (HMAC secret). Prints only the public key.
//
// What is signed (src/result_hash.cairo):
//   poseidon(TAG, chain id, contract, event id, n, ...ranking, ...times (ms), logs hash)   (poseidon_hash_span)
//
// The private key lives in .env as KART_RESULT_KEY and is never printed. It holds no funds; it can only sign
// rankings. The server (api/) can require this file and call signResult() the same way.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ec, hash, shortString } = require('starknet');

const TAG = shortString.encodeShortString('degenz.kart.result.v2');
const CHAINS = { sepolia: shortString.encodeShortString('SN_SEPOLIA'), mainnet: shortString.encodeShortString('SN_MAIN') };
const hex = x => '0x' + BigInt(x).toString(16);

function resultHash(chainId, contract, eventId, ranking, times, logsHash) {
  if (times.length !== ranking.length) throw new Error('one time per ranked player');
  return hex(hash.computePoseidonHashOnElements([TAG, chainId, contract, BigInt(eventId), BigInt(ranking.length), ...ranking, ...times, logsHash].map(x => BigInt(x))));
}

/** commitment to the replayed run logs, in ranking order: poseidon of each log's sha256 (top 248 bits) */
function logsHash(logs) {
  const parts = logs.map(l => BigInt('0x' + crypto.createHash('sha256').update(typeof l === 'string' ? l : JSON.stringify(l)).digest('hex').slice(0, 62)));
  return hex(hash.computePoseidonHashOnElements([BigInt(parts.length), ...parts]));
}

function signResult(privateKey, chainId, contract, eventId, ranking, times, logs) {
  const msg = resultHash(chainId, contract, eventId, ranking, times, logs);
  const sig = ec.starkCurve.sign(msg, privateKey);
  return { hash: msg, r: hex(sig.r), s: hex(sig.s) };
}

function publicKey(privateKey) {
  return hex(ec.starkCurve.getStarkKey(privateKey));
}

module.exports = { TAG, CHAINS, resultHash, logsHash, signResult, publicKey };

if (require.main !== module) return;

const ROOT = path.join(__dirname, '..');
const ENV = path.join(ROOT, '.env');
const arg = name => { const i = process.argv.indexOf('--' + name); return i === -1 ? '' : process.argv[i + 1] || ''; };
const has = name => process.argv.includes('--' + name);
const fail = msg => { console.error(msg); process.exit(1); };
const readKey = () => (/^KART_RESULT_KEY=(0x[0-9a-fA-F]+)\s*$/m.exec(fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8') : '') || [])[1];

if (has('selftest')) {
  // must equal hash_matches_node_tool in contracts/degenz_kart/src/tests.cairo
  const V = [CHAINS.sepolia, '0x123', 7, ['0xa', '0xb', '0xc'], [41200, 44900, 50000], '0x1234'];
  const h = resultHash(...V);
  console.log('vector hash:', h);
  // the tests' public test key (never a real one): Cairo checks this signature with check_ecdsa_signature
  const v = signResult('0x1234567890abcdef1234567890abcdef', ...V);
  console.log('vector r:   ', v.r, '\nvector s:   ', v.s);
  const key = '0x' + Buffer.from(ec.starkCurve.utils.randomPrivateKey(crypto.randomBytes(48))).toString('hex');
  const s = signResult(key, ...V);
  const ok = ec.starkCurve.verify(new ec.starkCurve.Signature(BigInt(s.r), BigInt(s.s)), s.hash, ec.starkCurve.getPublicKey(key));
  console.log('sign + verify with a throwaway key:', ok ? 'ok' : 'FAILED');
  process.exit(ok ? 0 : 1);
}

if (has('mainnet-keys')) {
  const out = arg('out');
  if (!out) fail('Give a file outside the repo: --out C:\safe\kart-mainnet.secret');
  const full = path.resolve(out);
  if (full.toLowerCase().startsWith(ROOT.toLowerCase() + path.sep)) fail('Refusing to write secrets inside the repo. Pick a path outside ' + ROOT);
  if (fs.existsSync(full)) fail('That file exists already: pick a new path (never overwrite keys).');
  const signer = '0x' + Buffer.from(ec.starkCurve.utils.randomPrivateKey(crypto.randomBytes(48))).toString('hex');
  const hmacKey = '0x' + crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(full, `# Degenz Kart mainnet secrets, made ${new Date().toISOString()}. Paste into Vercel (Production), then delete this file.
KART_SIGNER_KEY=${signer}
KART_RESULT_KEY=${hmacKey}
`, { mode: 0o600 });
  console.log('Written to ' + full + ' (2 secrets). Nothing secret was printed.');
  console.log('Public key for the contract (KART_SIGNER_PUBKEY / constructor result_signer):');
  console.log(publicKey(signer));
  process.exit(0);
}

if (has('key')) {
  let text = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8') : '';
  let key = readKey();
  if (has('new') || !key) {
    key = '0x' + Buffer.from(ec.starkCurve.utils.randomPrivateKey(crypto.randomBytes(48))).toString('hex');
    text = text.replace(/^KART_RESULT_KEY=.*\r?\n?/m, '');
    fs.writeFileSync(ENV, text + (text && !text.endsWith('\n') ? '\n' : '') + `KART_RESULT_KEY=${key}\n`);
    console.log('A new result key was written to .env (KART_RESULT_KEY).');
    if (has('new')) console.log('The contract still trusts the old key: send set_result_signer(<public key below>) from the owner wallet.');
  }
  console.log('Public key (constructor result_signer / set_result_signer):');
  console.log('  ' + publicKey(key));
  process.exit(0);
}

const chainId = CHAINS[arg('network')];
if (!chainId) fail('Say which network: --network sepolia   or   --network mainnet');
const contract = arg('contract');
if (!/^0x[0-9a-fA-F]{1,64}$/.test(contract)) fail('Say which tournament contract: --contract 0x...');
const eventId = arg('event');
if (!/^\d+$/.test(eventId)) fail('Say which event: --event <id>');
const ranking = arg('ranking').split(',').filter(Boolean);
if (!ranking.length || !ranking.every(a => /^0x[0-9a-fA-F]{1,64}$/.test(a))) fail('Give the ranking, 1st first: --ranking 0xWALLET1,0xWALLET2,...');
const times = arg('times').split(',').filter(Boolean).map(Number);
if (times.length !== ranking.length || !times.every(t => Number.isInteger(t) && t > 0)) fail('Give one time in ms per ranked player: --times 41200,44900,...');
const logs = arg('logs') || '0x0';
const key = readKey();
if (!key) fail('No result key yet. Run: node tools/kart-result-sign.js --key');
const out = signResult(key, chainId, contract, eventId, ranking, times, logs);
console.log(`hash: ${out.hash}\nr:    ${out.r}\ns:    ${out.s}`);
console.log(`\nsettle(${eventId}, [${ranking.join(', ')}], [${times.join(', ')}], ${logs}, ${out.r}, ${out.s})`);
