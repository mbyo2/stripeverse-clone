import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { AlertCircle } from "lucide-react";

interface UssdPaymentProps {
  amount: number;
  onSuccess: (response: { paymentId: string; method: string; status: string }) => void;
  onCancel: () => void;
}

/**
 * USSD payments are NOT live (swarm B anti-fake sweep, 2026-12-15).
 *
 * History: this component listed invented telco merchant codes and
 * dial-in instructions for MTN/Airtel/Zamtel and asked the user to
 * "confirm" a payment against a locally generated reference. No
 * USSD channel is connected to any provider (the ussd-payment edge
 * function refuses 503 not_configured), so every code shown was
 * fabricated and money sent to one would have gone nowhere
 * recoverable. It now says plainly that USSD is not available, shows
 * no code, and records nothing. When a real USSD channel is
 * connected, implement it against that provider's issued codes —
 * never resurrect invented ones.
 */
const UssdPayment = ({ onCancel }: UssdPaymentProps) => (
  <div className="space-y-4">
    <Alert>
      <AlertCircle className="h-4 w-4" />
      <AlertTitle>USSD payments are not available yet</AlertTitle>
      <AlertDescription>
        No USSD channel is connected, so there is no code to dial and no
        payment can be taken this way. Please choose another payment
        method — nothing has been charged.
      </AlertDescription>
    </Alert>
    <Button type="button" variant="outline" onClick={onCancel}>
      Choose another method
    </Button>
  </div>
);

export default UssdPayment;
