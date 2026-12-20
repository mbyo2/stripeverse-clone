import { useEffect, useMemo, useState } from "react";
import {
  useAccount,
  useBalance,
  useChainId,
  useReadContracts,
  useSwitchChain,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";
import { erc20Abi, isAddress } from "viem";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { NATIVE_SYMBOLS } from "@/lib/web3/wagmiConfig";
import {
  USDT_TOKENS,
  formatTokenAmount,
  parseTokenAmount,
  usdtApproxUsd,
  usdtTokenForChain,
} from "@/lib/web3/usdt";
import { toUserFacingError } from "@/utils/userFacingError";
import { AlertTriangle, Check, Copy, ExternalLink, Loader2, RefreshCw, Send } from "lucide-react";

/**
 * Non-custodial USDT across EVM chains for the connected external wallet.
 * Balances come from public RPCs; a send is an ERC-20 transfer the user
 * signs in their own wallet — BMaGlass Pay never holds the funds or keys.
 */
export const UsdtWalletCard = () => {
  const { address, isConnected } = useAccount();
  const activeChainId = useChainId();
  const { switchChainAsync, isPending: switching } = useSwitchChain();

  const [selectedChainId, setSelectedChainId] = useState<number>(
    usdtTokenForChain(activeChainId)?.chainId ?? USDT_TOKENS[1].chainId, // Base default
  );
  const token = usdtTokenForChain(selectedChainId) ?? USDT_TOKENS[0];

  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Chain the in-flight/last transfer was sent on — receipt + explorer
  // stay pinned to it even if the user then selects another network.
  const [sentChainId, setSentChainId] = useState<number | null>(null);

  // One balanceOf per chain, each pinned to its own chain's public RPC.
  const balances = useReadContracts({
    contracts: USDT_TOKENS.map((t) => ({
      address: t.contract,
      abi: erc20Abi,
      functionName: "balanceOf" as const,
      args: address ? [address] : undefined,
      chainId: t.chainId,
    })),
    query: { enabled: isConnected && !!address },
  });

  const rows = useMemo(
    () =>
      USDT_TOKENS.map((t, i) => {
        const result = balances.data?.[i];
        const raw =
          result?.status === "success" && typeof result.result === "bigint"
            ? result.result
            : null;
        return { token: t, raw, failed: result?.status === "failure" };
      }),
    [balances.data],
  );

  const totalUsd = rows.reduce(
    (sum, r) => (r.raw !== null ? sum + usdtApproxUsd(r.raw, r.token.decimals) : sum),
    0,
  );
  const anyLoaded = rows.some((r) => r.raw !== null);
  const loadedCount = rows.filter((r) => r.raw !== null).length;
  const partialTotal = anyLoaded && loadedCount < rows.length;
  const selectedRow = rows.find((r) => r.token.chainId === selectedChainId);

  // Native balance on the selected chain — a send needs it for gas.
  const { data: native } = useBalance({
    address,
    chainId: selectedChainId,
    query: { enabled: isConnected && !!address },
  });
  const nativeSymbol = NATIVE_SYMBOLS[selectedChainId] ?? "native token";
  const noGas = native !== undefined && native.value === 0n;

  const {
    writeContractAsync,
    data: txHash,
    isPending: signing,
    reset: resetWrite,
  } = useWriteContract();
  const receipt = useWaitForTransactionReceipt({
    hash: txHash,
    chainId: sentChainId ?? selectedChainId,
    query: { enabled: !!txHash },
  });

  // receipt.isSuccess only means the receipt was FETCHED — a reverted
  // transfer also produces a receipt (status: "reverted"). Branch on
  // the receipt status itself, never on fetch success.
  const receiptStatus = receipt.data?.status;
  useEffect(() => {
    if (!txHash || !receiptStatus) return;
    if (receiptStatus === "success") {
      toast.success("USDT transfer confirmed on-chain.");
      setAmount("");
      setRecipient("");
      setConfirming(false);
      balances.refetch();
    } else {
      // Reverted on-chain (e.g. issuer freeze, execution out-of-gas):
      // say so plainly and PRESERVE the form so the user can retry.
      toast.error(
        "USDT transfer reverted on-chain — no USDT moved. Check the explorer link, then try again.",
      );
      setConfirming(false);
      balances.refetch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receiptStatus, txHash]);

  const copyAddress = async () => {
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copy failed — select the address and copy it manually.");
    }
  };

  const validateSend = (): { to: `0x${string}`; baseUnits: bigint } | null => {
    const to = recipient.trim();
    if (!isAddress(to)) {
      setFormError("Recipient must be a valid EVM address (0x…). Tron (T…) addresses cannot receive on this chain.");
      return null;
    }
    if (address && to.toLowerCase() === address.toLowerCase()) {
      setFormError("Recipient is your own connected address — that would send USDT to yourself.");
      return null;
    }
    const parsed = parseTokenAmount(amount, token.decimals);
    if (parsed.ok === false) {
      setFormError(parsed.error);
      return null;
    }
    if (!selectedRow || selectedRow.raw === null) {
      setFormError(`Your ${token.chainLabel} USDT balance could not be read, so this send cannot be checked. Refresh and try again — nothing was sent.`);
      return null;
    }
    if (noGas) {
      setFormError(`You hold no ${nativeSymbol} on ${token.chainLabel} for the network fee, so this transfer cannot be sent yet.`);
      return null;
    }
    if (parsed.baseUnits > selectedRow.raw) {
      setFormError(
        `Amount exceeds your ${token.chainLabel} USDT balance (${formatTokenAmount(selectedRow.raw, token.decimals)} USDT).`,
      );
      return null;
    }
    setFormError(null);
    return { to, baseUnits: parsed.baseUnits };
  };

  const onReview = () => {
    if (validateSend()) setConfirming(true);
  };

  const onSend = async () => {
    const valid = validateSend();
    if (!valid) {
      setConfirming(false);
      return;
    }
    try {
      resetWrite();
      setSentChainId(selectedChainId);
      if (activeChainId !== selectedChainId) {
        await switchChainAsync({ chainId: selectedChainId });
      }
      await writeContractAsync({
        address: token.contract,
        abi: erc20Abi,
        functionName: "transfer",
        args: [valid.to, valid.baseUnits],
        chainId: selectedChainId,
        // wagmi resolves the signing account/chain from the connector;
        // these satisfy viem's parameter types (config chains are `as any`).
        account: address,
        chain: undefined,
      });
      toast.info("Transfer submitted — waiting for on-chain confirmation.");
    } catch (err) {
      // Includes the user rejecting in their wallet: nothing was sent.
      setConfirming(false);
      toast.error(toUserFacingError(err));
    }
  };

  if (!isConnected || !address) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>USDT (USD) — your wallet, every chain</CardTitle>
          <CardDescription>
            Connect an external wallet above to see your USDT balances on Ethereum, Base,
            Polygon, Arbitrum and BNB Smart Chain, receive to your own address, and send —
            signed by your wallet. BMaGlass Pay never holds these funds.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const busy = signing || switching || receipt.isLoading;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>USDT (USD) — your wallet, every chain</CardTitle>
            <CardDescription>
              Non-custodial: balances read from public RPCs, sends signed by your connected
              wallet. USDT targets 1 USD, so the USD figure is approximate.
            </CardDescription>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => balances.refetch()}
            disabled={balances.isFetching}
          >
            {balances.isFetching ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-3.5 w-3.5" />
            )}
            Refresh
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Total USDT across chains{partialTotal ? ` (partial — ${loadedCount} of ${rows.length} chains loaded)` : ""}
          </p>
          <p className="text-3xl font-semibold tabular-nums">
            {anyLoaded
              ? `≈ $${totalUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : "—"}
          </p>
        </div>

        <ul className="divide-y divide-border rounded-lg border">
          {rows.map(({ token: t, raw, failed }) => (
            <li key={t.chainId}>
              <button
                type="button"
                onClick={() => {
                  setSelectedChainId(t.chainId);
                  setConfirming(false);
                  setFormError(null);
                }}
                className={`flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 ${
                  t.chainId === selectedChainId ? "bg-muted/70" : ""
                }`}
                aria-pressed={t.chainId === selectedChainId}
              >
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2 font-medium">
                    {t.chainLabel}
                    {t.chainId === selectedChainId && <Badge variant="secondary">selected</Badge>}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {t.deployment} · {t.contract.slice(0, 8)}…{t.contract.slice(-6)}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block font-mono tabular-nums">
                    {raw !== null
                      ? `${formatTokenAmount(raw, t.decimals)} USDT`
                      : failed
                        ? "unavailable"
                        : "…"}
                  </span>
                  {raw !== null && (
                    <span className="block text-xs text-muted-foreground tabular-nums">
                      ≈ $
                      {usdtApproxUsd(raw, t.decimals).toLocaleString(undefined, {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {rows.some((r) => r.failed) && (
          <p className="text-xs text-muted-foreground">
            A chain marked “unavailable” means its public RPC did not answer — your funds are
            unaffected; refresh to retry. It is never shown as a zero balance.
          </p>
        )}

        <div className="grid gap-6 md:grid-cols-2">
          {/* Receive */}
          <div className="space-y-3">
            <h3 className="font-medium">Receive USDT on {token.chainLabel}</h3>
            <div className="flex justify-center rounded-lg bg-white p-4">
              <QRCodeSVG value={address} size={168} />
            </div>
            <p className="break-all font-mono text-xs">{address}</p>
            <Button type="button" size="sm" variant="outline" onClick={copyAddress}>
              {copied ? <Check className="mr-1 h-3.5 w-3.5" /> : <Copy className="mr-1 h-3.5 w-3.5" />}
              {copied ? "Copied" : "Copy address"}
            </Button>
            <div className="flex items-start gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-xs">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
              <span>
                Send only <strong>{token.chainLabel}</strong> USDT ({token.deployment}, contract{" "}
                <span className="break-all font-mono">{token.contract}</span>) to this address.
                USDT sent on the wrong network may be unrecoverable. The same address works on
                every EVM chain above — the network the sender chooses decides where it lands.
              </span>
            </div>
          </div>

          {/* Send */}
          <div className="space-y-3">
            <h3 className="font-medium">Send USDT</h3>
            <div className="space-y-2">
              <Label htmlFor="usdt-chain">Network</Label>
              <Select
                value={String(selectedChainId)}
                onValueChange={(v) => {
                  setSelectedChainId(Number(v));
                  setConfirming(false);
                  setFormError(null);
                }}
              >
                <SelectTrigger id="usdt-chain">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {USDT_TOKENS.map((t) => (
                    <SelectItem key={t.chainId} value={String(t.chainId)}>
                      {t.chainLabel}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Balance:{" "}
                {selectedRow?.raw !== null && selectedRow?.raw !== undefined
                  ? `${formatTokenAmount(selectedRow.raw, token.decimals)} USDT`
                  : "unavailable"}
                {native && ` · Gas: ${Number(native.formatted).toFixed(6)} ${nativeSymbol}`}
              </p>
              {noGas && (
                <p className="text-xs text-destructive">
                  You hold no {nativeSymbol} on {token.chainLabel}, so your wallet cannot pay
                  the network fee for this transfer. Add a small amount of {nativeSymbol} first.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="usdt-recipient">Recipient address</Label>
              <Input
                id="usdt-recipient"
                value={recipient}
                onChange={(e) => {
                  setRecipient(e.target.value);
                  setConfirming(false);
                }}
                placeholder="0x…"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="usdt-amount">Amount (USDT)</Label>
              <div className="flex gap-2">
                <Input
                  id="usdt-amount"
                  value={amount}
                  onChange={(e) => {
                    setAmount(e.target.value);
                    setConfirming(false);
                  }}
                  placeholder="0.00"
                  inputMode="decimal"
                  autoComplete="off"
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={!selectedRow?.raw}
                  onClick={() => {
                    if (selectedRow?.raw) {
                      // Exact string from base units — never a float round-trip.
                      const scale = 10n ** BigInt(token.decimals);
                      const whole = selectedRow.raw / scale;
                      const frac = (selectedRow.raw % scale)
                        .toString()
                        .padStart(token.decimals, "0")
                        .replace(/0+$/, "");
                      setAmount(frac ? `${whole}.${frac}` : whole.toString());
                      setConfirming(false);
                    }
                  }}
                >
                  Max
                </Button>
              </div>
            </div>
            {formError && <p className="text-sm text-destructive">{formError}</p>}

            {!confirming ? (
              <Button type="button" className="w-full" onClick={onReview} disabled={busy}>
                <Send className="mr-2 h-4 w-4" /> Review send
              </Button>
            ) : (
              <div className="space-y-3 rounded-lg border p-3 text-sm">
                <p>
                  Send <strong>{amount} USDT</strong> on <strong>{token.chainLabel}</strong> to{" "}
                  <span className="break-all font-mono text-xs">{recipient.trim()}</span>?
                </p>
                <p className="text-xs text-muted-foreground">
                  Your wallet will ask you to sign and shows the network fee before you confirm.
                  BMaGlass Pay cannot reverse, hold, or recover this transfer.
                  {activeChainId !== selectedChainId &&
                    ` Your wallet will first switch to ${token.chainLabel}.`}
                </p>
                <div className="flex gap-2">
                  <Button type="button" className="flex-1" onClick={onSend} disabled={busy}>
                    {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {switching
                      ? "Switching network…"
                      : signing
                        ? "Waiting for your signature…"
                        : receipt.isLoading
                          ? "Confirming on-chain…"
                          : "Sign & send in my wallet"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setConfirming(false)}
                    disabled={busy}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}

            {txHash && (
              <p className="text-sm">
                Transaction:{" "}
                <a
                  className="inline-flex items-center gap-1 font-mono text-xs underline"
                  href={`${(usdtTokenForChain(sentChainId ?? selectedChainId) ?? token).explorerTxBase}${txHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {txHash.slice(0, 10)}…{txHash.slice(-8)}
                  <ExternalLink className="h-3 w-3" />
                </a>{" "}
                {receiptStatus === "success"
                  ? "— confirmed."
                  : receiptStatus === "reverted"
                    ? "— reverted on-chain; no USDT moved."
                    : receipt.isError
                    ? "— confirmation could not be read here; check the explorer link."
                    : "— pending confirmation."}
              </p>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
};
