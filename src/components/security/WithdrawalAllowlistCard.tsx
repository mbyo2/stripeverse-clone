import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { ShieldCheck, Plus, Trash2, Clock } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { toUserFacingError } from "@/utils/userFacingError";
import { addressMaturity } from "@/lib/sendSafety";

interface AllowlistRow {
  id: string;
  address: string;
  label: string | null;
  active_from: string;
  created_at: string;
}

/**
 * Withdrawal allowlist (benchmark hardening, 2026-12-03; all rails
 * 2026-12-20, migration 20261292): when on, withdrawals on every
 * rail — on-chain Bitcoin, Lightning/LNURL, USDT, PayPal, bank —
 * can only go to destinations listed here, and a newly added
 * destination unlocks only after the safety waiting period.
 * Enforced server-side (authorize_send + BEFORE INSERT triggers on
 * each rail's table) — this card is only the controls.
 */
export const WithdrawalAllowlistCard = () => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");

  const settings = useQuery({
    queryKey: ["security-settings", user?.id],
    queryFn: async () => {
      const { data } = await (supabase as any)
        .from("user_security_settings")
        .select("allowlist_enabled")
        .eq("user_id", user!.id)
        .maybeSingle();
      return data as { allowlist_enabled: boolean } | null;
    },
    enabled: !!user,
  });

  const entries = useQuery({
    queryKey: ["withdrawal-allowlist", user?.id],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("withdrawal_allowlist")
        .select("id, address, label, active_from, created_at")
        .eq("user_id", user!.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data as AllowlistRow[];
    },
    enabled: !!user,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["withdrawal-allowlist"] });
    queryClient.invalidateQueries({ queryKey: ["security-settings"] });
  };

  const toggle = useMutation({
    mutationFn: async (enabled: boolean) => {
      const { data, error } = await (supabase as any).rpc("set_allowlist_enabled", {
        p_enabled: enabled,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: (_d, enabled) => {
      toast.success(
        enabled
          ? "Withdrawal allowlist is on. Withdrawals can only go to your listed destinations."
          : "Withdrawal allowlist is off.",
      );
      invalidate();
    },
    onError: (e: Error) => toast.error(toUserFacingError(e)),
  });

  const add = useMutation({
    mutationFn: async () => {
      const { data, error } = await (supabase as any).rpc("allowlist_add_address", {
        p_address: address.trim(),
        p_label: label.trim() || null,
      });
      if (error) throw error;
      return data as { active_from: string };
    },
    onSuccess: (data) => {
      toast.success(
        `Address added. For your safety it unlocks on ${new Date(data.active_from).toLocaleString()}.`,
      );
      setAddress("");
      setLabel("");
      invalidate();
    },
    onError: (e: Error) => toast.error(toUserFacingError(e)),
  });

  const remove = useMutation({
    mutationFn: async (addr: string) => {
      const { error } = await (supabase as any).rpc("allowlist_remove_address", {
        p_address: addr,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success("Address removed from your allowlist.");
      invalidate();
    },
    onError: (e: Error) => toast.error(toUserFacingError(e)),
  });

  const enabled = !!settings.data?.allowlist_enabled;
  const now = Date.now();

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" />
          Withdrawal Allowlist
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <p className="text-sm font-medium">Only send to destinations you trust</p>
            <p className="text-sm text-muted-foreground">
              When this is on, withdrawals on every rail — Bitcoin,
              Lightning, USDT, PayPal and bank — can only go to the
              destinations below: Bitcoin addresses, Lightning
              addresses, PayPal emails, and USDT destinations written
              per network as usdt:tron:T… or usdt:ethereum:0x… (one
              entry per network — an Ethereum entry never covers BNB
              Smart Chain, even though the address looks the same). A new destination unlocks 24
              hours after you add it — so if someone else ever got into
              your account, they could not add their own destination and
              withdraw to it straight away. Note: a one-off Lightning
              invoice has no stable destination to list, so with the
              allowlist on, pay Lightning addresses instead of raw
              invoices.
            </p>
          </div>
          <Switch
            checked={enabled}
            onCheckedChange={(v) => toggle.mutate(v)}
            disabled={toggle.isPending}
            aria-label="Toggle withdrawal allowlist"
          />
        </div>

        <div className="grid gap-2 sm:grid-cols-[1fr_180px_auto]">
          <div className="grid gap-1.5">
            <Label htmlFor="allowlist-address">Destination</Label>
            <Input
              id="allowlist-address"
              placeholder="bc1… / usdt:tron:T… / name@wallet.com"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="allowlist-label">Label (optional)</Label>
            <Input
              id="allowlist-label"
              placeholder="My cold wallet"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="flex items-end">
            <Button
              onClick={() => add.mutate()}
              disabled={add.isPending || address.trim().length < 10}
              className="w-full sm:w-auto"
            >
              <Plus className="h-4 w-4 mr-1" /> Add
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          {entries.isLoading && (
            <p className="text-sm text-muted-foreground">Loading your destinations…</p>
          )}
          {entries.data?.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No destinations yet. Add the wallets and accounts you withdraw to most.
            </p>
          )}
          {entries.data?.map((row) => {
            const m = addressMaturity(row.active_from, now);
            return (
              <div
                key={row.id}
                className="flex items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div className="min-w-0">
                  <p className="font-mono text-xs break-all">{row.address}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {row.label || "No label"} · added{" "}
                    {new Date(row.created_at).toLocaleDateString()}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {m.state === "cooling" ? (
                    <Badge variant="outline" className="gap-1">
                      <Clock className="h-3 w-3" /> Unlocks in ~{m.hoursLeft}h
                    </Badge>
                  ) : (
                    <Badge variant="secondary">Active</Badge>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => remove.mutate(row.address)}
                    disabled={remove.isPending}
                    aria-label={`Remove ${row.address}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
};
