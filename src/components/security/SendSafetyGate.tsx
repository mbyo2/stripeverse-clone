import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { authorizeSend, type SendRail } from "@/lib/sendSafety";

/**
 * Shared send-safety gate for every money-out form (migration
 * 20261292): runs authorize_send before the send is attempted so the
 * user gets the specific, plain-language reason (allowlist,
 * cooling-off, authenticator step-up) instead of a failed send. The
 * server re-checks everything and a BEFORE INSERT trigger on the
 * rail's table is the hard backstop; this call is feedback + the
 * step-up authorization the trigger consumes.
 *
 * Usage: const gate = useSendSafetyGate();
 *   if (!(await gate.pass(destination, amountUnits, rail))) return;
 *   ...send...
 *   {gate.stepUpNeeded && <StepUpCodeField gate={gate} />}
 */
export function useSendSafetyGate() {
  const { toast } = useToast();
  const [stepUpCode, setStepUpCode] = useState("");
  const [stepUpNeeded, setStepUpNeeded] = useState(false);

  const pass = async (
    destination: string,
    amountUnits: number,
    rail: SendRail,
  ): Promise<boolean> => {
    const res = await authorizeSend(
      destination,
      amountUnits,
      stepUpCode.trim() || null,
      rail,
    );
    if (res.ok) {
      setStepUpNeeded(false);
      setStepUpCode("");
      return true;
    }
    if (res.code === "STEP_UP_REQUIRED") {
      setStepUpNeeded(true);
      toast({
        title: "One more check",
        description:
          res.message ??
          "Enter your authenticator code to confirm this withdrawal.",
      });
      return false;
    }
    toast({
      title: "Withdrawal stopped",
      description: res.message ?? "This withdrawal was stopped by a safety check.",
      variant: "destructive",
    });
    return false;
  };

  return { pass, stepUpNeeded, stepUpCode, setStepUpCode };
}

export type SendSafetyGate = ReturnType<typeof useSendSafetyGate>;

export function StepUpCodeField({ gate }: { gate: SendSafetyGate }) {
  return (
    <div className="grid gap-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
      <Label htmlFor="stepUpCode">Authenticator code</Label>
      <Input
        id="stepUpCode"
        inputMode="numeric"
        autoComplete="one-time-code"
        placeholder="6-digit code"
        maxLength={6}
        value={gate.stepUpCode}
        onChange={(e) => gate.setStepUpCode(e.target.value.replace(/\D/g, ""))}
      />
      <p className="text-xs text-muted-foreground">
        This withdrawal is above your safety threshold, so it needs the
        current code from your authenticator app. Enter it, then press
        Send again.
      </p>
    </div>
  );
}
