# Degenz Kart paid tournaments: mainnet runbook

Status: **prep only.** Nothing here has been deployed to mainnet. Every step that deploys, holds a key or moves
money is yours: you run it from your own machine and wallet.

## 0. Before anything: your calls

- **Legal.** Paid entry plus a prize pool is a skill contest in some places and gambling in others. A pool paid in
  the project's own token adds securities, money-transmission and KYC questions. Get counsel's sign-off first.
  Paid play stays on Sepolia until then.
- **Contract review.** v3 (`contracts/degenz_kart/src/tournaments.cairo`) compiles and passes all its tests in the `cairo`
  GitHub Action (branch `kart-v3-mainnet`, 2026-12-08). An independent review found the escrow sound
  (`kart-mainnet-expert-review.md` in the session notes); its server findings are fixed. An outside audit is still
  wise before large pools.
- **$DEGENZ.** Mainnet token `0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100` (symbol
  DEGENZ, 18 decimals, 1,000,000,000 supply; checked onchain on 2026-12-08). It is a launchpad token. Before
  launch, check with one tiny real `approve + join` that `transfer_from` moves the exact amount.
  Read from its ABI on 2026-12-08: standard `transfer` / `transfer_from` / `approve` (both snake_case and camelCase,
  returning bool); no tax or blocklist entrypoints. It has launch limits (max wallet 2% = 20,000,000, max tx 2.2%).
  Its restriction window ended at block 16,480,693 (now about 19,178,000). **Checked 2026-12-08:** a simulated
  21,000,000 transfer to a fresh wallet succeeds (the deployer itself holds 21.4M), so the max-wallet limit is not
  enforced. The escrow can hold any total, and single transfers stay at or under one pool (≤ 6M), far below max-tx.
  If the token owner ever re-enables limits, a settle or `refund_many` that would break one reverts as a whole;
  players then `claim_refund` after the 7-day expiry. No funds are lost.

## 1. Build and test the contract (CI)

1. Done: pushed on branch `kart-v3-mainnet`; the **cairo** Action passes `scarb test` (existing tests plus the v3
   ones: operator role, caps, pause, `refund_many`) and `scarb build`.
2. Download the `degenz_kart-classes` artifact from that run **while signed in to GitHub** (don't take it from a
   mirror for mainnet). Unzip it into `contracts/degenz_kart/target/dev/`.

## 2. No Sepolia rehearsal: verify on mainnet by simulation instead (your decision, 2026-12-08)

Instead of a Sepolia v3 deploy, step 4b runs `tools/kart-mainnet-verify.js` against the real mainnet contract and the
real $DEGENZ, as a simulation: create → a holder pays → cancel → refund, plus every cap and role. Nothing is sent,
no keys are needed, it costs nothing. (Optional, only if you want it later: `kart-mainnet-deploy.js --network sepolia`
plus `tools/kart-v3-checks.js` still work for a Sepolia v3 deploy.)

## 3. Keys and accounts for mainnet (all new, all yours)

| What | How | Where it goes |
|---|---|---|
| **Owner** | Your safe wallet (hardware wallet or a multisig such as an Argent multisig). Never the relayer. | Contract constructor `owner`. |
| **Result signer** (new) | `node tools/kart-result-sign.js --mainnet-keys --out C:\safe\kart-mainnet.secret` (writes 2 secrets to that file, prints only the public key) | `KART_SIGNER_KEY` in Vercel. Public key → `KART_SIGNER_PUBKEY` for the deploy. |
| **HMAC secret** (new) | Same file as above. | `KART_RESULT_KEY` in Vercel. Production must use a different value from `KART_SIGNER_KEY`; the server refuses to run if they match. |
| **Relayer / operator** (new) | A fresh Starknet account (deploy one with Argent or Braavos and export the key, or with starknet.js). Fund it with ~20 STRK for gas. | `KART_RELAYER_ADDRESS` / `KART_RELAYER_KEY` in Vercel. Address → `KART_OPERATOR` for the deploy. |
| **Deployer** | Any funded account. It gets no role. | Only in your terminal for the deploy. |

