import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import { requireAuth } from "../_shared/auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface EmailPayload {
  type: 'transaction_receipt' | 'security_alert' | 'kyc_status' | 'welcome' | 'deposit_confirmed'
  userId: string
  data?: Record<string, unknown>
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const auth = await requireAuth(req, corsHeaders)
    if ('response' in auth && !('user' in auth)) return auth.response
    const caller = (auth as any).user

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { persistSession: false } }
    )

    const { type, userId } = await req.json() as EmailPayload

    // Users may only send notifications to themselves. Admins (admin
    // or super_admin — super_admin is additive over admin) may send
    // to anyone.
    if (userId !== caller.id) {
      const [{ data: isAdmin }, { data: isSuperAdmin }] = await Promise.all([
        supabaseClient.rpc('has_role', {
          user_id: caller.id,
          required_role: 'admin',
        }),
        supabaseClient.rpc('has_role', {
          user_id: caller.id,
          required_role: 'super_admin',
        }),
      ])
      if (!isAdmin && !isSuperAdmin) {
        return new Response(JSON.stringify({ error: 'Forbidden' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
    }

    // Get user email and profile
    const { data: { user }, error: userError } = await supabaseClient.auth.admin.getUserById(userId)
    if (userError || !user?.email) {
      throw new Error('User not found or no email')
    }

    const { data: profile } = await supabaseClient
      .from('profiles')
      .select('first_name, last_name')
      .eq('id', userId)
      .single()

    const name = profile?.first_name || user.email.split('@')[0]

    // Check notification preferences
    const { data: prefs } = await supabaseClient
      .from('notification_preferences')
      .select('*')
      .eq('user_id', userId)
      .single()

    // Respect notification preferences
    if (prefs) {
      if (type === 'transaction_receipt' && !prefs.email_transactions) {
        return new Response(JSON.stringify({ skipped: true, reason: 'user_opted_out' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
      if (type === 'security_alert' && !prefs.email_security) {
        return new Response(JSON.stringify({ skipped: true, reason: 'user_opted_out' }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
      }
    }

    // No email provider is connected (no RESEND_API_KEY secret —
    // backend audit 2026-12-15), so no email can be sent. This
    // used to render a template, log an in-app notification, and
    // return success with a note admitting nothing was delivered:
    // a fake success any caller would inherit. It now answers
    // honestly and writes nothing. When an email provider key is
    // supplied, send for real here and only then report success.
    void name;
    return new Response(
      JSON.stringify({
        success: false,
        status: 'not_configured',
        type,
        error: 'Email notifications are not configured yet — no email was sent.',
      }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('Email notification error:', error)
    return new Response(
      JSON.stringify({ error: 'Operation failed' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
