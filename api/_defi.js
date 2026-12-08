// DeFi positions for the portfolio (helper, not a serverless function):
//   Ekubo   liquidity positions: listed by Ekubo's API, amounts + uncollected fees read from the Positions contract
//   Vesu    lending / borrowing: Vesu's API (amounts and USD values)
//   Staking native STRK / BTC delegation: every delegation pool (api/_staking-pools.json, rebuilt by
//           tools/staking-pools.js) is asked for this wallet's stake through the Multicall, 100 pools per call
// Each position comes back as { protocol, kind, title, url, parts: [{ a, raw, role }], ... } with raw token amounts;
// api/portfolio.js prices the parts. Roles: supplied / staked / rewards / fees / unstaking add, borrowed subtracts.
const { hash } = require('starknet');
const POOLS = require('./_staking-pools.json');
const EKUBO_API = 'https://prod-api.ekubo.org', VESU_API = 'https://api.vesu.xyz';
const MAINNET = '23448594291968334'; // SN_MAIN as a decimal string (too big for a JS number)
const S = { info: hash.getSelectorFromName('get_token_info'), member: hash.getSelectorFromName('get_pool_member_info_v1') };
const hx = n => '0x' + BigInt(n).toString(16);
const getJson = async (url, ms = 8000) => { const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(url.split('?')[0].split('/').slice(2, 4).join('/') + ' ' + r.status); return r.json(); };

// many contract calls through the Multicall's aggregate (100 per starknet_call, 20 per HTTP request). One failing
// call reverts its group, so failing groups are split until the bad call is alone (that one gets null).
async function multi(ctx, calls) {
  const out = new Array(calls.length).fill(null), queue = [];
  for (let i = 0; i < calls.length; i += 100) queue.push(calls.slice(i, i + 100).map((c, j) => ({ ...c, i: i + j })));
  while (queue.length) {
    const groups = queue.splice(0, 20);
    const rows = await ctx.rpcBatch(groups.map(g => {
      let off = 0; const head = g.flatMap(c => { const h = [c.to, c.sel, hx(off), hx(c.data.length)]; off += c.data.length; return h; });
      return { a: ctx.MULTICALL, sel: ctx.SEL_AGGREGATE, calldata: [hx(g.length), ...head, hx(off), ...g.flatMap(c => c.data)] };
    }));
    groups.forEach((g, k) => {
      const x = rows[k];
      if (x?.result) { const d = x.result.slice(2); let p = 0; for (const c of g) { const n = Number(BigInt(d[p++] || 0)); out[c.i] = d.slice(p, p + n); p += n; } }
      else if (g.length > 1) queue.push(g.slice(0, g.length >> 1), g.slice(g.length >> 1));
    });
  }
  return out;
}

async function ekubo(ctx, who) {
  const list = [];
  for (let page = 1; page <= 5; page++) { // 50 a page; 250 open positions is plenty
    const j = await getJson(`${EKUBO_API}/positions/${who}?chainId=${MAINNET}&state=opened&page=${page}`);
    list.push(...(j.data || []).filter(p => p.liquidity !== '0'));
    if (!j.pagination || page >= j.pagination.totalPages) break;
  }
  if (!list.length) return [];
  const i129 = v => [hx(Math.abs(v)), v < 0 ? '0x1' : '0x0'];
  const res = await multi(ctx, list.map(p => ({ to: p.positions_address, sel: S.info, data: [p.id, p.pool_key.token0, p.pool_key.token1, p.pool_key.fee, p.pool_key.tick_spacing, p.pool_key.extension, ...i129(p.bounds.lower), ...i129(p.bounds.upper)] })));
  return list.map((p, i) => {
    const r = res[i]; if (!r) return null; // [sqrt.low, sqrt.high, tick.mag, tick.sign, liquidity, amount0, amount1, fees0, fees1]
    const tick = Number(BigInt(r[2])) * (BigInt(r[3]) ? -1 : 1), t0 = ctx.norm(p.pool_key.token0), t1 = ctx.norm(p.pool_key.token1);
    const fee = Number(BigInt(p.pool_key.fee)) / 2 ** 128 * 100;
    return {
      protocol: 'Ekubo', kind: 'Liquidity', id: 'ek:' + p.id, url: `https://app.ekubo.org/positions/${BigInt(p.id)}`,
      inRange: tick >= p.bounds.lower && tick < p.bounds.upper, fee: Math.round(fee * 1000) / 1000,
      parts: [{ a: t0, raw: BigInt(r[5]), role: 'supplied' }, { a: t1, raw: BigInt(r[6]), role: 'supplied' }, { a: t0, raw: BigInt(r[7]), role: 'fees' }, { a: t1, raw: BigInt(r[8]), role: 'fees' }].filter(x => x.raw > 0n),
      pair: [t0, t1],
    };
  }).filter(Boolean);
}

