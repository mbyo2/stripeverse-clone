// ussd-payment: NOT CONFIGURED — refuses honestly
// (defect wave J, 2026-12-15).
//
// History: this function invented telco USSD codes, inserted a
// pending 'incoming' transaction that nothing could ever settle,
// and returned success. No USSD channel is connected to any
// provider, so there is no code to give a user and no payment to
// record. It now answers 503 not_configured and writes nothing,
// after the same authentication gate it always had. When a real
// USSD channel is connected, implement it against that provider —
// never resurrect invented codes.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

export const USSD_NOT_CONFIGURED_MESSAGE =
  'USSD payments are not available yet — no USSD channel is connected, so no code can be issued and no payment was recorded.'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  const authHeader = req.headers.get('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } },
  )
  const authToken = authHeader.replace(/^Bearer\s+/i, '')
  const { data: { user }, error: authError } = await supabase.auth.getUser(authToken)
  if (authError || !user) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  return new Response(JSON.stringify({
    success: false,
    status: 'not_configured',
    error: USSD_NOT_CONFIGURED_MESSAGE,
  }), {
    status: 503,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})
