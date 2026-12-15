import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { getServiceRoleClient } from "../_shared/supabase-client.ts"
import { requireSuperAdmin, requireCronCaller } from "../_shared/auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Allow either an admin JWT or a valid cron credential (DB-held
    // token from migration 20261289, or CRON_SECRET) for scheduled runs
    if (req.headers.get('x-cron-secret')) {
      const cronErr = await requireCronCaller(
        req, corsHeaders, 'security-maintenance', getServiceRoleClient(),
      )
      if (cronErr) return cronErr
    } else {
      const auth = await requireSuperAdmin(req, corsHeaders)
      if ('response' in auth && !('user' in auth)) return auth.response
    }

    // Both RPCs are EXECUTE-granted to service_role only (workstream A,
    // 2026-11-15: calling them through the user-scoped client, which
    // forwards the caller's JWT, 42501'd for EVERY caller -- admin or
    // cron -- so maintenance never ran and every call 500'd). The caller
    // was already verified above (admin JWT or CRON_SECRET), so the
    // service-role client is safe here.
    const supabase = getServiceRoleClient();

    // Run comprehensive security maintenance
    const { error: maintenanceError } = await supabase.rpc('run_security_maintenance');
    
    if (maintenanceError) {
      console.error('Security maintenance error:', maintenanceError);
      throw maintenanceError;
    }

    // Additional security checks
    await supabase.rpc('enforce_session_security');

    // Log the maintenance completion
    console.log('Security maintenance completed successfully');

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Security maintenance completed',
        timestamp: new Date().toISOString()
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      }
    );

  } catch (error) {
    console.error('Security maintenance failed:', error);
    
    return new Response(
      JSON.stringify({
        error: 'Security maintenance failed',
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 500,
      }
    );
  }
});