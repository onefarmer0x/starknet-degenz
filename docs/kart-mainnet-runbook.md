# Degenz Kart paid tournaments: mainnet runbook

Status: **prep only.** Nothing here has been deployed to mainnet. Every step that deploys, holds a key or moves
money is yours: you run it from your own machine and wallet.

## 0. Before anything: your calls

- **Legal.** Paid entry plus a prize pool is a skill contest in some places and gambling in others. A pool paid in
  the project's own token adds securities, money-transmission and KYC questions. Get counsel's sign-off first.
  Paid play stays on Sepolia until then.
- **Contract review.** v3 (`contracts/degenz_kart/src/tournaments.cairo`) has not been compiled yet: Windows Smart
  App Control blocks `scarb` on the dev machine. It must pass the `cairo` GitHub Action (step 1) before anything
  else, and ideally an outside review, since it holds player funds.
- **$DEGENZ.** Mainnet token `0x049092ff7929ee84fec51b8f1658cea5083d6c83dbc18d7b106d8c7d2389b100` (symbol
  DEGENZ, 18 decimals, 1,000,000,000 supply; checked onchain on 2026-12-08). It is a launchpad token. Before
  launch, check with one tiny real `approve + join` that `transfer_from` moves the exact amount.
  Read from its ABI on 2026-12-08: standard `transfer` / `transfer_from` / `approve` (both snake_case and camelCase,
  returning bool); no tax or blocklist entrypoints. It has launch limits (max wallet 2% = 20,000,000, max tx 2.2%).
  Its restriction window ended at block 16,480,693, long before now (about block 19,178,000). Even if the limits
  still applied, keep `KART_MAX_POOL` far below 20,000,000, which the caps below do.

## 1. Build and test the contract (CI)

1. Commit `contracts/degenz_kart/` and `.github/workflows/cairo.yml`, then push.
2. In GitHub → Actions → **cairo**, the `degenz_kart` job must pass `scarb test`. That covers the existing tests
   plus the v3 ones: operator role, caps, pause, `refund_many`.
3. Download the `degenz_kart-classes` artifact. Unzip it into `contracts/degenz_kart/target/dev/`.

## 2. Rehearse the v3 deploy on Sepolia

v2 has no pause, caps or `refund_many`, so it is still what runs on Sepolia. Deploy v3 there first, with
throwaway accounts:

```powershell
$env:DEPLOYER_ADDRESS="0x…"; $env:DEPLOYER_KEY="0x…"        # a Sepolia throwaway
$env:KART_OWNER="0x…"; $env:KART_OPERATOR="0x…"             # different accounts
$env:KART_SIGNER_PUBKEY="0x…"; $env:KART_MAX_FEE="10"; $env:KART_MAX_POOL="120"
node tools/kart-mainnet-deploy.js check --network sepolia
node tools/kart-mainnet-deploy.js deploy --network sepolia --yes
```

Use this script, not `tools/kart-sepolia.js deploy` or the README's older Sepolia steps: those pass the v2
2-argument constructor and fail against a v3 build.

Then point a local `.env` at it (`KART_TOURNAMENTS`, `KART_CONTRACT_V=3`) and run `node tools/kart-rehearsal.js`.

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
| `KART_RPC` | **required on mainnet** (the server stays off without it): a paid mainnet node (Alchemy, Infura, Blast). The public publicnode mainnet endpoint failed every call on 2026-12-08. |
| `KART_KARTS` | optional (kart NFTs) |
| `KART_PAID_CREATORS` | **required on mainnet**: comma-separated wallets allowed to create paid events (yours). The relayer pays gas for every create, settle and mint, so an open create button could drain it. Free events stay open to everyone. |
| `KART_PAID` | leave unset to run; `off` = kill switch |
| `CRON_SECRET` | protects the sweep endpoint. **Note:** `vercel.json` has no `crons` entry, so today the settle/refund sweep runs only when someone loads the events list or an event page. Before mainnet, add a Vercel cron (e.g. every 5 min) that calls the sweep, or settlements wait for the next visitor. |

- Leave **`KART_SIGNER_KEY` out of Preview and Development**: those keep using Sepolia.
- Once production points at mainnet, events made on the Sepolia contract are left alone. The server only touches
  events whose stored network and contract match the current ones, and old ones show as "other network".

## 6. First live event

1. Create one 50K event with 2 of your own wallets. Pay, race, and check the payout on Voyager.
2. Create one more and let it cancel (min players not met). Check that the refunds are pushed automatically.
3. Then announce.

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
