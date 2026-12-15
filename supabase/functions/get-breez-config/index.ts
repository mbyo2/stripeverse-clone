import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// RETIRED: formerly delivered the Breez SDK API key to authenticated clients.
// The key is a per-partner credential — exposing it to signed-in users is
// expected for the WASM/browser flow, but we still gate it behind JWT verification
// (verify_jwt = true in supabase/config.toml) AND an in-code requireAuth:
// the gateway flag alone must never be the only thing standing between
// this key and the internet.
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const auth = await requireAuth(req, corsHeaders);
  if ("response" in auth && !("user" in auth)) return auth.response;

  // Swarm B (2026-12-15; backend audit D-08): no client code calls
  // this function — the self-custody SDK reads its key from the
  // build-time VITE_BREEZ_API_KEY (src/lib/selfcustody/spark.ts).
  // Handing the partner key to any signed-in caller through a
  // second, unused surface is pure exposure, so it now refuses.
  // The auth gate above stays: a stale client gets 401 signed-out,
  // 410 signed-in, and the key either way never leaves the server.
  return new Response(
    JSON.stringify({
      success: false,
      status: "deprecated",
      error: "This endpoint is closed. The self-custody wallet is configured in the app itself; nothing was changed.",
    }),
    { status: 410, headers: { ...corsHeaders, "Content-Type": "application/json" } },
  );
});