Delete `C:\safe\kart-mainnet.secret` once the values are in Vercel.

## 4. Deploy on mainnet

```powershell
$env:DEPLOYER_ADDRESS="0x…"; $env:DEPLOYER_KEY="0x…"
$env:KART_OWNER="0x…your safe wallet"; $env:KART_OPERATOR="0x…relayer"
$env:KART_SIGNER_PUBKEY="0x…from step 3"
$env:KART_MAX_FEE="500000"; $env:KART_MAX_POOL="6000000"     # whole $DEGENZ: see "caps" below
node tools/kart-mainnet-deploy.js check --network mainnet
node tools/kart-mainnet-deploy.js deploy --network mainnet --yes
```

- **Gas:** declaring a class this size cost ~18–29 STRK on Sepolia. Budget **~40 STRK** in the deployer for
  declare + deploy; the wallet must hold the max fee, not just the actual one. The deploy alone is under 1 STRK.
- **Constructor:** `owner`, `operator`, `result_signer`, `token` ($DEGENZ), `max_fee`, `max_pool` (u256, base
  units). The script fills these in and reads every value back after the deploy.
- It writes `tools/kart-mainnet-v3.json` and prints `KART_TOURNAMENTS`, `KART_CONTRACT_V=3` and `KART_FROM_BLOCK`.
- **Kart NFTs (optional):** deploy `DegenzKarts` with `minter` = the relayer (the same flow as in
  `tools/kart-sepolia.js`). Leave `KART_KARTS` unset to skip NFTs.

### 4b. Verify the deployed contract (simulation, before any real money)

With the same terminal variables as the deploy (`KART_OWNER`, `KART_OPERATOR`, `KART_SIGNER_PUBKEY`, `KART_MAX_FEE`,
`KART_MAX_POOL`, `KART_RPC`), plus the new address:

```powershell
$env:KART_TOURNAMENTS="0x…from the deploy"; node tools/kart-mainnet-verify.js --network mainnet
```

It must end with `ALL CHECKS PASSED`. It checks: the deployed code is the CI-tested build; owner, operator, signer
and caps are what you set; a 50,000 $DEGENZ entry moves exactly 50,000 in, and a refund moves exactly 50,000 back
(simulated with a large public $DEGENZ holder as the player); a second refund is refused; fees and pools above the
caps are refused; the operator can't rotate the signer, raise caps or unpause; pause stops new events. Any `FAIL`:
don't open paid events, send me the output.

### Caps

The fee and pool caps are the most a leaked result key could misdirect per event. They are enforced twice: by
the server (env) and by the contract (`set_token_cap`, owner only).

At $0.000039 per $DEGENZ (2026-12-08):

Entry fees (your decision, 2026-12-08): **50,000 / 150,000 / 500,000 $DEGENZ** (`KART_FEES=50000,150000,500000`). The
page shows them as 50K / 150K / 500K.

| Fee | $DEGENZ | ≈ USD | Full 12-player pool |
|---|---|---|---|
| 50K | 50,000 | 1.95 | 600,000 (≈ $23) |
| 150K | 150,000 | 5.85 | 1,800,000 (≈ $70) |
| 500K | 500,000 | 19.50 | 6,000,000 (≈ $234) |

`KART_MAX_FEE=500000` with `KART_MAX_POOL=6000000` lets every fee run with up to 12 players (the page's largest
option). 6,000,000 (≈ $234) is then the most a leaked result key could misdirect in one event, and it stays far below the
token's 20,000,000 max-wallet limit. For a smaller first exposure, use a lower `KART_MAX_POOL` (e.g. 2000000: 500K
events then take at most 4 players). Raise the caps later with `set_token_cap` from the owner wallet.

## 5. Vercel environment (Production)

