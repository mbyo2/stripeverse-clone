/**
 * WalletConnect QR availability (audit 03-bitcoin D4).
 *
 * QR pairing needs a real Reown project ID at build time
 * (VITE_WALLETCONNECT_PROJECT_ID). When it is unset or still a
 * placeholder, the QR option must not be offered and users must
 * never see developer copy (env-var names, placeholder strings) —
 * browser-extension and Coinbase connectors keep working without it.
 */

/** Pure: is this build-time value a usable Reown project ID? */
export function isWalletConnectProjectIdUsable(
  projectId: string | undefined | null,
): boolean {
  if (!projectId) return false;
  const v = projectId.trim();
  if (v.length < 16) return false;
  if (/replace|placeholder|your[_-]?project|example/i.test(v)) return false;
  return true;
}

/** User-facing copy when QR pairing is not available in this build. */
export const WALLET_QR_COMING_SOON_MESSAGE =
  "Mobile QR connect is coming soon — for now, connect with a browser wallet extension or Coinbase Wallet.";
