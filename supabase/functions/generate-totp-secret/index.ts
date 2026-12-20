
import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0'
import { encode as base32Encode, decode as base32Decode } from "https://deno.land/std@0.168.0/encoding/base32.ts"
import { withinLimit } from '../_shared/rate-limit.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// TOTP check for the CURRENT factor, required before an enabled
// factor may be rotated (world-release audit P0-2: this function
// used to upsert {secret: new, enabled: false} for any session,
// instantly disabling and replacing an enrolled factor).
async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setBigUint64(0, BigInt(counter), false);
  const key = await crypto.subtle.importKey(
    'raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, buffer);
  const hash = new Uint8Array(signature);
  const offset = hash[19] & 0xf;
  const code = ((hash[offset] & 0x7f) << 24)
             | ((hash[offset + 1] & 0xff) << 16)
             | ((hash[offset + 2] & 0xff) << 8)
             | (hash[offset + 3] & 0xff);
  return (code % 1000000).toString().padStart(6, '0');
}

async function totpMatches(secret: string, token: string): Promise<boolean> {
  if (!/^\d{6}$/.test(token ?? '')) return false;
  try {
    const secretBytes = base32Decode(secret);
    const counter = Math.floor(Date.now() / 1000 / 30);
    for (let i = -1; i <= 1; i++) {
      if (token === await hotp(secretBytes, counter + i)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function generateBackupCodes(): string[] {
  const codes: string[] = [];
  for (let i = 0; i < 8; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    codes.push(`${hex.slice(0, 4)}-${hex.slice(4)}`);
  }
  return codes;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    )

    const authHeader = req.headers.get('Authorization')!

    const { data: { user }, error: userError } = await supabaseClient.auth.getUser(
      authHeader.replace('Bearer ', '')
    )

    if (userError || !user) {
      throw new Error('Unauthorized')
    }

    const { userId, currentTotpCode } = await req.json()

    if (user.id !== userId) {
      throw new Error('Unauthorized')
    }

    // Step-up gate: rotating an ENABLED factor requires a valid code
    // from the current authenticator. First-time setup (no enabled
    // factor) needs none. Attempts share the verify-totp budget
    // shape: 5 per 15 minutes per user.
    const { data: existing } = await supabaseClient
      .from('two_factor_auth')
      .select('secret, enabled')
      .eq('user_id', userId)
      .maybeSingle();

    if (existing?.enabled) {
      const attemptsOk = await withinLimit(
        supabaseClient,
        `user:${userId}`,
        "generate_totp_rotate",
        5,
        15,
      );
      if (!attemptsOk) {
        return new Response(
          JSON.stringify({ error: "Too many verification attempts. Please wait a few minutes and try again." }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 429 },
        );
      }
      if (!existing.secret || !(await totpMatches(existing.secret, currentTotpCode ?? ''))) {
        return new Response(
          JSON.stringify({
            error: "Enter a current code from your authenticator app to replace it.",
            code: "STEP_UP_REQUIRED",
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 403 },
        );
      }
    }

    // Generate a random secret (20 bytes = 160 bits)
    const secret = crypto.getRandomValues(new Uint8Array(20))
    const base32Secret = base32Encode(secret).replace(/=/g, '')
    const backupCodes = generateBackupCodes()

    // Create TOTP URI for QR code
    const issuer = 'BMaGlass Pay'
    const accountName = user.email || user.id
    const otpAuthUrl = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?secret=${base32Secret}&issuer=${encodeURIComponent(issuer)}`

    // Store as PENDING only (migration 20261290): the live factor
    // (secret/enabled) is untouched until verify-totp promotes the
    // pending secret on a valid code from the new authenticator, so
    // abandoning setup can never disable 2FA.
    const { error: insertError } = await supabaseClient
      .from('two_factor_auth')
      .upsert({
        user_id: userId,
        pending_secret: base32Secret,
        pending_backup_codes: backupCodes,
        updated_at: new Date().toISOString(),
      })

    if (insertError) {
      throw insertError
    }

    return new Response(
      JSON.stringify({
        secret: base32Secret,
        qrCode: otpAuthUrl,
        backupCodes,
      }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      },
    )
  } catch (error) {
    console.error('generate-totp-secret error:', error)
    return new Response(
      JSON.stringify({ error: 'Operation failed' }),
      {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 400,
      },
    )
  }
})
