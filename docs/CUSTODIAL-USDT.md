# Custodial stablecoins (USDT + USDC EVM) — custody & watcher runbook

Status 2026-12-20: **built, disabled.** `usdt_config` deposits /
withdrawals / convert stay **false** until the CEO inputs below land
and the enablement checklist is signed off. Nothing in this document
or in migrations `20261294`/`20261299` enables anything. USDC
(EVM) watcher/withdraw loop + unsigned sweep queue landed in
`20261299` (stream B): `stable_config.usdc_deposits_enabled` /
`usdc_withdrawals_enabled` default **false**.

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

EVM sweeps and withdrawal payouts go through the **offline-sign
queue** (`stablecoin_sweeps`, migration 20261299; admin actions
`sweep_create/approve/build_unsigned/broadcast/settle/abandon` in
`usdt-admin`). The order is the security property:

1. **Create** (`stable_sweep_create`, super_admin): kind is
   `deposit_to_hot` | `hot_to_cold` | `cold_to_hot` | `withdrawal`.
   Route discipline is enforced in SQL: deposit sweeps land in the
   configured hot wallet only, `hot_to_cold` lands in cold only,
   withdrawals leave from hot and must match an approved withdrawal
   exactly. One live queue row per withdrawal. Planner rule
   (`planSweeps`): sweep only when balance ≥ max($50 default
   threshold, 20× gas cost) — gas never eats >5% of a sweep; dust
   defers and aggregates, it is never stranded silently.
2. **Approve** (`sweep_approve`): edge estimates gas live
   (`eth_estimateGas` + fee data + source native balance;
   `assessGas` refuses zero/absurd estimates, unknown balance, or a
   source that cannot pay worst-case gas). SQL reserves the estimate
   against a **fresh** (≤30 min) gas-float observation.
3. **Build unsigned** (`sweep_build_unsigned`): server builds the
   ERC-20 transfer tx (EIP-1559; BSC legacy EIP-155), attaches it
   fingerprint-bound (`extensions.digest` recomputed in SQL;
   24h expiry). A fresh deposit address holds no native gas — fund
   gas from hot first (manual CEO hot-wallet send), then build;
   the builder refuses until the source can pay gas.
4. **CEO signs offline** (hardware/air-gapped; deposit sweeps at
   `0/<derivation_index>` from the deposit seed, hot/cold moves from
   their own keys), broadcasts the signed tx, admin records the
   hash (`sweep_broadcast`; withdrawal rows move to `broadcast` in
   the same transaction).
5. **Settle** (`sweep_settle`): edge verifies the **exact** transfer
   (contract/from/to/base units) in the receipt before SQL settles
   gas and, for withdrawals, the ledger. `fail`/`cancel`/`expire`
   release the gas reservation; a broadcast withdrawal that fails
   on-chain refunds through the withdrawal fail path.

Tron is **not** in this queue (different signing format): Tron
withdrawals keep the manual CEO-signer + record-hash flow. The
legacy `stablecoin_plan_sweep` / unverified
`stablecoin_sweep_transition` broadcast/confirm paths are retired.

## Asset / chain feasibility (Binance-like surface)

| Asset | Tron | Ethereum | BSC | Polygon | Base | Arbitrum | Solana |
|---|---|---|---|---|---|---|---|
| USDT | live-watch¹ | live-watch¹ | live-watch¹ (Binance-Peg, 18dp) | live-watch¹ (USDT0) | live-watch¹ (bridged) | live-watch¹ (USDT0) | **blocked** |
| USDC | **unsupported**² | gated³ | gated³ (Binance-Peg, 18dp) | gated³ | gated³ | gated³ | **blocked** |

¹ Code-complete, flags off until CEO inputs. ² Circle discontinued
USDC on Tron 2024-02-21 — never offer it, never credit the legacy
contract. ³ Same deposit addresses and XPUBs; watcher loop,
per-asset pool/ledger/withdraw accounting landed in 20261299, flags
off — UI may offer USDC only after the enablement sequence below
may offer USDC. Registry of record: `STABLECOIN_DEPLOYMENTS` in
`supabase/functions/_shared/usdt-core.ts` — status field is the
contract; UI must not render `gated`/`blocked` as available.

**Solana is blocked on custody design, not effort:** ed25519
(SLIP-0010) derivation is hardened-only, so there is no watch-only
xpub→per-user-address derivation. Options: (a) MPC/signing service
generating per-user keys, (b) one treasury token account + memo/
reference attribution per user, (c) skip Solana. CEO decision
required; mints pinned in the registry (USDT
`Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, USDC
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, both 6dp).

USDC sent to a deposit address while `usdc_deposits_enabled` is
off is **not scanned or credited**; it sits at the address. Before
enabling, set the USDC scan cursor per chain
(`stable_set_watcher_cursor`) to a block before any such deposit
could have arrived — enabling then backfills progressively and
credits exactly once. Support copy must say deposits are credited
only for enabled asset/network pairs.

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

USDC needs **no new keys** — same XPUBs/addresses. Per chain it
needs its own hot/cold addresses + withdraw fee in
`stable_asset_pools` (admin `set_hot_wallet`/`set_cold_wallet`/
`set_fee` with `asset: "USDC"`), USDC float + gas, the scan cursor
set, then `usdc_deposits_enabled` / `usdc_withdrawals_enabled`
flipped via `update_config` with `ack_xpub_and_float: true`
(super_admin; edge preconditions re-check XPUB/pool readiness).
UI offering USDC is a separate frontend build.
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
