-- 20261291 — Rotating deposit-scan cursor (world-release fix wave B,
-- audit 03-bitcoin D3).
--
-- check_deposits used to scan only the FIRST 2,000 rows of
-- btc_address_assignments (created_at order, LIMIT 2000): user
-- #2,001's deposit address was never scanned and their deposits
-- never credited. The scan now rotates: each run covers a
-- budget-sized window in derivation_index order starting after this
-- cursor, wrapping to the beginning at the end (nextDepositScanCursor
-- in _shared/btc-core.ts). -1 = start from the beginning.
--
-- Additive only. platform_settings is the existing singleton
-- (id boolean = true); no new table, so no new GRANTs — writes stay
-- service_role-only under the existing policies. Deploy this
-- migration BEFORE the updated btc-onchain function; the function
-- tolerates a missing column (cursor reads as -1, persist fails
-- soft) so the reverse order degrades to the old first-window scan
-- rather than breaking deposits.

ALTER TABLE public.platform_settings
  ADD COLUMN IF NOT EXISTS btc_deposit_scan_cursor bigint NOT NULL DEFAULT -1;

COMMENT ON COLUMN public.platform_settings.btc_deposit_scan_cursor IS
  'Rotating check_deposits cursor: last btc_address_assignments.derivation_index scanned; -1 = restart from the beginning.';
