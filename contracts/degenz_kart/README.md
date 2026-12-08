# Degenz Kart contracts (phase 0)

Phase 0 of `docs/onchain-time-trials-plan.md`: money and ownership onchain, no physics change. Cairo 2.11.4,
OpenZeppelin 2.0.0 (same pins as `contracts/degenz_badges`).

**v3 compiles and passes all tests in the `cairo` GitHub Action (2026-12-08). v2 runs on Sepolia; v3 is not deployed
anywhere yet.** For deploys use `tools/kart-mainnet-deploy.js` (`--network sepolia` or `mainnet`), not the older v2 steps at
the end of this file.

## DegenzTournaments (`src/tournaments.cairo`)

> **v3 (2026-12-08):** built and tested by the `cairo` GitHub Action (Smart App Control blocks scarb on the dev
> machine). v3 adds roles, caps and a kill switch, for mainnet. The v2 table below describes the older contract.
>
> - **Constructor:** `(owner, operator, result_signer, token, max_fee, max_pool)`.
> - **owner** (your safe wallet): `set_result_signer`, `set_operator`, `set_token_cap`, `unpause`, plus everything
>   the operator can do.
> - **operator** (the site relayer): `create_event`, `cancel`, `pause`.
> - **Caps:** only allowed tokens; entry fee ≤ `max_fee`; fee × max players ≤ `max_pool`; at most 64 players.
> - **Pause:** stops `create_event`, `join` and `settle`. `cancel`, `claim_refund` and `refund_many` keep working,
>   and expiry still applies.
> - **`refund_many(event_id, players)`:** anyone can call it after a cancel or expiry. Each listed player who paid
>   gets their own fee back.
> - **Procedure:** mainnet steps are in `docs/kart-mainnet-runbook.md`. Sepolia still runs v2
>   (`tools/kart-sepolia.json`).

Entry fees in an ERC-20 ($DEGENZ, or a test token on Sepolia) held in escrow, paid out on a signed result.

| Call | Who | What |
|---|---|---|
| `create_event(token, entry_fee, max_players, start_time)` | owner | opens an event, returns its id |
| `join(event_id)` | player | before `start_time`; pulls `entry_fee` with `transfer_from` (approve first) |
| `settle(event_id, ranking, r, s)` | anyone | after start, within 7 days; pays at once |
| `cancel(event_id)` | owner | open events only; players then `claim_refund` |
| `claim_refund(event_id)` | player | after a cancel, or if nobody settled within 7 days of the start |
| `set_result_signer(public_key)` | owner | replaces the result key |

- **Payout:** 1st 50%, 2nd 30%, 3rd 20%. With fewer than 3 finishers, the unfilled shares go to 1st
  (2 finishers: 70/30; 1 finisher: 100%). Rounding dust goes to 1st. No rake.
- **Settle accepts** a ranking only if it is signed by the result key, every ranked wallet joined that
  event, and no wallet appears twice. Players who didn't finish are left out of the ranking.
- **The result key** signs `poseidon(TAG, chain id, contract, event id, n, ranking...)` with Starknet ECDSA
  (`src/result_hash.cairo`, `tools/kart-result-sign.js`). Tied to one contract, one chain and one event.
  It holds no funds and can't move any. If it leaks, someone could settle open events with a fake ranking,
  but only among players who joined. Rotate it with `set_result_signer`, and keep pools small at first.
- **No admin withdraw.** Tokens leave the contract only through `settle` or `claim_refund`.
- No challenge window (your decision): a valid signed result pays immediately.

## DegenzKarts (`src/karts.cairo`)

ERC-721 "Degenz Karts" (DGZK). Earned, not sold: only the `minter` address can mint, at no price.

- `mint(to, kart_type, cosmetic)` (minter), `stats(token_id)` → type, spd, acc, hnd (1–10), cosmetic id.
- Starting types: degenz 7/7/7, slay 9/5/6, brother 6/9/7, launchy 10/6/4, schizodio 6/7/9, alf 7/8/8.
- The owner can add new types but never change an existing one, and can rotate the minter and the
  metadata base URI.
- **Stats are for casual modes and display only.** Ranked races and tournaments give everyone the same
  kart, so a tradable NFT never buys an advantage.

## Test and build

```bash
cd contracts/degenz_kart && scarb test && scarb build
node tools/kart-result-sign.js --selftest     # same hash and signature as the Cairo test vector
```

Tests use Scarb's built-in runner (`cairo_test`), not snforge, and sign results inside Cairo with a public
test key.

## Sepolia test deployment (2026-11-06)

- DegenzTournaments `0x635901785dc1f800b29a068f4adea2c70efe75580b0a783efdd172e0753aab1`
- DegenzKarts `0x143d67f39b9fc1c2e6062af8e7585d3ea9b6abee1c63ce696e4ad156553136d`
- `node tools/kart-sepolia.js e2e --yes` passed: a 2-player 0.01 STRK tournament, signed settle, exact
  payout, and rejections for a double join, an early settle, a forged key, a swapped ranking, a double
  settle and a non-minter mint.
- Tools use starknet.js 11.3.0 from `tools/sn/` (`npm install` there), because current nodes (RPC 0.9+)
  reject the site's 6.24 transactions. Declaring is expensive (~18 + ~29 STRK real, and the wallet must
  hold the max fee), so declare with a tight fee cap.

## Deploy on Sepolia (v2, historical)

These steps are for the v2 constructor and fail against a v3 build. For v3 see `docs/kart-mainnet-runbook.md`.

1. `node tools/kart-result-sign.js --key` writes `KART_RESULT_KEY` to `.env` and prints the public key.
   Put the same private value in Vercel's environment variables later, for the server that signs results.
2. Use a throwaway deployer account with a little Sepolia STRK (like `BADGE_DEPLOYER_*` for the badges).
3. Build: `scarb build`. Then declare and deploy each class from
   `target/dev/degenz_kart_DegenzTournaments.contract_class.json` and
   `target/dev/degenz_kart_DegenzKarts.contract_class.json` (+ their `.compiled_contract_class.json`),
   for example with a copy of `tools/badge-deploy.js` pointed at these files, or with `sncast`:
   - DegenzTournaments constructor: `owner` (your safe wallet), `result_signer` (public key from step 1).
   - DegenzKarts constructor: `owner`, `minter` (the site's minting account), `base_uri`
     (e.g. `https://www.starknetdegenz.fun/api/kart/`).
4. Deploy or pick a test ERC-20 on Sepolia for entry fees, then `create_event` a small one, join from two
   wallets, and settle with
   `node tools/kart-result-sign.js --network sepolia --contract 0x... --event 1 --ranking 0xA,0xB`.
5. Mainnet only after that works, with your OK and your legal read on paid-entry pools.
