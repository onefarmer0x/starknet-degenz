// Declares and deploys DegenzTournaments v3 (contracts/degenz_kart) from YOUR OWN deployer account. Mainnet, or
// Sepolia to rehearse the deploy first. See docs/kart-mainnet-runbook.md for the whole procedure.
//
//   node tools/kart-mainnet-deploy.js check  --network mainnet     read-only: artifacts, class hash, is it declared,
//                                                                  constructor args, deployer balance. Sends nothing.
//   node tools/kart-mainnet-deploy.js deploy --network mainnet --yes
//
// Everything comes from environment variables you set in your own terminal (never in .env, never committed):
//   DEPLOYER_ADDRESS, DEPLOYER_KEY   the account that pays the declare + deploy fees (a fresh account funded with
//                                    a little STRK is best; it gets no role in the contract)
//   KART_OWNER                       your safe wallet: owner (signer rotation, caps, unpause). Not the relayer.
//   KART_OPERATOR                    the site's relayer account address (KART_RELAYER_ADDRESS in Vercel)
//   KART_SIGNER_PUBKEY               public half of the NEW result key (node tools/kart-result-sign.js --mainnet-keys)
//   KART_MAX_FEE, KART_MAX_POOL      caps in whole tokens (18 decimals). Mainnet plan: 500000 and 6000000
//                                    $DEGENZ (fees 50,000 / 150,000 / 500,000; 12 players at 500K = 6M)
//   KART_TOKEN                       optional; mainnet default $DEGENZ, Sepolia default STRK
//   KART_RPC                         node URL (RPC 0.9+); required for mainnet
// The deployer key is only read from the environment and only used to sign the two transactions. Nothing secret is
// printed. The result is written to tools/kart-<network>-v3.json (public addresses only).
const fs = require('fs'), path = require('path');
const { RpcProvider, Account, CallData, hash, cairo } = require('./sn/node_modules/starknet');

const net = (process.argv.find((a, i) => process.argv[i - 1] === '--network') || '').toLowerCase();
const cmd = process.argv[2], yes = process.argv.includes('--yes');
const fail = m => { console.error(m); process.exit(1); };
if (!['check', 'deploy'].includes(cmd) || !['mainnet', 'sepolia'].includes(net)) fail('Usage: node tools/kart-mainnet-deploy.js check|deploy --network mainnet|sepolia [--yes]');
const E = process.env;
const RPC = (E.KART_RPC || '').split(',')[0].trim() || (net === 'mainnet' ? null : 'https://starknet-sepolia-rpc.publicnode.com');
if (!RPC) fail('Set KART_RPC to your mainnet node (RPC 0.9+, e.g. an Alchemy v0_9 URL). Public mainnet nodes rate-limit after a few calls.');
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const DEGENZ = '0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100';
const TOKEN = E.KART_TOKEN || (net === 'mainnet' ? DEGENZ : STRK);
const EXPLORER = net === 'mainnet' ? 'https://voyager.online/' : 'https://sepolia.voyager.online/';
const isAddr = x => /^0x[0-9a-fA-F]{1,64}$/.test(x || '') && BigInt(x) > 0n;
const whole = (x, name) => { if (!/^\d+$/.test(String(x || ''))) fail(`${name}: a whole number of tokens, e.g. 500000`); return BigInt(x) * 10n ** 18n; };
const provider = new RpcProvider({ nodeUrl: RPC });
const DIR = path.join(__dirname, '..', 'contracts', 'degenz_kart', 'target', 'dev');
const read = f => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch { fail(`Missing ${f}. Build first (scarb build, or download the degenz_kart-classes artifact from the "cairo" GitHub Action) into contracts/degenz_kart/target/dev/.`); } };
const bal = async (token, a) => { const r = await provider.callContract({ contractAddress: token, entrypoint: 'balance_of', calldata: [a] }); return BigInt(r[0]) + (BigInt(r[1]) << 128n); };
const fmt = x => (Number(x) / 1e18).toLocaleString('en', { maximumFractionDigits: 4 });

