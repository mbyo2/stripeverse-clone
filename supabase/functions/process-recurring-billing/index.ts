// process-recurring-billing: REMOVED — hard-refuses every request
// (subscriptions removed entirely, CEO decision 2026-10-26;
// world-release fix wave D, 2026-12-20).
//
// History: this was the cron-secret-gated billing engine that billed
// active non-free subscribers via process_subscriber_billing, with a
// retry queue and dunning. The cron schedule was retired in
// migration 20261282 and check-subscription / manage-subscription
// already refuse — but this engine stayed invocable with the cron
// secret. A removed product must not retain a live billing engine:
// nothing is read, billed, retried or written here, whoever calls.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

export const RECURRING_BILLING_REMOVED_MESSAGE =
  "Recurring billing is closed — BMaGlass Pay no longer offers subscription plans, so there is nothing to bill. Every account is charged only a percentage fee when it transacts. Nothing was changed.";

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  return new Response(JSON.stringify({
    success: false,
    status: "deprecated",
    error: RECURRING_BILLING_REMOVED_MESSAGE,
  }), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status: 410,
  });
});
