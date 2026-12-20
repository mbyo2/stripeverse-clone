# Custodial stablecoins (USDT now, USDC planned) — custody & watcher runbook

Status 2026-12-20: **built, disabled.** `usdt_config` deposits /
withdrawals / convert stay **false** until the CEO inputs below land
and the enablement checklist is signed off. Nothing in this document
or in migration `20261294` enables anything.

## Custody model (no private keys on the server, ever)

- Deposit addresses are derived **watch-only** from two account-level
  extended **public** keys held as edge-function secrets:
  - `USDT_EVM_XPUB` — `m/44'/60'/0'` (one address per user, reused on
    Ethereum / Base / Polygon / Arbitrum / BSC; the token contract
    differs per chain, the address does not)
  - `USDT_TRON_XPUB` — `m/44'/195'/0'` (Tron TRC-20)
  - User address = `0/<derivation_index>` below the account xpub.
- The server refuses `xprv`, garbage, and wrong-depth keys
  (`validateAccountXpub`): master or address-level keys read as
  `not_configured`, never as a shown address. Each address row stores
  the xpub fingerprint id, so rotating an xpub never orphans the
  sweep signer’s knowledge of which seed an address came from.
- The **seed stays offline with the CEO** (hardware wallet). Sweeps
  and hot-wallet withdrawals are signed there; the server only plans,
  records tx hashes, and verifies them on-chain before settling.
- Hot wallet: one EVM address (all EVM chains) + one Tron address,
  separate seed from the deposit seed, balance capped at
  `usdt_pools.hot_target_micro` + pending withdrawals. Excess moves
  to the cold address (`cold_wallet_address`); refill is a manual,
  logged cold→hot transfer. Hot compromise must never reach the
  deposit seed or the cold balance.
- Ledger is double-entry micro-USDT (`usdt_ledger_entries`); a
  credited deposit that later reorgs out raises a
  `usdt_watcher_alerts` row — **never an automatic debit**. The CEO
  decides (absorb, freeze, or claw back) with the alert as evidence.

## Watcher

`usdt-watcher` runs every 5 minutes (pg_cron, migration 20261284).

- Address lists are paginated — no user is silently unwatched.
- EVM: `eth_getLogs` Transfer scan, chunked topic sets, `removed=true`
  logs dropped, canonical block-hash check before credit, progressive
  backfill after outages (cursor advances only over scanned blocks).
- Tron: TronGrid TRC-20 history paginated by fingerprint; multiple
  transfers in one tx get deterministic log indexes (no collapse).
- Confirmations before credit (snapshotted per deposit; ≥$10k waits
  2×, ≥$100k waits 4×): Tron 19 (solidified), Ethereum 12, BSC 15,
  Polygon 128, Base 150, Arbitrum 400. L2 numbers are time proxies,
  not L1 finality — that residual risk is why large deposits wait
  longer and credited-reorg alerts exist.
- Idempotency: unique `(chain, asset, tx_hash, log_index)`, tx hash
  normalised lowercase; a replay describing a different
  owner/address/amount is refused loudly.
- Pool observation splits **hot** vs **unswept deposit** balances and
  records the hot wallet’s native gas balance. Withdrawal coverage
  (`_usdt_pool_available`) fails closed when the observation is older
  than 30 minutes.
- Withdrawal `confirm` verifies the broadcast tx on-chain first
  (EVM: exact contract/to/amount Transfer log; Tron: canonical tx).

## Sweeps & gas float

Deposit addresses accumulate funds until swept to hot. A sweep costs
native gas on that chain, paid from the gas float
(`stablecoin_gas_float`, reserved at plan time, settled at confirm):

1. Plan (`stablecoin_plan_sweep`, idempotency key per address/batch):
   refuses when the gas float cannot cover the estimate. Planner
   rule (`planSweeps`): sweep only when balance ≥ max($50 default
   threshold, 20× gas cost) — gas never eats >5% of a sweep; dust
   defers and aggregates, it is never stranded silently.
2. Fund gas to the deposit address if needed (EVM: native coin;
   Tron: TRX for energy/bandwidth, or delegate energy from hot).
3. CEO signer sends the token transfer deposit→hot from the offline
   seed at path `0/<derivation_index>`; record `broadcast` + tx hash.
4. Watcher/admin confirms on-chain; `confirm` settles actual gas and
   releases the unused reservation. `fail`/`cancel` release it all.

