// Onchain side of paid Degenz Kart tournaments (contracts/degenz_kart). Helper, not a Vercel function.
//
// Off unless these are set (locally they come from .env via server.js; on Vercel from its env settings):
//   KART_NETWORK           sepolia | mainnet
//   KART_TOURNAMENTS       DegenzTournaments contract address
//   KART_KARTS             DegenzKarts contract address (optional: no kart NFTs without it)
//   KART_RESULT_KEY        HMAC secret for attempt tokens and room tickets (and the result key on Sepolia)
//   KART_SIGNER_KEY        Stark private key that signs final rankings (holds no funds). Required on mainnet, where
//                          it must be its own fresh key; on Sepolia it falls back to KART_RESULT_KEY.
//   KART_RELAYER_ADDRESS   the account that creates events, sends settle() / cancel() and mints karts (the contract's
//   KART_RELAYER_KEY       operator, v3; the owner on v2). It only pays gas; the pools never pass through it.
//   KART_RPC               node URL(s), RPC 0.9+. Comma-separated list = failover: tried in order, a node that
//                          rate-limits or fails is skipped for 30 s. Required on mainnet (e.g. 2-3 free plans:
//                          Alchemy, Chainstack, Infura, then https://starknet-rpc.publicnode.com as the last resort).
//   KART_TOKEN             entry-fee token. Sepolia default STRK; mainnet: required ($DEGENZ
//                          0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100)
//   KART_TOKEN_SYMBOL      shown on the site (default STRK / DEGENZ), KART_TOKEN_DECIMALS (default 18)
//   KART_FEES              entry fees offered, in whole tokens, comma separated (Sepolia default 0.01,0.1,1,5,10;
//                          mainnet: required)
//   KART_MAX_FEE           largest entry fee, whole tokens; KART_MAX_POOL: largest pool (fee × max players). Both
//                          required on mainnet. The v3 contract enforces its own caps too (set_token_cap).
//   KART_PAID              'off' = kill switch: no new paid events, no pay buttons. Running events still settle or
//                          refund. Pause the contract too (tools/kart-admin.js pause) to stop joins onchain at once.
//   KART_CONTRACT_V        3 for the v3 contract (pause, operator, caps, refund_many); default 2 (Sepolia today)
//
// Uses starknet.js 11 (package alias `starknet11`): current nodes need RPC 0.9+ transactions. The site's sign-in
// keeps starknet 6.24.1.
// loaded with import(): starknet 11's dependencies are ES modules, which older Node can't require()
let SN = null;
const sn = async () => (SN ||= await import('starknet11'));
const { signResult, logsHash, CHAINS } = require('../tools/kart-result-sign.js');

