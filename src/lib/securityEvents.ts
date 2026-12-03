import { supabase } from "@/integrations/supabase/client";

/**
 * Client writer for the record_security_event RPC (migration
 * 20261260). The RPC derives the actor from the session and only
 * accepts a closed list of event types; notification copy for the
 * sensitive types is generated server-side, so nothing here can be
 * used to forge events or notifications for another user.
 */
export type SecurityEventType =
  | "login"
  | "login_new_device"
  | "password_changed"
  | "two_factor_enabled"
  | "two_factor_disabled"
  | "sessions_revoked"
  | "allowlist_enabled"
  | "allowlist_disabled"
  | "allowlist_address_added"
  | "allowlist_address_removed"
  | "anti_phishing_changed"
  | "send_step_up_verified";

export async function recordSecurityEvent(
  type: SecurityEventType,
  data: Record<string, unknown> = {},
): Promise<void> {
  try {
    await (supabase as any).rpc("record_security_event", {
      p_event_type: type,
      p_event_data: data,
    });
  } catch {
    // Security telemetry must never break the user flow it observes.
  }
}

/**
 * Record a sign-in, flagging it as a new device when this user agent
 * has never appeared in the account's login history. A brand-new
 * account's first sign-in is not flagged (the user just registered).
 */
export async function recordLoginSecurityEvent(user: {
  id: string;
  created_at?: string;
}): Promise<void> {
  const userAgent = navigator.userAgent;
  const accountAgeMs = user.created_at
    ? Date.now() - new Date(user.created_at).getTime()
    : Number.POSITIVE_INFINITY;
  if (accountAgeMs < 5 * 60 * 1000) {
    await recordSecurityEvent("login", { user_agent: userAgent });
    return;
  }
  const { data } = await supabase
    .from("security_events")
    .select("id")
    .eq("user_id", user.id)
    .in("event_type", ["login", "login_new_device"])
    .contains("event_data", { user_agent: userAgent })
    .limit(1);
  const seenBefore = Array.isArray(data) && data.length > 0;
  await recordSecurityEvent(seenBefore ? "login" : "login_new_device", {
    user_agent: userAgent,
  });
}