(async () => {
  const chain = await provider.getChainId(), want = net === 'mainnet' ? '0x534e5f4d41494e' : '0x534e5f5345504f4c4941';
  if (BigInt(chain) !== BigInt(want)) fail(`The node at ${RPC} is not ${net} (chain id ${chain}).`);
  const sierra = read('degenz_kart_DegenzTournaments.contract_class.json'), casm = read('degenz_kart_DegenzTournaments.compiled_contract_class.json');
  const ctor = sierra.abi.find(x => x.type === 'constructor');
  if (!ctor || ctor.inputs.length !== 6 || !sierra.abi.some(x => x.type === 'interface' && x.items?.some(f => f.name === 'refund_many'))) fail('These artifacts are not DegenzTournaments v3 (no refund_many / 6-argument constructor). Rebuild from the current source.');
  const classHash = hash.computeContractClassHash(sierra);
  let declared = false; try { await provider.getClassByHash(classHash); declared = true; } catch {}
  for (const [k, v] of [['KART_OWNER', E.KART_OWNER], ['KART_OPERATOR', E.KART_OPERATOR]]) if (!isAddr(v)) fail(`${k} is not set to an address.`);
  if (BigInt(E.KART_OWNER) === BigInt(E.KART_OPERATOR)) fail('KART_OWNER and KART_OPERATOR must be different accounts: the owner is your safe wallet, the operator is the site relayer.');
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(E.KART_SIGNER_PUBKEY || '')) fail('KART_SIGNER_PUBKEY is not set (public key from: node tools/kart-result-sign.js --mainnet-keys).');
  const maxFee = whole(E.KART_MAX_FEE, 'KART_MAX_FEE'), maxPool = whole(E.KART_MAX_POOL, 'KART_MAX_POOL');
  if (maxFee > maxPool) fail('KART_MAX_FEE is bigger than KART_MAX_POOL.');
  const PLAN_FEES = [50000n, 150000n, 500000n]; // the entry fees decided for mainnet (KART_FEES in Vercel)
  if (net === 'mainnet' && BigInt(TOKEN) === BigInt(DEGENZ)) for (const f of PLAN_FEES) if (f * 10n ** 18n > maxFee) console.warn(`WARNING: KART_MAX_FEE is below the planned ${f.toLocaleString('en-US')} $DEGENZ fee; the contract would refuse that tier.`);
  const args = { owner: E.KART_OWNER, operator: E.KART_OPERATOR, result_signer: E.KART_SIGNER_PUBKEY, token: TOKEN, max_fee: cairo.uint256(maxFee), max_pool: cairo.uint256(maxPool) };
  const calldata = new CallData(sierra.abi).compile('constructor', args);
  console.log(`Network          ${net} (${RPC})`);
  console.log(`Class hash       ${classHash}  ${declared ? 'already declared: only the deploy is needed' : 'NOT declared yet: declare + deploy'}`);
  console.log(`owner            ${E.KART_OWNER}`);
  console.log(`operator         ${E.KART_OPERATOR}`);
  console.log(`result signer    ${E.KART_SIGNER_PUBKEY}`);
  console.log(`token            ${TOKEN}${BigInt(TOKEN) === BigInt(DEGENZ) ? ' ($DEGENZ)' : BigInt(TOKEN) === BigInt(STRK) ? ' (STRK)' : ''}`);
  console.log(`caps             entry fee ≤ ${fmt(maxFee)}, pool ≤ ${fmt(maxPool)} tokens`);
  if (!isAddr(E.DEPLOYER_ADDRESS) || !/^0x[0-9a-fA-F]{1,64}$/.test(E.DEPLOYER_KEY || '')) { console.log('\nDEPLOYER_ADDRESS / DEPLOYER_KEY not set: stopping before anything that needs the deployer.'); return; }
  const acct = new Account({ provider, address: E.DEPLOYER_ADDRESS, signer: E.DEPLOYER_KEY });
  console.log(`deployer         ${acct.address}  ${fmt(await bal(STRK, acct.address))} STRK`);
  if (cmd === 'check') { console.log('\nNothing sent (check). Run with "deploy --yes" to send.'); return; }
  if (!yes) { console.log('\nNothing sent. Add --yes to declare and deploy.'); return; }
  if (!declared) {
    process.stdout.write('Declaring… ');
    const d = await acct.declare({ contract: sierra, casm });
    await provider.waitForTransaction(d.transaction_hash);
    console.log(`${EXPLORER}tx/${d.transaction_hash}`);
  }
  process.stdout.write('Deploying… ');
  const dep = await acct.deployContract({ classHash, constructorCalldata: calldata });
  await provider.waitForTransaction(dep.transaction_hash);
  const address = dep.contract_address;
  console.log(`${EXPLORER}contract/${address}`);
  // read it back: the roles and caps must be exactly what was asked
  const v = async (f, c = []) => (await provider.callContract({ contractAddress: address, entrypoint: f, calldata: c })).map(BigInt);
  const [op] = await v('operator'), [sg] = await v('result_signer'), [own] = await v('owner'), cap = await v('token_cap', [TOKEN]), [paused] = await v('is_paused');
  const ok = op === BigInt(E.KART_OPERATOR) && sg === BigInt(E.KART_SIGNER_PUBKEY) && own === BigInt(E.KART_OWNER) && cap[0] + (cap[1] << 128n) === maxFee && cap[2] + (cap[3] << 128n) === maxPool && paused === 0n;
  console.log(ok ? 'Read back: owner, operator, signer, caps and pause state all match.' : 'WARNING: the deployed contract does not read back as expected. Do not use it.');
  const out = path.join(__dirname, `kart-${net}-v3.json`);
  fs.writeFileSync(out, JSON.stringify({ network: net, DegenzTournaments: address, classHash, owner: E.KART_OWNER, operator: E.KART_OPERATOR, resultSigner: E.KART_SIGNER_PUBKEY, token: TOKEN, maxFee: String(maxFee), maxPool: String(maxPool), deployTx: dep.transaction_hash, deployedAt: new Date().toISOString() }, null, 2) + '\n');
  const blk = (await provider.getTransactionReceipt(dep.transaction_hash)).block_number;
  console.log(`Saved ${path.relative(process.cwd(), out)}.\nVercel: KART_TOURNAMENTS=${address}  KART_CONTRACT_V=3  KART_FROM_BLOCK=${blk ?? '(the deploy block)'}${net === 'mainnet' ? `
        KART_TOKEN=${TOKEN}  KART_FEES=50000,150000,500000  KART_MAX_FEE=${E.KART_MAX_FEE}  KART_MAX_POOL=${E.KART_MAX_POOL}` : ''}`);
  process.exit(ok ? 0 : 1);
})().catch(e => fail('Failed: ' + (e.message || e)));