| Variable | Value |
|---|---|
| `KART_NETWORK` | `mainnet` |
| `KART_TOURNAMENTS` | from the deploy |
| `KART_CONTRACT_V` | `3` |
| `KART_FROM_BLOCK` | from the deploy |
| `KART_TOKEN` | `0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100` |
| `KART_TOKEN_SYMBOL` / `KART_TOKEN_DECIMALS` | `DEGENZ` / `18` (these are the defaults for this token) |
| `KART_FEES` | `50000,150000,500000` |
| `KART_MAX_FEE` / `KART_MAX_POOL` | `500000` / `6000000`, the same as the contract caps |
| `KART_SIGNER_KEY` | new, from step 3 |
| `KART_RESULT_KEY` | new, from step 3 |
| `KART_RELAYER_ADDRESS` / `KART_RELAYER_KEY` | the new relayer |
| `KART_RPC` | **required on mainnet**: a comma-separated list of nodes, tried in order (see "Nodes" below). Each must speak RPC 0.9+. |
| `KART_KARTS` | optional (kart NFTs) |
| `KART_PAID_CREATORS` | **required on mainnet**: comma-separated wallets allowed to create paid events (yours). The relayer pays gas for every create, settle and mint, so an open create button could drain it. Free events stay open to everyone. |
| `KART_PAID` | leave unset to run; `off` = kill switch |
| `CRON_SECRET` | a long random value. Protects the sweep endpoint (`/api/events?cron=1`). |

### Nodes (KART_RPC): free plans with failover

The server reads the chain through a short **shared cache** (Redis, 5-10 s): an event's player count, pool and status,
its entrant wallets, and each wallet's tournament list. Every viewer and server instance shares one read, so RPC traffic
no longer grows with the number of people watching. A live event costs about one read every few seconds, plus ~50 calls
for its own transactions. Payout, cancel and refund decisions always read fresh.

On top of that, `KART_RPC` takes several nodes. A node that rate-limits, times out or errors sits out for 30 s and the
next one answers (Vercel logs `kart-rpc-failover`). A transaction is sent through one node that answered just before,
and is never re-sent through another (that could create a duplicate event).

Free plans to stack (each needs a free sign-up; you create the accounts and paste the URLs into Vercel):

