import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.0";
import { requireCronCaller } from "../_shared/auth.ts";
import { assertSafeWebhookUrl } from "../_shared/url-guard.ts";
import {
  WEBHOOK_MAX_ATTEMPTS,
  webhookRetryDelaySeconds,
  webhookSignatureHeader,
} from "../_shared/developer-webhooks.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    // pg_cron authenticates with the DB-held token (migration
    // 20261289); CRON_SECRET still works for manual runs. The old
    // requireCronSecret-only guard meant no scheduler could call
    // this — failed merchant webhooks never retried.
    const cronErr = await requireCronCaller(
      req, corsHeaders, 'webhook-retries', supabase,
    );
    if (cronErr) return cronErr;

    // Fetch pending webhook deliveries that are due for retry
    const { data: pending, error } = await supabase
      .from('webhook_delivery_logs')
      .select('*')
      .in('status', ['pending', 'retrying'])
      .lte('next_retry_at', new Date().toISOString())
      .lt('attempts', 5)
      .order('next_retry_at', { ascending: true })
      .limit(50);

    if (error) throw error;

    const results = [];

    for (const log of pending || []) {
      const attempt = log.attempts + 1;

      try {
        assertSafeWebhookUrl(log.webhook_url);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        const response = await fetch(log.webhook_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-BMGlass-Event': log.event_type,
            'X-BMGlass-Delivery': log.event_id,
            'X-BMGlass-Attempt': String(attempt),
          },
          body: JSON.stringify(log.payload),
          redirect: 'manual',
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          await supabase
            .from('webhook_delivery_logs')
            .update({
              status: 'success',
              attempts: attempt,
              last_attempt_at: new Date().toISOString(),
              response_status: response.status,
            })
            .eq('id', log.id);

          results.push({ id: log.id, status: 'success' });
        } else {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
      } catch (err: any) {
        // Exponential backoff: 2^attempt seconds (2s, 4s, 8s, 16s, 32s)
        const backoffSeconds = Math.pow(2, attempt);
        const nextRetry = new Date(Date.now() + backoffSeconds * 1000).toISOString();

        const newStatus = attempt >= 5 ? 'failed' : 'retrying';

        await supabase
          .from('webhook_delivery_logs')
          .update({
            status: newStatus,
            attempts: attempt,
            last_attempt_at: new Date().toISOString(),
            next_retry_at: nextRetry,
            error_message: err.message || 'Unknown error',
          })
          .eq('id', log.id);

        results.push({ id: log.id, status: newStatus, error: err.message });
      }
    }

    // ── Developer webhook deliveries (payment_link.paid et al.) ──
    // dispatchEvent enqueues a 'pending' row before its first attempt
    // and marks failures 'retrying' with next_retry_at (migration
    // 20261290). Drain due rows here: re-sign with a FRESH timestamp
    // (replay window), SSRF-check the URL again, never follow
    // redirects, back off exponentially, give up at max attempts.
    // A row whose endpoint was deactivated/deleted is failed closed.
    const devResults: any[] = [];
    const { data: devPending, error: devError } = await supabase
      .from('developer_webhook_deliveries')
      .select('*')
      .in('status', ['pending', 'retrying'])
      .lte('next_retry_at', new Date().toISOString())
      .lt('attempts', WEBHOOK_MAX_ATTEMPTS)
      .order('next_retry_at', { ascending: true })
      .limit(50);
    if (devError) {
      // Pre-migration (no next_retry_at column): nothing to drain yet.
      console.error('developer webhook retry scan unavailable:', devError.message);
    }
    for (const log of devPending || []) {
      const attempt = (log.attempts ?? 0) + 1;
      const fail = async (message: string, responseStatus: number | null = null) => {
        const exhausted = attempt >= WEBHOOK_MAX_ATTEMPTS;
        await supabase.from('developer_webhook_deliveries').update({
          status: exhausted ? 'failed' : 'retrying',
          attempts: attempt,
          last_attempt_at: new Date().toISOString(),
          next_retry_at: exhausted ? null
            : new Date(Date.now() + webhookRetryDelaySeconds(attempt) * 1000).toISOString(),
          response_status: responseStatus,
          error_message: message,
        }).eq('id', log.id);
        devResults.push({ id: log.id, status: exhausted ? 'failed' : 'retrying', error: message });
      };
      try {
        const { data: hook } = await supabase
          .from('developer_webhooks')
          .select('url, secret, is_active, events')
          .eq('id', log.webhook_id)
          .maybeSingle();
        if (!hook || !hook.is_active) { await fail('endpoint inactive or deleted'); continue; }
        if (!Array.isArray(hook.events) || !hook.events.includes(log.event_type)) {
          await fail('endpoint no longer subscribed to this event'); continue;
        }
        assertSafeWebhookUrl(hook.url);
        const body = JSON.stringify(log.payload);
        const t = Math.floor(Date.now() / 1000);
        const signature = await webhookSignatureHeader(hook.secret, body, t);
        const response = await fetch(hook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-BMaGlass-Signature': signature,
            'X-BMaGlass-Timestamp': String(t),
            'X-BMaGlass-Event': log.event_type,
            'X-BMaGlass-Delivery': log.event_id,
            'X-BMaGlass-Attempt': String(attempt),
          },
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        await response.text().catch(() => '');
        if (response.ok) {
          await supabase.from('developer_webhook_deliveries').update({
            status: 'delivered', attempts: attempt,
            last_attempt_at: new Date().toISOString(),
            next_retry_at: null, response_status: response.status,
            error_message: null,
          }).eq('id', log.id);
          devResults.push({ id: log.id, status: 'delivered' });
        } else {
          await fail(`HTTP ${response.status}`, response.status);
        }
      } catch (err: any) {
        await fail(err?.message || 'Unknown error');
      }
    }

    return new Response(JSON.stringify({
      processed: results.length + devResults.length,
      results,
      developer_results: devResults,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err: any) {
    console.error('process-webhook-retries error:', err)
    return new Response(JSON.stringify({ error: 'Something went wrong while retrying webhooks. Please try again.' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