async function vesu(ctx, who) {
  const j = await getJson(`${VESU_API}/positions?walletAddress=${who}`);
  return (j.data || []).map(p => {
    const c = p.collateral, d = p.debt, parts = [];
    if (c && BigInt(c.value || 0) > 0n) parts.push({ a: ctx.norm(c.address), raw: BigInt(c.value), role: 'supplied', dec: c.decimals, sym: c.symbol, usd: Number(c.usdPrice?.value || 0) / 10 ** (c.usdPrice?.decimals || 18) });
    if (d && BigInt(d.value || 0) > 0n) parts.push({ a: ctx.norm(d.address), raw: BigInt(d.value), role: 'borrowed', dec: d.decimals, sym: d.symbol, usd: Number(d.usdPrice?.value || 0) / 10 ** (d.usdPrice?.decimals || 18) });
    const hf = p.healthFactor ? Number(p.healthFactor.value) / 10 ** (p.healthFactor.decimals || 18) : null;
    return { protocol: 'Vesu', kind: p.type === 'borrow' ? 'Borrow' : 'Lend', id: 'vesu:' + p.id, url: 'https://vesu.xyz/positions', pool: p.pool?.name || '', health: d && BigInt(d.value || 0) > 0n && hf ? Math.round(hf * 100) / 100 : null, shares: p.collateralShares?.address ? ctx.norm(p.collateralShares.address) : null, parts };
  }).filter(p => p.parts.length);
}

async function staking(ctx, who) {
  const pools = POOLS.pools.filter(p => p[1]);
  const res = await multi(ctx, pools.map(([pool]) => ({ to: pool, sel: S.member, data: [who] })));
  const out = [];
  res.forEach((r, i) => {
    if (!r || BigInt(r[0]) !== 0n) return; // Option: 0 = Some, 1 = None (not a member)
    // [0, reward_address, amount, unclaimed_rewards, commission, unpool_amount, unpool_time option...]
    const [pool, token] = pools[i], amount = BigInt(r[2]), rewards = BigInt(r[3]), unpool = BigInt(r[5]);
    if (!amount && !rewards && !unpool) return;
    const STRK = ctx.norm('0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d');
    out.push({
      protocol: 'Staking', kind: 'Delegation', id: 'stk:' + pool, url: `https://voyager.online/staking?validator=${pool}`, pool: ctx.norm(pool),
      unlockAt: BigInt(r[6] || 1) === 0n && r[7] ? Number(BigInt(r[7])) * 1000 : null,
      parts: [{ a: ctx.norm(token), raw: amount, role: 'staked' }, { a: STRK, raw: rewards, role: 'rewards' }, { a: ctx.norm(token), raw: unpool, role: 'unstaking' }].filter(x => x.raw > 0n),
    });
  });
  return out;
}

// all three side by side; one failing source is skipped (and named in `failed`), never the whole scan
async function positions(ctx, who) {
  const names = ['Ekubo', 'Vesu', 'Staking'], got = await Promise.allSettled([ekubo(ctx, who), vesu(ctx, who), staking(ctx, who)]);
  const items = [], failed = [];
  got.forEach((g, i) => { if (g.status === 'fulfilled') items.push(...g.value); else { failed.push(names[i]); ctx.log?.({ ev: 'defi-fail', source: names[i], err: String(g.reason?.message || g.reason).slice(0, 100) }); } });
  return { items, failed };
}

module.exports = { positions };