There is **no unsigned-transaction builder yet** — step 3 is manual
in the CEO wallet today. Building one (EVM + Tron) is the next
custody build item before volume; do not improvise signing on the
server to fill the gap.

## Asset / chain feasibility (Binance-like surface)

| Asset | Tron | Ethereum | BSC | Polygon | Base | Arbitrum | Solana |
|---|---|---|---|---|---|---|---|
| USDT | live-watch¹ | live-watch¹ | live-watch¹ (Binance-Peg, 18dp) | live-watch¹ (USDT0) | live-watch¹ (bridged) | live-watch¹ (USDT0) | **blocked** |
| USDC | **unsupported**² | planned³ | planned³ (Binance-Peg, 18dp) | planned³ | planned³ | planned³ | **blocked** |

¹ Code-complete, flags off until CEO inputs. ² Circle discontinued
USDC on Tron 2024-02-21 — never offer it. ³ Same deposit addresses
and XPUBs; needs the asset-aware watcher loop + per-asset pool
accounting (schema `asset` column landed in 20261294) before any UI
may offer USDC. Registry of record: `STABLECOIN_DEPLOYMENTS` in
`supabase/functions/_shared/usdt-core.ts` — status field is the
contract; UI must not render `planned`/`blocked` as available.

**Solana is blocked on custody design, not effort:** ed25519
(SLIP-0010) derivation is hardened-only, so there is no watch-only
xpub→per-user-address derivation. Options: (a) MPC/signing service
generating per-user keys, (b) one treasury token account + memo/
reference attribution per user, (c) skip Solana. CEO decision
required; mints pinned in the registry (USDT
`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, USDC
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, both 6dp).

Wrong-asset deposits (e.g. USDC sent to a USDT-labelled EVM address)
land at the same address and are recoverable by the seed holder, but
are **not credited** until USDC watching ships — support copy must
say so.

## Exact CEO inputs to enable (per chain)

Secrets (edge-function secrets only, entered by CEO, never in chat):
`USDT_EVM_XPUB`, `USDT_TRON_XPUB` (account-level xpubs above;
verify derived `0/0` address matches the wallet’s first receive
address before enabling), optional `TRONGRID_API_KEY`.

Addresses (admin panel): hot + cold address per family (EVM hot is
shared across the 5 EVM chains; Tron hot separate).

Float (stablecoin, hot wallet) + gas float (native, hot wallet).
Pilot minimums — withdrawals on a chain queue honestly
(`queued_pool`) beyond its float, so a small pilot is safe:

| Chain | USDT float (pilot / recommended) | Gas float | Why |
|---|---|---|---|
| Tron | $5,000 / $25,000 | 2,000 TRX | Main volume rail; ~13–27 TRX energy per TRC-20 send/sweep unstaked |
| Ethereum | $2,000 / $10,000 | 0.5 ETH | ERC-20 send ~65k gas; mainnet spikes |
| Base | $1,000 / $5,000 | 0.02 ETH | Cheap gas, same hot address |
| Arbitrum | $1,000 / $5,000 | 0.02 ETH | Cheap gas, same hot address |
| Polygon | $1,000 / $5,000 | 50 POL | Cheap gas |
| BSC | $1,000 / $5,000 | 0.2 BNB | Cheap gas; 18dp token |

Also before enabling: per-chain withdraw fee > 0 (admin panel),
`max_withdraw_micro` pilot cap set, sweep threshold / hot target
reviewed per chain, and a $1 test deposit + sweep + withdrawal
round-trip on Tron and one EVM chain with QA accounts, purged after.

USDC later needs **no new keys** — same XPUBs/addresses — only the
watcher asset loop, per-asset float (same table shape), and UI.
Solana needs the custody decision above plus ~2 SOL gas float if the
treasury+memo route is chosen.

## Enablement checklist (in order)

1. Apply migration 20261294; verify function `proacl` is
   `{postgres, service_role}` (REVOKE can no-op under a different
   grantor — check `has_function_privilege`, do not trust the DDL).
2. Deploy `usdt-watcher`, `usdt-deposit-address`, `usdt-admin`
   together (record-deposit RPC signature changed).
3. Set XPUB secrets; confirm admin overview shows both configured
   and derived `0/0` addresses match the CEO wallet.
4. Set hot/cold addresses, fees, caps; fund float + gas per table.
5. QA round-trip (deposit → credit → sweep → withdraw → confirm),
   purge QA to zero.
6. Flip `deposits_enabled`, then `withdrawals_enabled`, then
   `convert_enabled` — in that order, watching watcher lag/alerts.
