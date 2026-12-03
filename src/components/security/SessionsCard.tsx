import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { MonitorSmartphone, LogOut } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { toUserFacingError } from "@/utils/userFacingError";
import { recordSecurityEvent } from "@/lib/securityEvents";

interface SessionRow {
  id: string;
  session_token: string;
  device_info: { userAgent?: string; platform?: string } | null;
  ip_address: string | null;
  created_at: string;
  last_activity: string;
}

function deviceLabel(ua?: string): string {
  if (!ua) return "Unknown device";
  if (/Android/i.test(ua)) return "Android device";
  if (/iPhone|iPad/i.test(ua)) return "Apple device";
  if (/Windows/i.test(ua)) return "Windows computer";
  if (/Macintosh/i.test(ua)) return "Mac computer";
  if (/Linux/i.test(ua)) return "Linux computer";
  return "Web browser";
}

/**
 * Sessions & devices (benchmark hardening, 2026-12-03): lists the
 * account's tracked sessions from user_sessions and revokes the
 * others for real — GoTrue sign-out with scope "others" kills the
 * other refresh tokens, and their tracking rows are removed.
 */
export const SessionsCard = () => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [currentToken, setCurrentToken] = useState<string | null>(null);

  const sessions = useQuery({
    queryKey: ["user-sessions", user?.id],
    queryFn: async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      setCurrentToken(sessionData.session?.access_token ?? null);
      const { data, error } = await supabase
        .from("user_sessions")
        .select("id, session_token, device_info, ip_address, created_at, last_activity")
        .eq("user_id", user!.id)
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      return data as SessionRow[];
    },
    enabled: !!user,
  });

  const revokeOthers = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.auth.signOut({ scope: "others" });
      if (error) throw error;
      if (currentToken) {
        await supabase
          .from("user_sessions")
          .delete()
          .eq("user_id", user!.id)
          .neq("session_token", currentToken);
      }
      await recordSecurityEvent("sessions_revoked");
    },
    onSuccess: () => {
      toast.success("All other devices have been signed out.");
      queryClient.invalidateQueries({ queryKey: ["user-sessions"] });
    },
    onError: (e: Error) => toast.error(toUserFacingError(e)),
  });

  const rows = sessions.data ?? [];
  const others = rows.filter((r) => r.session_token !== currentToken);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MonitorSmartphone className="h-5 w-5 text-primary" />
          Sessions &amp; Devices
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          These are the devices signed in to your account. If you see one you
          do not recognise, sign out every other device and change your
          password.
        </p>
        <div className="space-y-2">
          {sessions.isLoading && (
            <p className="text-sm text-muted-foreground">Loading sessions…</p>
          )}
          {rows.length === 0 && !sessions.isLoading && (
            <p className="text-sm text-muted-foreground">No sessions recorded yet.</p>
          )}
          {rows.map((row) => {
            const isCurrent = row.session_token === currentToken;
            return (
              <div
                key={row.id}
                className="flex items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {deviceLabel(row.device_info?.userAgent)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {row.ip_address ? `${row.ip_address} · ` : ""}
                    signed in {new Date(row.created_at).toLocaleString()} · last
                    active {new Date(row.last_activity).toLocaleString()}
                  </p>
                </div>
                {isCurrent && <Badge variant="secondary">This device</Badge>}
              </div>
            );
          })}
        </div>
        <Button
          variant="outline"
          onClick={() => revokeOthers.mutate()}
          disabled={revokeOthers.isPending || others.length === 0}
        >
          <LogOut className="h-4 w-4 mr-2" />
          Sign out all other devices
        </Button>
      </CardContent>
    </Card>
  );
};
