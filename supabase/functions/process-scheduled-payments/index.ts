// process-scheduled-payments: cron runner for scheduled payments.
//
// Anti-fake audit 2026-12-15: the previous runner inserted a
// 'completed' outgoing transaction row and advanced the schedule
// WITHOUT debiting the payer, crediting anyone, checking balance or
// freeze state — a fake ledger entry and a fake success, every run.
// This runner settles for real or fails honestly:
//
//   debit -> settlement -> credit: execute_atomic_transfer moves the
//   amount from the payer's Main wallet to the recipient's Main
//   wallet in one transaction, with an idempotency key pinned to
//   this scheduled run (scheduled:{id}:{next_run_at}) so a cron
//   replay can never double-pay. The RPC refuses insufficient
//   balance; the freeze guard refuses frozen accounts.
//   Recipient: recipient_account must resolve to a BMaGlass account
//   (email or phone via find_transfer_recipient). There is no bank
//   disbursement rail, so an unresolvable recipient FAILS the run —
//   no money moves, the user is notified in-app, metadata.last_error
//   records why (the page already renders it), consecutive_failures
//   increments and the schedule pauses after 3 failures in a row.
//   Refund on failure: nothing was debited, so nothing to refund;
//   the atomic RPC either moves both legs or neither.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import { requireCronCaller } from "../_shared/auth.ts"
import { assertAccountNotFrozen } from "../_shared/account-freeze.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

const MAX_CONSECUTIVE_FAILURES = 3

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // pg_cron authenticates with the DB-held token (migration
    // 20261286); CRON_SECRET still works for manual runs. The old
    // requireCronSecret-only guard 401'd every cron tick because
    // pg_cron never sent the header.
    const cronErr = await requireCronCaller(
      req, corsHeaders, 'scheduled-payments', supabase,
    )
    if (cronErr) return cronErr

    const now = new Date().toISOString()

    const { data: duePayments, error: fetchError } = await supabase
      .from('scheduled_payments')
      .select('*')
      .eq('status', 'active')
      .lte('next_run_at', now)

    if (fetchError) throw fetchError

    const results = []

    for (const payment of duePayments || []) {
      const runKey = `scheduled:${payment.id}:${payment.next_run_at}`
      try {
        await assertAccountNotFrozen(supabase, payment.user_id)

        const account = typeof payment.recipient_account === 'string'
          ? payment.recipient_account.trim()
          : ''
        if (!account) {
          throw new Error(
            'No recipient email or phone number is saved for this scheduled payment, so it cannot be paid. Edit it to add the recipient\'s BMaGlass email or phone number.',
          )
        }
        const { data: matches, error: resolveError } = await supabase.rpc(
          'find_transfer_recipient',
          { p_query: account },
        )
        if (resolveError) throw resolveError
        const match = Array.isArray(matches) ? matches[0] : matches
        if (!match?.user_id) {
          throw new Error(
            'The recipient is not a BMaGlass account and external bank payments are not connected yet, so this scheduled payment was not paid. No money was taken.',
          )
        }
        if (match.user_id === payment.user_id) {
          throw new Error('A scheduled payment cannot pay your own account. No money was taken.')
        }

        const { data, error } = await supabase.rpc('execute_atomic_transfer', {
          p_from_user_id: payment.user_id,
          p_to_user_id: match.user_id,
          p_amount: Number(payment.amount),
          p_currency: payment.currency || 'ZMW',
          p_reference_type: 'scheduled_payment',
          p_reference_id: payment.id,
          p_idempotency_key: runKey,
          p_description: payment.description ||
            `Scheduled payment to ${payment.recipient_name}`,
          p_recipient_name: payment.recipient_name,
          p_payment_method: 'wallet',
        })
        if (error) throw error
        const row = Array.isArray(data) ? data[0] : data

        const nextRun = calculateNextRun(payment.next_run_at, payment.frequency)
        const newTotalRuns = (payment.total_runs || 0) + 1
        const shouldDeactivate =
          (payment.max_runs && newTotalRuns >= payment.max_runs) ||
          (payment.end_date && nextRun > new Date(payment.end_date))

        await supabase
          .from('scheduled_payments')
          .update({
            last_run_at: now,
            next_run_at: nextRun.toISOString(),
            total_runs: newTotalRuns,
            consecutive_failures: 0,
            status: shouldDeactivate ? 'completed' : 'active',
            metadata: { ...(payment.metadata || {}), last_error: null },
            updated_at: now,
          })
          .eq('id', payment.id)
          .eq('next_run_at', payment.next_run_at)

        await supabase.from('notifications').insert({
          user_id: payment.user_id,
          title: 'Scheduled payment sent',
          message: `${payment.currency || 'ZMW'} ${Number(payment.amount).toFixed(2)} was sent to ${payment.recipient_name}.`,
          type: 'success',
        })

        results.push({ id: payment.id, status: 'success', transaction_id: row?.transaction_id })
      } catch (err) {
        const message = err instanceof Error
          ? err.message
          : (err as { message?: string })?.message || 'Scheduled payment failed'
        console.error(`Failed to process scheduled payment ${payment.id}:`, err)

        const failures = (payment.consecutive_failures || 0) + 1
        const nextRun = calculateNextRun(payment.next_run_at, payment.frequency)
        await supabase
          .from('scheduled_payments')
          .update({
            last_run_at: now,
            next_run_at: nextRun.toISOString(),
            consecutive_failures: failures,
            status: failures >= MAX_CONSECUTIVE_FAILURES ? 'paused' : 'active',
            metadata: { ...(payment.metadata || {}), last_error: message },
            updated_at: now,
          })
          .eq('id', payment.id)
          .eq('next_run_at', payment.next_run_at)

        await supabase.from('notifications').insert({
          user_id: payment.user_id,
          title: 'Scheduled payment not sent',
          message: `Your scheduled payment to ${payment.recipient_name} was not sent: ${message}`,
          type: 'error',
        })

        results.push({ id: payment.id, status: 'failed', error: message })
      }
    }

    return new Response(
      JSON.stringify({ processed: results.length, results }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('Scheduled payments processing error:', error)
    return new Response(
      JSON.stringify({ error: 'Operation failed' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})

function calculateNextRun(currentRun: string, frequency: string): Date {
  const date = new Date(currentRun)
  switch (frequency) {
    case 'daily':
      date.setDate(date.getDate() + 1)
      break
    case 'weekly':
      date.setDate(date.getDate() + 7)
      break
    case 'biweekly':
      date.setDate(date.getDate() + 14)
      break
    case 'monthly':
      date.setMonth(date.getMonth() + 1)
      break
    case 'quarterly':
      date.setMonth(date.getMonth() + 3)
      break
    case 'yearly':
      date.setFullYear(date.getFullYear() + 1)
      break
    default:
      date.setMonth(date.getMonth() + 1)
  }
  return date
}
