import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { KeyRound } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { toUserFacingError } from "@/utils/userFacingError";
import { validateAntiPhishingCode } from "@/lib/sendSafety";

/**
 * Personal anti-phishing code (benchmark hardening, 2026-12-03).
 * Stored in the owner-only user_security_settings table — never on
 * the profile, which other accounts can read. Once set, the code is
 * included in the security notifications we generate for the user,
 * so a message without it did not come from us.
 */
export const AntiPhishingCard = () => {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [code, setCode] = useState("");
  const [touched, setTouched] = useState(false);

  const settings = useQuery({
    queryKey: ["security-settings", user?.id],
    queryFn: async () => {
      const { data } = await (supabase as any)
        .from("user_security_settings")
        .select("anti_phishing_code")
        .eq("user_id", user!.id)
        .maybeSingle();
      return data as { anti_phishing_code: string | null } | null;
    },
    enabled: !!user,
  });

  useEffect(() => {
    if (!touched && settings.data) {
      setCode(settings.data.anti_phishing_code ?? "");
    }
  }, [settings.data, touched]);

  const save = useMutation({
    mutationFn: async () => {
      const { error } = await (supabase as any).rpc("set_anti_phishing_code", {
        p_code: code.trim(),
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success(
        code.trim()
          ? "Anti-phishing code saved."
          : "Anti-phishing code removed.",
      );
      queryClient.invalidateQueries({ queryKey: ["security-settings"] });
    },
    onError: (e: Error) => toast.error(toUserFacingError(e)),
  });

  const validationError = validateAntiPhishingCode(code);
  const current = settings.data?.anti_phishing_code ?? null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5 text-primary" />
          Anti-Phishing Code
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Pick a short code only you know. We include it in the security
          notifications we send you in the app — so if a message claims to be
          from BMaGlass Pay but does not show your code, it did not come from
          us. We will never ask you to tell anyone this code.
        </p>
        <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
          <div className="grid gap-1.5">
            <Label htmlFor="anti-phishing-code">Your code</Label>
            <Input
              id="anti-phishing-code"
              placeholder="e.g. Zambezi-42"
              value={code}
              maxLength={20}
              onChange={(e) => {
                setTouched(true);
                setCode(e.target.value);
              }}
            />
            {validationError && (
              <p className="text-xs text-destructive">{validationError}</p>
            )}
            {!current && !code && (
              <p className="text-xs text-muted-foreground">Not set yet.</p>
            )}
          </div>
          <div className="flex items-end gap-2">
            <Button
              onClick={() => save.mutate()}
              disabled={save.isPending || !!validationError}
            >
              Save code
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
};
