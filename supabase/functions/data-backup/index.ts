// data-backup: REFUSES honestly (anti-fake audit 2026-12-15).
//
// The previous implementation was entirely simulated: create_backup
// read tables, stored nothing, and returned status 'completed' with
// an invented secure:// location; list_backups returned two hardcoded
// mock backups from 2024; restore_backup slept, invented a random
// records_restored count, and reported 'completed' having restored
// nothing; schedule_backup returned a schedule nothing would run.
// A disaster-recovery surface that lies is worse than none: an
// operator would believe backups exist until the day they are
// needed. No backup storage is connected, so every action refuses
// with not_configured until real storage (and a proven restore)
// exists. Super-admin gate unchanged.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { requireSuperAdmin } from "../_shared/auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const auth = await requireSuperAdmin(req, corsHeaders)
  if ('response' in auth && !('user' in auth)) return auth.response

  return new Response(
    JSON.stringify({
      success: false,
      status: 'not_configured',
      error:
        'Backups are not connected yet. No backup was created, listed, restored or scheduled. ' +
        'Use the Supabase dashboard database backups until backup storage is connected and a restore is proven.',
    }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 503 },
  )
})