| Node | Free plan (from their docs, Dec 2026) | URL shape |
|---|---|---|
| Alchemy (a **new app**, not the portfolio's) | 30M compute units/month, ~15 req/s | `https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_9/<key>` |
| Chainstack Developer | 3M requests/month, 25 req/s | from the Chainstack console (Starknet mainnet node) |
| Infura | 3M credits/day, 500 credits/s | `https://starknet-mainnet.infura.io/v3/<key>` |
| publicnode (no key, no guarantee) | measured 120/120 at 12 req/s on 2026-12-08, but down earlier that day | `https://starknet-rpc.publicnode.com` |

Example: `KART_RPC=https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_9/KEY1,https://…chainstack…,https://starknet-rpc.publicnode.com`
(publicnode last, as the fallback).

Check a URL's RPC version (must say 0.9 or later):

```powershell
curl.exe -s URL -H "content-type: application/json" -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"starknet_specVersion\"}'
```
Dead public nodes as of 2026-12-08: Blast, Lava, Nethermind free RPC; zan.top (starknet.js's default) drops calls under load.

### The settlement sweep (required)

Settles, cancels and refunds run in a "sweep". Page loads trigger it, but a quiet night has no page loads, and a Vercel
Hobby cron only runs daily. `.github/workflows/kart-sweep.yml` calls it every 5 minutes once it is on the default branch:
in GitHub → Settings → Secrets and variables → Actions, add the secret `CRON_SECRET` (same value as Vercel) and the
variable `KART_SWEEP_URL` = `https://www.starknetdegenz.fun`. (Alternative: cron-job.org calling the same URL with
the header `Authorization: Bearer <CRON_SECRET>`.) Each call handles up to 2 due events.

- Leave **`KART_SIGNER_KEY` out of Preview and Development**: those keep using Sepolia.
- Once production points at mainnet, events made on the Sepolia contract are left alone. The server only touches
  events whose stored network and contract match the current ones, and old ones show as "other network".

## 6. First live event

1. Open `https://www.starknetdegenz.fun/api/events?ops=health`: `"ok": true` and every entry under `checks` true.
2. Create one 50K event with 2 of your own wallets. Pay, race. After it settles, its timeline
   (`/api/events?ops=log&id=<event id>`) must show `payout-verified`.
3. Create one more and let it cancel (min players not met). Its timeline must show `refunds-verified`.
4. Health again: `escrowCoversPools: true`. Then announce.

## Watching it (logging and money checks)

The server checks the money itself and says so:

- **Every payout** is checked against the settle receipt: each winner got exactly their share (50/30/20, unfilled
  shares and dust to 1st), the token really moved, and the pool is empty afterwards → `payout-verified`, or
  `payout-mismatch-alarm`.
- **Every pushed refund** is checked the same way: each player got exactly their fee back → `refunds-verified`, or
  `refund-mismatch-alarm`.
- **Escrow:** the contract's $DEGENZ balance must cover the sum of every event's pool (the contract lowers a pool
  on each payout and refund). Checked by the health page → `escrowCoversPools`, and `escrow-mismatch-alarm` if not.

Where to look:

| What | Where |
|---|---|
| Overall state | `/api/events?ops=health` (cached 30 s): config, roles, pause, caps, signer match, escrow vs pools, relayer gas, sweep queue, last sweep, recent alarms, node cooldowns |
| One event, step by step | `/api/events?ops=log&id=<event id>`: created, attempts, reports (verified, rejected, duplicate), settle decision with the signed ranking and times, every tx sent and confirmed, payout or refund audit, kart mint |
| Everything recent | `/api/events?ops=log` (last 1000 steps) |
| Vercel logs | lines start `{"ev":"kart"`; problems have `"level":"alarm"`. Alert on `"level":"alarm"` (Vercel → Logs) |

Only public facts are logged (wallets, amounts, tx hashes, times); node URLs are cut to their host, and keys never
reach the logger.

- **Relayer gas:** `checks.relayerGasOk` turns false below 5 STRK. Every create, settle, cancel, refund push and kart
  mint costs it gas.
- **An event that was never settled:** after 7 days from its start the contract only refunds. The sweep then pushes
  the refunds itself (v3). If a push fails (one recipient's transfer reverts the whole `refund_many` batch), each
  player can still press *Claim* under "Mine" (`claim_refund`).
- **Ownership:** the contract exposes OpenZeppelin's `renounce_ownership`. Never call it: with no owner nobody can
  unpause, rotate the signer or change caps (funds stay safe through expiry and refunds).

## Kill switch

1. **Instant, onchain:** `node tools/kart-admin.js pause --yes` (uses the relayer, which is the operator). The
   owner can also call `pause()` from their wallet. This stops new events, joins and settles. Cancel and refunds
   keep working. An event that stays paused past 7 days becomes refundable, so a pause can't lock funds.
2. **Site:** set Vercel `KART_PAID=off` and redeploy. This removes the fee picker and pay buttons. Running events
   still settle or refund, and "Mine" (with refund buttons) stays reachable.
3. **Resume:** the owner calls `unpause()`; then remove `KART_PAID`.

`node tools/kart-admin.js status` shows the owner, operator, signer, pause state, caps and open events.
`owner-calls` lists the owner-only calls to send from the owner wallet through Voyager's *Write contract* tab.

## If a key leaks

| Key | What it allows | What to do |
|---|---|---|
| **Relayer / operator** | Create events within the caps, cancel open events (players get refunds), pause. It can't take funds. | Owner: `pause()`, `set_operator(new)`. Rotate the Vercel env. |
| **Result signer** | Sign a fake ranking among joined players for open events, up to the pool cap each. | Pause at once, then owner: `set_result_signer(new)`. Cancel open events. |
| **HMAC** | Forge attempt tokens and tickets. It can't forge replayed times. | Rotate `KART_RESULT_KEY`. |
| **Owner** | Rotate the signer to its own key, then join open events and rank itself first, up to the caps. Also raise the caps. | This is why the owner is a hardware wallet or a multisig. |
