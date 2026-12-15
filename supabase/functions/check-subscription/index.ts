// check-subscription: REMOVED — refuses every request
// (subscriptions removed entirely, CEO decision 2026-10-26;
// defect wave J, 2026-12-15).
//
// History: this function get-or-created a row in `subscribers` for
// the caller and returned it, and RoleContext / useSubscription /
// useTierAccess invoked it on every sign-in. With subscriptions
// gone it only created rows for plans that do not exist, and it
// answered unauthenticated probes with a 500. The client calls are
// removed; a stale client gets the truth, in plain language, and
// nothing is read or written. Mirrors manage-subscription.

import { serve } from "https://deno.land/std@0.190.0/http/server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export const SUBSCRIPTION_CHECK_REMOVED_MESSAGE =
  "Subscription checks are closed — BMaGlass Pay no longer offers subscription plans, so there is no tier or plan to report. Every account is the same account, charged only a percentage fee when it transacts. Nothing was changed.";

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  return new Response(JSON.stringify({
    success: false,
    status: "deprecated",
    error: SUBSCRIPTION_CHECK_REMOVED_MESSAGE,
  }), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status: 410,
  });
});
