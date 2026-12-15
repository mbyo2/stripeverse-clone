import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import { requireAuth } from "../_shared/auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

interface ReceiptRequest {
  transaction_id: string;
  recipient_email: string;
  type: 'payment' | 'refund' | 'transfer' | 'invoice';
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Internal callers (edge functions invoking with the service-role
    // key, e.g. checkout-webhook after HMAC-verifying a payment
    // event) are not users: the service-role bearer IS their
    // credential. They act only on the transaction the verified event
    // names, and the ownership check below is skipped for them. A
    // user JWT still goes through requireAuth as before.
    const authHeader = req.headers.get('Authorization') || ''
    const bearer = authHeader.replace(/^Bearer\s+/i, '')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    const isInternalCall = !!serviceRoleKey && bearer === serviceRoleKey
    let caller: { id: string } | null = null
    if (!isInternalCall) {
      const auth = await requireAuth(req, corsHeaders)
      if ('response' in auth && !('user' in auth)) return auth.response
      caller = (auth as any).user
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
      { auth: { persistSession: false, autoRefreshToken: false } }
    );

    const { transaction_id, recipient_email, type = 'payment' } = await req.json() as ReceiptRequest;

    if (!transaction_id || !recipient_email) {
      return new Response(
        JSON.stringify({ error: 'transaction_id and recipient_email are required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Fetch transaction details
    const { data: transaction, error: txError } = await supabase
      .from('transactions')
      .select('*')
      .eq('uuid_id', transaction_id)
      .single();

    if (txError || !transaction) {
      return new Response(
        JSON.stringify({ error: 'Transaction not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Only the transaction owner (or an admin) can send its receipt.
    // Internal (service-role) callers skip this: the invoking
    // function already verified the event (checkout-webhook's HMAC)
    // and the receipt goes to the payer email on the transaction.
    if (!isInternalCall && transaction.user_id !== caller!.id) {
      const [{ data: isAdmin }, { data: isSuperAdmin }] = await Promise.all([
        supabase.rpc('has_role', {
          user_id: caller!.id,
          required_role: 'admin',
        }),
        supabase.rpc('has_role', {
          user_id: caller!.id,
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

    // No email provider is connected (no RESEND_API_KEY secret —
    // backend audit 2026-12-15), so no receipt email can be sent.
    // This used to generate receipt HTML, insert a "receipt sent"
    // notification, and return success: a fake success. It now
    // answers honestly and writes nothing. When an email provider
    // key is supplied, send for real here and only then report
    // success.
    return new Response(
      JSON.stringify({
        success: false,
        status: 'not_configured',
        error: 'Email receipts are not configured yet — no email was sent. Keep the receipt reference for your records.',
        receipt: {
          transaction_id,
          recipient_email,
          type,
          amount: transaction.amount,
          currency: transaction.currency,
          status: transaction.status,
          date: transaction.created_at,
          reference: `RCP-${transaction_id.slice(0, 8).toUpperCase()}`,
        },
      }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Receipt generation error:', error);
    return new Response(
      JSON.stringify({ error: 'Failed to generate receipt' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});

