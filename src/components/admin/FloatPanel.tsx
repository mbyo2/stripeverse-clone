// FloatPanel: per-rail platform float — admin reads, super_admin
// records top-ups/adjustments (role split: treasury is governance).
// Recording float does NOT move money; it records what the CEO has
// actually funded at each provider. Unconfigured/zero rails are
// shown honestly as unavailable — gates refuse on them.
import React, { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { useRoles } from "@/contexts/RoleContext";
import { supabase } from "@/integrations/supabase/client";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import {
  FLOAT_RAILS,
  formatFloatMinor,
  isLowFloat,
  parseFloatAmount,
  type FloatRail,
} from "@/utils/float";

interface FloatAccount {
  rail: string;
  currency: string;
  balance_minor: number;
  low_threshold_minor: number;
  configured: boolean;
  updated_at: string;
}

interface FloatEntry {
  id: string;
  rail: string;
  entry_type: string;
  delta_minor: number;
  balance_before_minor: number;
  balance_after_minor: number;
  reason: string;
  reference: string | null;
  created_at: string;
}

// float_* tables/RPCs land with migration 20261286; generated types
// refresh after it is applied (same pattern as utils/treasury.ts).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

export default function FloatPanel() {
  const { toast } = useToast();
  const { hasRole } = useRoles();
  const isSuperAdmin = hasRole("super_admin");

  const [accounts, setAccounts] = useState<FloatAccount[]>([]);
  const [entries, setEntries] = useState<FloatEntry[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [busy, setBusy] = useState(false);

  const [rail, setRail] = useState<FloatRail>("lenco_zmw");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [threshold, setThreshold] = useState("");

  const load = useCallback(async () => {
    setState("loading");
    const [acc, ent] = await Promise.all([
      db.from("float_accounts").select("*").order("rail"),
      db.from("float_entries").select("*").order("created_at", { ascending: false }).limit(50),
    ]);
    if (acc.error || ent.error) {
      setState("error");
      return;
    }
    setAccounts(acc.data ?? []);
    setEntries(ent.data ?? []);
    setState("ready");
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const lowRails = accounts.filter((a) =>
    isLowFloat({
      configured: a.configured,
      balanceMinor: a.balance_minor,
      lowThresholdMinor: a.low_threshold_minor,
    }),
  );
  const unconfigured = accounts.filter((a) => !a.configured || a.balance_minor <= 0);

  async function recordFloat() {
    const delta = parseFloatAmount(amount, rail);
    if (delta === null) {
      toast({ title: "Enter a valid non-zero amount", variant: "destructive" });
      return;
    }
    if (reason.trim().length < 3) {
      toast({ title: "A reason is required for every float change", variant: "destructive" });
      return;
    }
    setBusy(true);
    const { error } = await db.rpc("admin_record_float", {
      p_rail: rail,
      p_delta_minor: delta,
      p_reason: reason.trim(),
      p_reference: reference.trim() || null,
    });
    setBusy(false);
    if (error) {
      toast({ title: "Float not recorded", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Float recorded", description: "Audit entry written with before/after balances." });
    setAmount("");
    setReason("");
    setReference("");
    void load();
  }

  async function saveThreshold() {
    const parsed = threshold.trim() === "0" ? 0 : parseFloatAmount(threshold, rail);
    if (parsed === null || parsed < 0) {
      toast({ title: "Enter a threshold of zero or more", variant: "destructive" });
      return;
    }
    if (reason.trim().length < 3) {
      toast({ title: "A reason is required", variant: "destructive" });
      return;
    }
    setBusy(true);
    const { error } = await db.rpc("admin_set_float_threshold", {
      p_rail: rail,
      p_threshold_minor: parsed,
      p_reason: reason.trim(),
    });
    setBusy(false);
    if (error) {
      toast({ title: "Threshold not saved", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Low-float threshold saved" });
    setThreshold("");
    void load();
  }

  if (state === "loading") {
    return (
      <Card>
        <CardContent className="py-10 flex items-center justify-center gap-2 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" /> Loading float…
        </CardContent>
      </Card>
    );
  }
  if (state === "error") {
    return (
      <Card>
        <CardContent className="py-10 text-center space-y-4">
          <p className="text-muted-foreground">
            Float could not be loaded. If migration 20261286 has not been applied yet, this is
            expected — no float is assumed in the meantime.
          </p>
          <Button variant="outline" onClick={() => void load()}>
            <RefreshCw className="h-4 w-4 mr-2" /> Try again
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {(lowRails.length > 0 || unconfigured.length > 0) && (
        <div className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-4 flex gap-3">
          <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" />
          <div className="text-sm space-y-1">
            {lowRails.length > 0 && (
              <p>
                <strong>Low float:</strong>{" "}
                {lowRails.map((a) => a.rail).join(", ")} — at or below threshold. Top up before
                these rails refuse payments.
              </p>
            )}
            {unconfigured.length > 0 && (
              <p>
                <strong>Unavailable (unfunded):</strong>{" "}
                {unconfigured.map((a) => a.rail).join(", ")} — gates treat these as not
                configured and refuse honestly.
              </p>
            )}
          </div>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Float by rail</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Rail</TableHead>
                <TableHead>Balance</TableHead>
                <TableHead>Low threshold</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {FLOAT_RAILS.map((meta) => {
                const acc = accounts.find((a) => a.rail === meta.rail);
                const balance = acc?.balance_minor ?? 0;
                const low = acc
                  ? isLowFloat({
                      configured: acc.configured,
                      balanceMinor: balance,
                      lowThresholdMinor: acc.low_threshold_minor,
                    })
                  : false;
                return (
                  <TableRow key={meta.rail}>
                    <TableCell>
                      <div className="font-medium">{meta.label}</div>
                      <div className="text-xs text-muted-foreground">{meta.rail}</div>
                    </TableCell>
                    <TableCell>{formatFloatMinor(balance, meta.rail)}</TableCell>
                    <TableCell>
                      {acc && acc.low_threshold_minor > 0
                        ? formatFloatMinor(acc.low_threshold_minor, meta.rail)
                        : "—"}
                    </TableCell>
                    <TableCell>
                      {!acc?.configured || balance <= 0 ? (
                        <Badge variant="outline">Not funded</Badge>
                      ) : low ? (
                        <Badge variant="destructive">Low</Badge>
                      ) : (
                        <Badge>Funded</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {isSuperAdmin ? (
        <Card>
          <CardHeader>
            <CardTitle>Record float top-up / adjustment</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              This records float you have actually funded at the provider — it does not move
              money. Negative amount = adjustment down. Every change is audit-logged with
              before/after balances.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Select value={rail} onValueChange={(v) => setRail(v as FloatRail)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FLOAT_RAILS.map((meta) => (
                    <SelectItem key={meta.rail} value={meta.rail}>
                      {meta.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                inputMode="decimal"
                placeholder="Amount (major units; sats for BTC)"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              <Input
                placeholder="Reason (required)"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <Input
                placeholder="Reference (bank/provider ref, optional)"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
              />
              <Input
                inputMode="decimal"
                placeholder="Low-float threshold (0 clears)"
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void recordFloat()} disabled={busy}>
                {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Record float change
              </Button>
              <Button variant="outline" onClick={() => void saveThreshold()} disabled={busy}>
                Save threshold
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <p className="text-sm text-muted-foreground">
          Read-only: only the super admin can record float or set thresholds.
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Float history</CardTitle>
        </CardHeader>
        <CardContent>
          {entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No float entries yet. Every rail is unfunded until the super admin records a real
              top-up.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Rail</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Change</TableHead>
                  <TableHead>Before → After</TableHead>
                  <TableHead>Reason / reference</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="whitespace-nowrap">
                      {new Date(e.created_at).toLocaleString()}
                    </TableCell>
                    <TableCell>{e.rail}</TableCell>
                    <TableCell>{e.entry_type}</TableCell>
                    <TableCell>
                      {e.delta_minor > 0 ? "+" : ""}
                      {formatFloatMinor(e.delta_minor, e.rail)}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {formatFloatMinor(e.balance_before_minor, e.rail)} →{" "}
                      {formatFloatMinor(e.balance_after_minor, e.rail)}
                    </TableCell>
                    <TableCell>
                      {e.reason}
                      {e.reference ? ` (${e.reference})` : ""}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