const NET = process.env.KART_NETWORK;
const T = process.env.KART_TOURNAMENTS, K = process.env.KART_KARTS;
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d';
const DEGENZ = '0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100'; // mainnet, 18 decimals
const MAINNET = NET === 'mainnet';
const TOKEN = process.env.KART_TOKEN || (MAINNET ? null : STRK); // mainnet never defaults: the token is set on purpose
const SYMBOL = process.env.KART_TOKEN_SYMBOL || (TOKEN && BigInt(TOKEN) === BigInt(STRK) ? 'STRK' : TOKEN && BigInt(TOKEN) === BigInt(DEGENZ) ? 'DEGENZ' : 'TOKEN');
const DECIMALS = Number.isInteger(+process.env.KART_TOKEN_DECIMALS) && +process.env.KART_TOKEN_DECIMALS >= 0 && +process.env.KART_TOKEN_DECIMALS <= 36 ? +process.env.KART_TOKEN_DECIMALS : 18;
const V = +process.env.KART_CONTRACT_V || 2;
// the result signer: its own key on mainnet (never the HMAC secret), the old shared key only on Sepolia
const SIGNER = process.env.KART_SIGNER_KEY || (MAINNET ? null : process.env.KART_RESULT_KEY);
const units = x => { const m = String(x).trim().match(/^(\d+)(?:\.(\d+))?$/); if (!m || (m[2] || '').length > DECIMALS) return null; return BigInt(m[1]) * 10n ** BigInt(DECIMALS) + BigInt(((m[2] || '') + '0'.repeat(DECIMALS)).slice(0, DECIMALS) || '0'); };
const FEES = (process.env.KART_FEES ? process.env.KART_FEES.split(',') : MAINNET ? [] : ['0.01', '0.1', '1', '5', '10']).map(x => x.trim()).filter(x => units(x) > 0n);
const MAX_FEE = units(process.env.KART_MAX_FEE || (MAINNET ? '' : '10')), MAX_POOL = units(process.env.KART_MAX_POOL || (MAINNET ? '' : '120'));
// mainnet needs its own node list (KART_RPC): a lone public node rate-limits or drops calls, and a missed settle costs players
const RPCS = (process.env.KART_RPC ? process.env.KART_RPC.split(',') : NET === 'mainnet' ? [] : ['https://starknet-sepolia-rpc.publicnode.com']).map(s => s.trim()).filter(s => /^https:\/\//.test(s) || /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(s)); // plain http only for local tests
const RPC = RPCS[0] || null;
const EXPLORER = NET === 'mainnet' ? 'https://voyager.online/' : 'https://sepolia.voyager.online/';
// enabled: the server can read, settle and cancel paid events. paidOpen: new paid events and pay buttons too.
const enabled = !!(CHAINS[NET] && RPC && T && TOKEN && SIGNER && process.env.KART_RESULT_KEY && process.env.KART_RELAYER_ADDRESS && process.env.KART_RELAYER_KEY
  && !(MAINNET && process.env.KART_SIGNER_KEY === process.env.KART_RESULT_KEY));
const paidOpen = enabled && String(process.env.KART_PAID || '').toLowerCase() !== 'off' && FEES.length > 0 && MAX_FEE > 0n && MAX_POOL > 0n;
// first block to scan for this contract's events (its deploy block): scanning from 0 takes ~20 s
const FROM_BLOCK = +(process.env.KART_FROM_BLOCK || 0);
const KART_TYPES = ['degenz', 'slay', 'brother', 'launchy', 'schizodio', 'alf'];

// ---- node failover: every read goes to the first healthy node in KART_RPC; on a rate limit, timeout or 5xx that node
// sits out 30 s and the next one answers. Contract errors (a revert) are real answers and are never retried elsewhere.
const provs = new Map(), accts = new Map(), cool = new Map();
const provAt = async u => provs.get(u) || provs.set(u, new (await sn()).RpcProvider({ nodeUrl: u })).get(u);
// Reads repeat safely, so anything goes to the next node except the contract's own answer (a revert, a missing
// entrypoint or contract): that would be the same everywhere. Only the error is matched, never the request params.
const contractAnswer = err => {
  const base = err?.baseError, code = Number(base?.code ?? err?.code);
  const m = [typeof base === 'string' ? base : JSON.stringify(base ?? ''), String(err?.message || err).split('\n').slice(-3).join(' ')].join(' ');
  return [20, 21, 28, 40, 41].includes(code) || /contract error|contract not found|entrypoint not found|ENTRYPOINT_NOT_FOUND|revert|execution error/i.test(m);
};
const transient = err => !contractAnswer(err);
const errText = err => String(typeof err?.baseError === 'string' ? err.baseError : err?.baseError?.message || String(err?.message || err).split('\n').pop() || 'error').slice(0, 80);
async function withRpc(fn) {
  const healthy = RPCS.filter(u => !(cool.get(u) > Date.now())), order = healthy.length ? healthy : RPCS;
  let last; for (const u of order) {
    try { return await fn(await provAt(u), u); }
    catch (err) { last = err; if (!transient(err)) throw err; cool.set(u, Date.now() + 30000); log('rpc-failover', { node: nodeName(u), err: errText(err) }); }
  }
  throw last || new Error('No RPC node configured (KART_RPC).');
}
const nodeName = u => { try { return new URL(u).host; } catch { return 'node'; } }; // host only: paths carry API keys
const nodeStatus = () => RPCS.map(u => ({ node: nodeName(u), coolingFor: Math.max(0, (cool.get(u) || 0) - Date.now()) }));
// the relayer sends through one healthy node (checked first) and is never resent elsewhere: a second send could
// create a duplicate event. Waiting for the receipt may move between nodes.
const relayerOn = async u => accts.get(u) || accts.set(u, new (await sn()).Account({ provider: await provAt(u), address: process.env.KART_RELAYER_ADDRESS, signer: process.env.KART_RELAYER_KEY })).get(u);
const hex = x => '0x' + BigInt(x).toString(16);
const view = (contract, entrypoint, calldata = []) => withRpc(async prov => (await prov.callContract({ contractAddress: contract, entrypoint, calldata })).map(x => BigInt(x)));

// One relayer account sends everything, from many server instances: events.js installs a global lock (Redis) so two
// sends never race for the same nonce. A tx that doesn't confirm within TX_WAIT throws with err.txHash set: it may
// still land, so the caller records it and never sends a second one blindly (the next run reads the onchain status).
let relayerLock = null; const setRelayerLock = fn => { relayerLock = fn; };
// events.js installs its audit log here (Vercel logs + a timeline in Redis); a console line otherwise
let logger = (type, data) => console.log(JSON.stringify({ ev: 'kart', type, ...data }, (k, v) => typeof v === 'bigint' ? String(v) : v));
const setLogger = fn => { logger = fn; };
const log = (type, data) => { try { logger(type, data); } catch {} };
const TX_WAIT = 40000;
async function send(calls) {
  const run = async () => {
    const node = await withRpc(async (prov, u) => { await prov.getBlockNumber(); return u; }); // a node that answers right now
    const what = calls.map(c => c.entrypoint).join('+'), t0 = Date.now();
    const tx = await (await relayerOn(node)).execute(calls), h = tx.transaction_hash;
    log('tx-sent', { what, tx: h, node: nodeName(node) });
    let timer; const late = new Promise((_, no) => { timer = setTimeout(() => no(Object.assign(new Error('tx sent, not confirmed yet: ' + h), { txHash: h })), TX_WAIT); });
    const rec = await Promise.race([withRpc(prov => prov.waitForTransaction(h, { retryInterval: 2000 })), late]).finally(() => clearTimeout(timer));
    if (rec.execution_status && rec.execution_status !== 'SUCCEEDED') { log('tx-reverted-error', { what, tx: h, reason: String(rec.revert_reason || '').slice(0, 200) }); throw Object.assign(new Error('reverted: ' + (rec.revert_reason || '').slice(0, 200)), { txHash: h, reverted: true }); }
    log('tx-confirmed', { what, tx: h, ms: Date.now() - t0, fee: String(rec.actual_fee?.amount ?? rec.actual_fee ?? '') });
    return { tx: h, rec };
  };
  return relayerLock ? relayerLock(run) : run();
}
// ---- shared read cache: public chain data only (an event's player count, pool and status; its entrant wallets; a
// wallet's tournament list), kept a few seconds in Redis (events.js installs it) so every server instance and every
// viewer shares one read: a page polled by 12 players and 50 spectators costs the same RPC calls as one viewer.
// Settle, cancel and refund decisions always read fresh, never from here.
let shared = null; const setSharedCache = c => { shared = c; };
const memo = new Map(), inflight = new Map();
async function cached(key, ms, fn) {
  const local = shared ? Math.min(ms, 1000) : ms, c = memo.get(key);
  if (c && Date.now() - c.t < local) return c.v;
  if (inflight.has(key)) return inflight.get(key);
  const k = 'kc:' + NET + ':' + T + ':' + key;
  const job = (async () => {
    if (shared) { try { const hit = await shared.get(k); if (hit) return JSON.parse(hit); } catch {} }
    const v = await fn();
    if (shared) shared.set(k, JSON.stringify(v), ms).catch(() => {});
    return v;
  })();
  inflight.set(key, job);
  try { const v = await job; memo.set(key, { t: Date.now(), v }); if (memo.size > 500) memo.delete(memo.keys().next().value); return v; }
  finally { inflight.delete(key); }
}
/** a string cut to at most n UTF-8 bytes without splitting a character (the contract's title limit is in bytes) */
const trimBytes = (s, n) => { let out = ''; for (const ch of String(s)) { if (Buffer.byteLength(out + ch) > n) break; out += ch; } return out; };

const shortStr = s => '0x' + Buffer.from(String(s)).toString('hex');
/** Cairo ByteArray from a string: [full 31-byte words…], pending word, pending length */
function byteArray(str) {
  const b = Buffer.from(String(str), 'utf8'), words = [];
  let i = 0; for (; i + 31 <= b.length; i += 31) words.push('0x' + b.subarray(i, i + 31).toString('hex'));
  const rest = b.subarray(i);
  return [String(words.length), ...words, rest.length ? '0x' + rest.toString('hex') : '0x0', String(rest.length)];
}
function readByteArray(felts) {
  const n = Number(felts[0]), parts = [];
  for (let i = 1; i <= n; i++) parts.push(Buffer.from(BigInt(felts[i]).toString(16).padStart(62, '0'), 'hex'));
  const len = Number(felts[n + 2] || 0); if (len) parts.push(Buffer.from(BigInt(felts[n + 1]).toString(16).padStart(len * 2, '0'), 'hex'));
  return Buffer.concat(parts).toString('utf8');
}
/** create_event onchain; returns { id, tx }. fee in token base units (wei). race: { title, map, mode: 'race'|'arena', length, creator } */
async function createEvent(feeWei, maxPlayers, startMs, race) {
  const { CallData, cairo, hash } = await sn();
  const calldata = [...CallData.compile([TOKEN, cairo.uint256(BigInt(feeWei)), maxPlayers, Math.floor(startMs / 1000)]), ...byteArray(trimBytes(race.title, 64) || 'Tournament'), shortStr(race.map), race.mode === 'arena' ? '1' : '0', String(race.length), race.creator];
  const { tx, rec } = await send([{ contractAddress: T, entrypoint: 'create_event', calldata }]);
  const sel = BigInt(hash.getSelectorFromName('EventCreated'));
  const ev = (rec.events || []).find(e => BigInt(e.from_address) === BigInt(T) && BigInt(e.keys?.[0] || 0) === sel);
  const id = ev ? Number(BigInt(ev.keys[1])) : Number((await view(T, 'event_count'))[0]);
  return { id, tx };
}

/** { players, pool (wei string), status } of an onchain event */
async function eventInfo(id, { fresh = false } = {}) {
  const read = async () => { const v = await view(T, 'event', [id]);
    // EventInfo: token, fee.low, fee.high, max_players, start_time, players, pool.low, pool.high, status (enum index)
    return { token: hex(v[0]), fee: String(v[1] + (v[2] << 128n)), players: Number(v[5]), pool: String(v[6] + (v[7] << 128n)), status: ['none', 'open', 'settled', 'cancelled'][Number(v[8])] || 'none' }; };
  return fresh ? read() : cached('ev:' + id, 5000, read); // plain JSON: it goes to the shared cache
}

const hasJoined = async (id, wallet) => (await view(T, 'has_joined', [id, wallet]))[0] === 1n;

/** sign the ranking (with each player's verified time in ms and the run logs' commitment) and settle */
async function settle(id, ranking, times, logs) {
  const { CallData } = await sn();
  const lh = logsHash(logs);
  const s = signResult(SIGNER, CHAINS[NET], T, id, ranking, times, lh);
  const before = await eventInfo(id, { fresh: true });
  const { tx, rec } = await send([{ contractAddress: T, entrypoint: 'settle', calldata: CallData.compile([id, ranking.length, ...ranking, times.length, ...times, lh, s.r, s.s]) }]);
  return { tx, logsHash: lh, audit: await auditPayout(id, ranking, BigInt(before.pool), rec) };
}

/** Every onchain event this wallet joined, newest first, read from the contract (nothing here expires):
 *  { id, status, fee, pool, players, start, refunded, refundable, won, place } */
// Errors are thrown, never read as "not joined": a missing refund button is worse than a retry.
async function myEvents(wallet, limit = 150, { fresh = false } = {}) {
  return fresh ? myEventsRead(wallet, limit) : cached('mine:' + BigInt(wallet).toString(16), 10000, () => myEventsRead(wallet, limit));
}
async function myEventsRead(wallet, limit) {
  const { hash } = await sn();
  // the contract's Joined events keyed by this player (keys: selector, event id, player): one paged query, not one
  // has_joined call per event ever made
  const mine = [...new Set((await logsOf('Joined', [[], [hex(wallet)]])).map(e => Number(BigInt(e.keys[1]))))].sort((a, b) => b - a).slice(0, limit);
  // winnings: the contract's Paid events (keys: selector, event id, player)
  const won = {};
  try {
    const sel = hash.getSelectorFromName('Paid');
    await withRpc(async prov => { let token;
    do {
      const r = await prov.getEvents({ address: T, keys: [[sel], [], [hex(wallet)]], from_block: { block_number: FROM_BLOCK }, to_block: 'latest', chunk_size: 500, continuation_token: token });
      for (const e of r.events || []) { const id = Number(BigInt(e.keys[1])); won[id] = { amount: String(BigInt(e.data[1]) + (BigInt(e.data[2]) << 128n)), place: Number(BigInt(e.data[0])), tx: e.transaction_hash }; }
      token = r.continuation_token;
    } while (token); });
  } catch {}
  const now = Math.floor(Date.now() / 1000);
  return Promise.all(mine.map(async id => {
    const v = await view(T, 'event', [id]);
    const fee = String(v[1] + (v[2] << 128n)), start = Number(v[4]);
    const status = ['none', 'open', 'settled', 'cancelled'][Number(v[8])] || 'none';
    const refunded = (await view(T, 'has_refunded', [id, wallet]))[0] === 1n;
    let title = ''; try { title = readByteArray(await view(T, 'title', [id])); } catch {}
    const map = v[9] ? Buffer.from(v[9].toString(16), 'hex').toString('ascii') : '';
    const expired = status === 'open' && now > start + 7 * 86400;
    return { id, title, map, mode: Number(v[10]) ? 'arena' : 'race', length: Number(v[11]), creator: hex(v[12] || 0n), status: expired ? 'expired' : status, fee, players: Number(v[5]), pool: String(v[6] + (v[7] << 128n)), start: start * 1000, refunded, refundable: (status === 'cancelled' || expired) && !refunded && BigInt(fee) > 0n, won: won[id] || null };
  }));
}

/** all contract events of one kind (by name), every page */
async function logsOf(name, keys = []) {
  const { hash } = await sn();
  return withRpc(async prov => { // one node for the whole paged read: continuation tokens don't travel between nodes
    const out = []; let token;
    do {
      const r = await prov.getEvents({ address: T, keys: [[hash.getSelectorFromName(name)], ...keys], from_block: { block_number: FROM_BLOCK }, to_block: 'latest', chunk_size: 500, continuation_token: token });
      out.push(...(r.events || [])); token = r.continuation_token;
    } while (token);
    return out;
  });
}

/** wallets registered (paid) for an event, in join order, from its Joined events */
async function entrants(id, { fresh = false } = {}) {
  const get = async () => (await logsOf('Joined', [['0x' + BigInt(id).toString(16)]])).map(e => hex(BigInt(e.keys[2])));
  return fresh ? get() : cached('ent:' + id, 5000, get);
}

/** Every finished paid tournament, newest first, from the contract alone:
 *  { id, title, map, mode, length, creator, start, fee, players, pool, settleTx, podium: [{ wallet, time, amount }] } */
async function results(limit = 60) {
  const [settled, paid] = await Promise.all([logsOf('Settled'), logsOf('Paid')]);
  const won = {};
  for (const e of paid) { const id = Number(BigInt(e.keys[1])); (won[id] ||= {})[BigInt(e.keys[2]).toString(16)] = String(BigInt(e.data[1]) + (BigInt(e.data[2]) << 128n)); }
  const rows = settled.map(e => {
    // Settled data: ranking (len, ...), times (len, ...), logs_hash
    const d = e.data.map(x => BigInt(x)), n = Number(d[0]), ranking = d.slice(1, 1 + n), m = Number(d[1 + n]), times = d.slice(2 + n, 2 + n + m);
    return { id: Number(BigInt(e.keys[1])), settleTx: e.transaction_hash, ranking, times, logsHash: hex(d[2 + n + m] || 0n) };
  }).sort((a, b) => b.id - a.id).slice(0, limit);
  return Promise.all(rows.map(async r => {
    const v = await view(T, 'event', [r.id]);
    let title = ''; try { title = readByteArray(await view(T, 'title', [r.id])); } catch {}
    const w = won[r.id] || {};
    return {
      id: r.id, title, map: v[9] ? Buffer.from(v[9].toString(16), 'hex').toString('ascii') : '', mode: Number(v[10]) ? 'arena' : 'race', length: Number(v[11]), creator: hex(v[12] || 0n),
      start: Number(v[4]) * 1000, fee: String(v[1] + (v[2] << 128n)), players: Number(v[5]), pool: String((v[1] + (v[2] << 128n)) * v[5]), settleTx: r.settleTx, logsHash: r.logsHash,
      podium: r.ranking.map((a, i) => ({ wallet: hex(a), time: Number(r.times[i] || 0n), amount: w[a.toString(16)] || '0' })),
    };
  }));
}

/** the call a player's wallet sends to take their entry back from a cancelled or expired event */
const refundCall = id => [{ contract_address: T, entry_point: 'claim_refund', calldata: ['0x' + BigInt(id).toString(16)] }];

async function cancel(id) { return (await send([{ contractAddress: T, entrypoint: 'cancel', calldata: [id] }])).tx; }
/** v3: push the entry fees back to every player of a cancelled or expired event (anyone may call refund_many; the
 *  tokens only ever go to the players themselves). Batches of 20. Returns the tx hashes; [] on v2. */
async function refundAll(id) {
  if (V < 3) return [];
  const players = await entrants(id, { fresh: true }), txs = [], recs = [];
  const before = await eventInfo(id, { fresh: true });
  for (let i = 0; i < players.length; i += 20) { const b = players.slice(i, i + 20); const sent = await send([{ contractAddress: T, entrypoint: 'refund_many', calldata: [id, b.length, ...b] }]); txs.push(sent.tx); recs.push(sent.rec); }
  txs.audit = await auditRefunds(id, players, BigInt(before.fee), recs);
  return txs;
}

/** mint a kart to a winner; the type comes from the event id so it's fixed per event. */
async function mintKart(to, seed) {
  if (!K) return null;
  const { CallData, hash } = await sn();
  const type = KART_TYPES[Number(BigInt(hash.starknetKeccak(String(seed))) % BigInt(KART_TYPES.length))];
  const { tx } = await send([{ contractAddress: K, entrypoint: 'mint', calldata: CallData.compile([to, '0x' + Buffer.from(type).toString('hex'), 0]) }]);
  return { tx, type };
}

/** the two calls a player's wallet sends to pay the fee and join */
const joinCalls = async (id, feeWei) => { const { CallData, cairo, num } = await sn(); return [
  { contract_address: TOKEN, entry_point: 'approve', calldata: CallData.compile([T, cairo.uint256(BigInt(feeWei))]).map(x => num.toHex(x)) },
  { contract_address: T, entry_point: 'join', calldata: [num.toHex(id)] },
]; };

// ---- money audits: every payout and refund is checked against the receipt's own events and the contract afterwards.
// ok:false means money did not move as the rules say: logged as an alarm, never silently.
const sel = async name => BigInt((await sn()).hash.getSelectorFromName(name));
const u256At = (d, i) => BigInt(d[i]) + (BigInt(d[i + 1] || 0) << 128n);
/** what each place must get: 1st 50 / 2nd 30 / 3rd 20, unfilled shares and rounding dust to 1st (same maths as the contract) */
function expectedShares(n, pool) {
  const shares = [50n, 30n, 20n], places = Math.min(n, 3), out = [];
  let others = 0n; for (let p = 1; p < places; p++) { const a = pool * shares[p] / 100n; out[p] = a; others += a; }
  out[0] = pool - others; return out;
}
async function auditPayout(id, ranking, pool, rec) {
  const [paidSel, xferSel] = [await sel('Paid'), await sel('Transfer')], want = expectedShares(ranking.length, pool), problems = [];
  const evs = rec?.events || [];
  const paid = evs.filter(e => BigInt(e.from_address) === BigInt(T) && BigInt(e.keys[0]) === paidSel).map(e => ({ wallet: BigInt(e.keys[2]), place: Number(BigInt(e.data[0])), amount: u256At(e.data, 1) }));
  const xfers = evs.filter(e => BigInt(e.from_address) === BigInt(TOKEN) && BigInt(e.keys[0]) === xferSel && BigInt(e.keys[1] || 0) === BigInt(T)).map(e => ({ to: BigInt(e.keys[2]), amount: u256At(e.data, 0) }));
  want.forEach((amt, i) => {
    const p = paid.find(x => x.place === i + 1);
    if (!p || p.wallet !== BigInt(ranking[i]) || p.amount !== amt) problems.push(`place ${i + 1}: expected ${amt} to ${ranking[i]}, event says ${p ? p.amount + ' to ' + hex(p.wallet) : 'nothing'}`);
    if (amt > 0n && !xfers.some(x => x.to === BigInt(ranking[i]) && x.amount === amt)) problems.push(`place ${i + 1}: no token transfer of ${amt} to ${ranking[i]}`);
  });
  const total = paid.reduce((s, x) => s + x.amount, 0n);
  if (total !== pool) problems.push(`paid ${total} of a ${pool} pool`);
  let after = await eventInfo(id, { fresh: true }).catch(() => null);
  if (after && (after.status !== 'settled' || after.pool !== '0')) { await new Promise(r => setTimeout(r, 4000)); after = await eventInfo(id, { fresh: true }).catch(() => after); } // a node a block behind
  if (after && (after.status !== 'settled' || after.pool !== '0')) problems.push(`after settle: status ${after.status}, pool ${after.pool}`);
  return { ok: problems.length === 0, pool: String(pool), paid: paid.map(x => ({ place: x.place, wallet: hex(x.wallet), amount: String(x.amount) })), problems };
}
async function auditRefunds(id, players, fee, recs) {
  const [refSel, xferSel] = [await sel('Refunded'), await sel('Transfer')], problems = [], got = new Map();
  for (const rec of recs) for (const e of rec?.events || []) {
    if (BigInt(e.from_address) === BigInt(T) && BigInt(e.keys[0]) === refSel) got.set(BigInt(e.keys[2]), (got.get(BigInt(e.keys[2])) || 0n) + u256At(e.data, 0));
  }
  const left = [];
  for (const w of players) {
    if (got.has(BigInt(w))) { if (got.get(BigInt(w)) !== fee) problems.push(`${w} got ${got.get(BigInt(w))}, fee was ${fee}`); continue; }
    const done = (await view(T, 'has_refunded', [id, w]).catch(() => [0n]))[0] === 1n; // refunded earlier (claimed by hand)
    if (!done) left.push(w);
  }
  if (left.length) problems.push(`not refunded: ${left.join(', ')}`);
  let after = await eventInfo(id, { fresh: true }).catch(() => null);
  if (after && after.pool !== '0') { await new Promise(r => setTimeout(r, 4000)); after = await eventInfo(id, { fresh: true }).catch(() => after); }
  if (after && after.pool !== '0') problems.push(`pool after refunds: ${after.pool}`);
  return { ok: problems.length === 0, refunded: got.size, players: players.length, fee: String(fee), problems };
}
/** the contract's own state for the health check: roles, pause, caps, signer, escrow balance, relayer gas */
async function contractState() {
  const { ec } = await sn(), out = { contract: T, version: V, network: NET };
  const one = async (fn, cd = []) => (await view(T, fn, cd))[0];
  out.owner = hex(await one('owner')); out.eventCount = Number(await one('event_count'));
  out.signerMatches = SIGNER ? BigInt(await one('result_signer')) === BigInt(ec.starkCurve.getStarkKey(SIGNER)) : null;
  if (V >= 3) {
    out.operator = hex(await one('operator')); out.paused = (await one('is_paused')) === 1n;
    out.relayerIsOperator = BigInt(out.operator) === BigInt(process.env.KART_RELAYER_ADDRESS || 0);
    const cap = await view(T, 'token_cap', [TOKEN]); out.cap = { maxFee: String(u256At(cap, 0)), maxPool: String(u256At(cap, 2)) };
    out.capsMatchServer = BigInt(out.cap.maxFee) >= MAX_FEE && BigInt(out.cap.maxPool) >= MAX_POOL ? true : 'server caps are above the contract caps: creates would fail';
  } else out.relayerIsOperator = BigInt(out.owner) === BigInt(process.env.KART_RELAYER_ADDRESS || 0);
  out.escrowBalance = String(u256At(await view(TOKEN, 'balance_of', [T]), 0));
  out.relayerStrk = String(u256At(await view(STRK, 'balance_of', [process.env.KART_RELAYER_ADDRESS]), 0));
  return out;
}

module.exports = { setRelayerLock, setLogger, contractState, expectedShares, auditPayout, auditRefunds, setSharedCache, nodeStatus, enabled, paidOpen, V, SYMBOL, DECIMALS, FEES, MAX_FEE, MAX_POOL, units, refundAll, NET, T, K, TOKEN, EXPLORER, createEvent, eventInfo, hasJoined, settle, cancel, mintKart, joinCalls, myEvents, results, entrants, refundCall, hex };
