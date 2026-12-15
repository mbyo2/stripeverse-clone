import { supabase } from "@/integrations/supabase/client";

// Private-bucket display URLs (defect wave J, 2026-12-15).
//
// The avatars and kyc-documents buckets are PRIVATE, so the
// getPublicUrl() values the client used to store are dead links.
// Stored values are now bucket object paths; rendering resolves a
// short-lived signed URL. Legacy stored public-style URLs are
// recognised and converted back to their object path, so existing
// rows render too. Non-bucket URLs (e.g. an external avatar) pass
// through unchanged.

/** Object path for a stored value, or null when it is not a
 *  document in `bucket` (external URL, empty, …). */
export function storagePathFromStored(
  bucket: string,
  stored: string | null | undefined,
): string | null {
  if (!stored) return null;
  const marker = `/${bucket}/`;
  const idx = stored.indexOf(marker);
  if (idx !== -1) {
    const raw = stored.slice(idx + marker.length).split(/[?#]/)[0];
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  // Bare object path (the current stored form): no scheme, and the
  // first segment is the owner's user id by storage policy.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(stored) && !stored.startsWith("//")) {
    return stored.replace(/^\/+/, "") || null;
  }
  return null;
}

/** Signed display URL for a stored bucket value; the stored value
 *  itself when it is not a bucket document; null when signing
 *  fails (caller shows its neutral fallback, never a dead URL). */
export async function resolveSignedUrl(
  bucket: string,
  stored: string | null | undefined,
  expiresInSeconds = 3600,
): Promise<string | null> {
  if (!stored) return null;
  const path = storagePathFromStored(bucket, stored);
  if (path === null) return stored;
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(path, expiresInSeconds);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}
