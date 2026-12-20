import { toUserFacingError } from "@/utils/userFacingError";
import {
  classifyResendConfirmation,
  isEmailNotConfirmedError,
  type ResendConfirmationOutcome,
} from "@/lib/authRecovery";
import { classifySignUpResponse } from "@/lib/signUpFlow";

import { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from "react";
import { Session, User } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { expirySchedule, shouldSignOutAfterVerify } from "@/lib/sessionLifecycle";
import {
  recoverAuthSession,
  markSessionEndedNotice,
  clearSessionEndedNotice,
  type RecoveryOutcome,
} from "@/lib/authFailure";
import { setAuthFailureHandler } from "@/lib/authFailureHandler";
import { hasPersistedSession } from "@/lib/sessionHint";
import { recordLoginSecurityEvent } from "@/lib/securityEvents";

export type { RecoveryOutcome };

// What a sign-in attempt came to. `emailNotConfirmed` is the one
// failure the login page can act on itself (offer a resend), so it
// travels back to the caller instead of only reaching a toast.
export type SignInResult = {
  ok: boolean;
  emailNotConfirmed: boolean;
  /**
   * Set when !ok: the password was right but the account has an
   * authenticator enrolled, so the login page must collect a TOTP
   * code and re-submit. The password-only session has already been
   * signed out by the time this returns — it never survives.
   */
  twoFactorRequired?: boolean;
};

// What a sign-up attempt came to. The Register page navigates on
// this — it is NOT toasted away in the context, because each branch
// has a different landing: confirmation pending → the check-email
// page, an immediate session → the dashboard, an already-registered
// email → a dedicated "you already have an account" state with the
// address carried to /login. Until 2026-10-26 signUp returned void
// and discarded the response, so the confirmation-pending branch
// (this project's live config) never navigated anywhere.
//
// Flat shape, like SignInResult — NOT a discriminated union: this
// project's tsconfig runs with strict:false, under which TS does
// not narrow union members on the `ok` discriminant at use sites.
export type SignUpResult = {
  ok: boolean;
  /** Set when ok: true when a confirmation email is on its way. */
  confirmationPending?: boolean;
  /** Set when !ok: which failure the page should present. */
  reason?: "email_taken" | "rate_limited" | "failed";
  /** Crafted (toUserFacingError) copy for the "failed" branch. */
  message?: string;
};

type AuthContextType = {
  user: User | null;
  session: Session | null;
  isLoading: boolean;
  /**
   * True once the stored session (if any) has been VERIFIED at load:
   * validated with GoTrue, refreshed if its access token was refused,
   * or cleared if GoTrue refused the refresh token too. Protected
   * routes render nothing but skeletons until this is true, so the
   * signed-in shell can never appear on an unchecked session.
   */
  isAuthReady: boolean;
  /**
   * First-paint hint, read SYNCHRONOUSLY from the persisted session
   * blob before the bootstrap's first await (lib/sessionHint): true
   * when a stored session exists and is probably about to resolve.
   * NOT an auth decision — it only lets surfaces hold a skeleton
   * instead of painting guest content the session would contradict
   * a few frames later. Guests (no stored session) are never held.
   */
  hasStoredSession: boolean;
  /**
   * Run session recovery now (validate → refresh → sign out only on
   * a genuine refusal). Used by data-layer retries and the app-wide
   * auth-failure net; concurrent calls share one in-flight run.
   */
  recoverSession: () => Promise<RecoveryOutcome>;
  signIn: (email: string, password: string, twoFactorCode?: string) => Promise<SignInResult>;
  signUp: (email: string, password: string) => Promise<SignUpResult>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<boolean>;
  updateUserPassword: (password: string) => Promise<boolean>;
  resendEmailConfirmation: () => Promise<void>;
  resendConfirmationEmail: (email: string) => Promise<ResendConfirmationOutcome>;
  enable2FA: (currentTotpCode?: string) => Promise<{ qrCode: string; secret: string; backupCodes?: string[] }>;
  verify2FA: (token: string, userIdOverride?: string) => Promise<boolean>;
  disable2FA: (token: string) => Promise<void>;
  checkRateLimit: (action: string) => Promise<boolean>;
  sessionTimeoutWarning: boolean;
  extendSession: () => Promise<void>;
  verifySession: () => Promise<void>;
};

// Sign-up collects an email and password only — no phone number
// (CEO directive, 2026-10-30) and no first/last name (CEO
// directive, 2026-11-12). Names and phone are collected during
// identity verification (KYC) and stored on the profile at that
// point, so signUp takes no user-data payload at all.

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Historical per-action attempt targets. These are NOT client-enforced
// any more: check_advanced_rate_limit is service_role-only since
// migration 20261290 (it was anon-callable and anyone could burn the
// global buckets), and the old client identifier was random per attempt
// so the limit never tripped anyway. Sign-in/sign-up throttling is
// GoTrue's server-side auth rate limiting. Kept exported for display
// compatibility only — do not present these as enforced numbers.
export const AUTH_RATE_LIMIT_ATTEMPTS: Record<string, number> = {
  login: 5,
  signup: 3,
  password_reset: 3,
  email_confirmation: 3,
};
export const AUTH_RATE_LIMIT_WINDOW_MINUTES = 15;

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthReady, setIsAuthReady] = useState(false);
  // Synchronous first-paint hint (see the type comment): computed
  // once, in the initialiser, so it is already true on the very
  // first render — before getSession() has resolved anything.
  const [hasStoredSession] = useState<boolean>(() => hasPersistedSession());
  const [sessionTimeoutWarning, setSessionTimeoutWarning] = useState(false);

  const { toast } = useToast();
  const queryClient = useQueryClient();
  const recoveryRef = useRef<Promise<RecoveryOutcome> | null>(null);
  // While a signIn() call is between password acceptance and the TOTP
  // verdict, the auth listener must not publish the password-only
  // session (the login page would navigate straight to the dashboard
  // on `user` before the code is checked). signIn publishes the
  // session itself once every factor has passed, or signs it out.
  const signInGateRef = useRef(false);

  /**
   * Guaranteed LOCAL end of the session, used when GoTrue has
   * already refused the session itself (recovery / verify paths —
   * not the user-facing Sign Out button, which keeps its own flow
   * and toast). The sign-out call is best-effort: if it fails, the
   * local state is still cleared, so the shell, the data layer and
   * the router can never disagree about whether a user is signed in
   * (the 2026-10-25 split-state incident).
   */
  const endSessionLocally = useCallback(
    async (opts?: { notice?: boolean }) => {
      if (opts?.notice) markSessionEndedNotice();
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // Clearing local state below is the guarantee, not this call.
      }
      setSession(null);
      setUser(null);
      setSessionTimeoutWarning(false);
    },
    [],
  );

  /**
   * Session recovery (lib/authFailure.ts): validate the access
   * token with GoTrue; if it is refused, refresh; only a genuine
   * refresh refusal ends the session (with the signed-out notice
   * for /login). Network failures change nothing. Concurrent calls
   * — a dashboard's worth of queries failing at once — share one
   * in-flight run.
   */
  const recoverSession = useCallback((): Promise<RecoveryOutcome> => {
    if (recoveryRef.current) return recoveryRef.current;
    const run = recoverAuthSession({
      getSession: async () => {
        const { data } = await supabase.auth.getSession();
        return data.session ? { expires_at: data.session.expires_at } : null;
      },
      getUser: async () => {
        const { data, error } = await supabase.auth.getUser();
        return { user: data.user ?? null, error };
      },
      refreshSession: async () => {
        const { error } = await supabase.auth.refreshSession();
        return { error };
      },
      endSession: async () => {
        await endSessionLocally({ notice: true });
      },
    });
    recoveryRef.current = run;
    void run.finally(() => {
      if (recoveryRef.current === run) recoveryRef.current = null;
    });
    return run;
  }, [endSessionLocally]);

  // App-wide auth-failure net: the QueryCache in App.tsx forwards
  // every react-query error here; only auth failures reach this
  // handler (lib/authFailureHandler filters). A refresh that issues
  // a new token invalidates all queries so every page refetches with
  // the live token; a genuine sign-out is left to ProtectedRoute,
  // which routes to /login where the notice explains what happened.
  useEffect(() => {
    setAuthFailureHandler(() => {
      void (async () => {
        const outcome = await recoverSession();
        if (outcome === "refreshed") {
          void queryClient.invalidateQueries();
        }
      })();
    });
    return () => setAuthFailureHandler(null);
  }, [recoverSession, queryClient]);

  // Session expiry management. Reaching the access token's expiry
  // is NOT a sign-out (see lib/sessionLifecycle.ts for the forensic
  // background): supabase-js auto-refreshes the token, and this
  // effect merely schedules a warning beforehand and a VERIFY point
  // at expiry. The verify asks GoTrue to refresh; only a genuine
  // refresh failure ends the session. In the healthy path the
  // refresh lands first, the session state changes, and this effect
  // re-arms with the new expiry — the verify never fires.
  useEffect(() => {
    if (!session) return;

    const { warnDelayMs, verifyDelayMs } = expirySchedule(session.expires_at, Date.now());

    const timeoutWarning =
      warnDelayMs !== null
        ? setTimeout(() => setSessionTimeoutWarning(true), warnDelayMs)
        : undefined;
    const verifyTimer =
      verifyDelayMs !== null
        ? setTimeout(() => {
            void verifySession();
          }, verifyDelayMs)
        : undefined;

    return () => {
      if (timeoutWarning) clearTimeout(timeoutWarning);
      if (verifyTimer) clearTimeout(verifyTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  // Setup auth state listener
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (event === "SIGNED_IN" && signInGateRef.current) {
          // Password accepted, TOTP verdict pending: hold the session
          // unpublished (see signInGateRef). signIn() sets state and
          // records the login event itself on full success.
          return;
        }
        setSession(session);
        setUser(session?.user ?? null);
        setIsLoading(false);
        setSessionTimeoutWarning(false);

        // Track session in database
        if (session?.user) {
          // Security telemetry: record the sign-in (new devices are
          // flagged and notified) via the actor-bound RPC.
          if (event === "SIGNED_IN") {
            setTimeout(() => {
              void recordLoginSecurityEvent(session.user);
            }, 0);
          }
          setTimeout(async () => {
            try {
              await supabase.from('user_sessions').insert({
                user_id: session.user.id,
                session_token: session.access_token,
                expires_at: new Date(session.expires_at! * 1000).toISOString(),
                device_info: {
                  userAgent: navigator.userAgent,
                  platform: navigator.platform,
                  language: navigator.language
                }
              });
            } catch (error) {
              console.error('Error tracking session:', error);
            }
          }, 0);
        }
      }
    );

    // Bootstrap: read the stored session, then VERIFY it before the
    // app treats the user as signed in. getSession() alone returns
    // the stored object unchecked — a session whose tokens are no
    // longer accepted (the CEO's post-cache-clear state, 2026-10-25)
    // used to render the signed-in shell, Sign Out menu included,
    // while every dashboard query failed behind it. Recovery either
    // refreshes the session silently or ends it cleanly;
    // ProtectedRoute waits for isAuthReady, so neither the shell nor
    // any protected query runs on an unchecked session.
    void (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        setSession(session);
        setUser(session?.user ?? null);
        if (session) {
          // A hung network must not hold the app on skeletons forever:
          // past the timeout the session counts as unverifiable (kept,
          // not punished) and the data layer's recovery net keeps
          // watch; the in-flight recovery still completes.
          await Promise.race([
            recoverSession(),
            new Promise((resolve) => setTimeout(resolve, 8000)),
          ]);
        }
      } catch {
        // Even a storage/GoTrue read failure must not strand the app
        // on the bootstrap skeleton: mark ready with whatever state
        // the auth listener has, and let ProtectedRoute + the data
        // layer's recovery net arbitrate from there.
      } finally {
        setIsAuthReady(true);
        setIsLoading(false);
      }
    })();

    return () => subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkRateLimit = async (_action: string): Promise<boolean> => {
    // No client-side rate-limit RPC any more (migration 20261290):
    // check_advanced_rate_limit is service_role-only because the
    // anon-callable version let anyone burn the global webhook/API
    // buckets, and this client's identifier was random per attempt
    // when logged out, so the check never actually tripped. Real
    // throttling for login/signup/reset is GoTrue's server-side auth
    // rate limiting; edge functions keep their global buckets via
    // the service-role RPC. Kept as a no-op so call sites and the
    // context shape stay stable.
    return true;
  };

  const signIn = async (email: string, password: string, twoFactorCode?: string): Promise<SignInResult> => {
    signInGateRef.current = true;
    try {
      setIsLoading(true);

      const { data, error } = await supabase.auth.signInWithPassword({
        email,
        password
      });

      if (error) throw error;

      // The user signInWithPassword RETURNED is the authority. The
      // pre-sign-in `user` state is normally null on a fresh login,
      // which is exactly how the old `if (user)` 2FA check was
      // skipped entirely (world-release audit P0-1).
      const signedInUser = data.user;
      if (!signedInUser || !data.session) {
        throw new Error("Sign in failed. Please try again.");
      }

      // 2FA status comes from the RPC — two_factor_auth itself is
      // service-only since migration 20261290 (the secret must never
      // be client-readable). Fail CLOSED: if we cannot establish
      // whether a second factor is enrolled, the password-only
      // session does not survive.
      const { data: twoFactorStatus, error: twoFactorError } =
        await (supabase as any).rpc('get_2fa_status');
      if (twoFactorError) {
        await supabase.auth.signOut({ scope: "local" });
        toast({
          title: "Sign in failed",
          description: "We could not verify your account security settings. Please try again.",
          variant: "destructive",
        });
        return { ok: false, emailNotConfirmed: false };
      }

      if (twoFactorStatus?.enabled) {
        if (!twoFactorCode) {
          // Password was right; a code is still owed. Sign the
          // password-only session out before returning so it can
          // never be used, and let the login page collect the code.
          await supabase.auth.signOut({ scope: "local" });
          return { ok: false, emailNotConfirmed: false, twoFactorRequired: true };
        }
        if (twoFactorCode.length !== 6 || !/^\d{6}$/.test(twoFactorCode)) {
          await supabase.auth.signOut({ scope: "local" });
          toast({
            title: "Invalid 2FA code format",
            description: "2FA code must be exactly 6 digits.",
            variant: "destructive",
          });
          return { ok: false, emailNotConfirmed: false, twoFactorRequired: true };
        }

        const isValid = await verify2FA(twoFactorCode, signedInUser.id);
        if (!isValid) {
          await supabase.rpc('log_security_event', {
            p_user_id: signedInUser.id,
            p_event_type: '2fa_verification_failed',
            p_event_data: { email },
            p_risk_score: 6
          });
          // A failed second factor ends the session — it must never
          // linger in storage as a usable password-only login.
          await supabase.auth.signOut({ scope: "local" });
          toast({
            title: "Invalid 2FA code",
            description: "Please check your authenticator app and try again.",
            variant: "destructive",
          });
          return { ok: false, emailNotConfirmed: false, twoFactorRequired: true };
        }
      }

      // Every factor passed: publish the session the listener held
      // back, and record the login telemetry it would have recorded.
      setSession(data.session);
      setUser(signedInUser);
      void recordLoginSecurityEvent(signedInUser);
      void supabase.from('user_sessions').insert({
        user_id: signedInUser.id,
        session_token: data.session.access_token,
        expires_at: new Date(data.session.expires_at! * 1000).toISOString(),
        device_info: {
          userAgent: navigator.userAgent,
          platform: navigator.platform,
          language: navigator.language
        }
      });

      clearSessionEndedNotice();
      toast({
        title: "Welcome back!",
        description: "You've successfully signed in.",
      });

      return { ok: true, emailNotConfirmed: false };
      // Navigation will be handled by components that use this context
    } catch (error: any) {
      toast({
        title: "Sign in failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
      return { ok: false, emailNotConfirmed: isEmailNotConfirmedError(error) };
    } finally {
      signInGateRef.current = false;
      setIsLoading(false);
    }
  };

  const signUp = async (
    email: string,
    password: string,
  ): Promise<SignUpResult> => {
    try {
      setIsLoading(true);

      // checkRateLimit toasts its own "Rate limit exceeded" message.
      if (!(await checkRateLimit('signup'))) {
        return { ok: false, reason: "rate_limited" };
      }

      // The response's `data` decides the landing (lib/signUpFlow):
      // a session means the account is live now; a user without a
      // session means a confirmation email is on its way; an
      // obfuscated user with empty identities means the email is
      // already registered. The confirmation link lands on /login:
      // a live session there forwards straight to the dashboard, and
      // an EXPIRED link's error parameters land where the crafted
      // "link expired" notice + resend offer live.
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          // No metadata: names and phone arrive at KYC, not
          // sign-up, so handle_new_user creates the profile with
          // empty names and a NULL phone until verification.
          emailRedirectTo: `${window.location.origin}/login`
        }
      });

      const outcome = classifySignUpResponse({ data, error });
      switch (outcome) {
        case "confirmation_pending":
          return { ok: true, confirmationPending: true };
        case "signed_in":
          return { ok: true, confirmationPending: false };
        case "email_taken":
          return { ok: false, reason: "email_taken" };
        case "rate_limited":
          return { ok: false, reason: "rate_limited" };
        case "failed":
        default:
          return {
            ok: false,
            reason: "failed",
            message: toUserFacingError(error),
          };
      }
    } catch (error: any) {
      return {
        ok: false,
        reason: "failed",
        message: toUserFacingError(error),
      };
    } finally {
      setIsLoading(false);
    }
  };

  const signOut = async () => {
    try {
      setIsLoading(true);
      
      // Clean up session from database
      if (session) {
        await supabase
          .from('user_sessions')
          .delete()
          .eq('session_token', session.access_token);
      }
      
      // Scope "local": signing out ends THIS device's session only.
      // supabase-js defaults to "global", which revokes every session
      // on every device — so an automatic or stray sign-out anywhere
      // used to sign the user out everywhere (2026-10-25 incident).
      const { error } = await supabase.auth.signOut({ scope: "local" });

      if (error) throw error;
      
      toast({
        title: "Signed out",
        description: "You've been successfully signed out.",
      });
      
      // Navigation will be handled by components that use this context
    } catch (error: any) {
      toast({
        title: "Sign out failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };
  
  // Returns whether the reset email was actually sent, so the page
  // only advances to its "check your email" state on a real send —
  // previously it advanced unconditionally (this method never threw),
  // showing the sent state next to a failure toast.
  const resetPassword = async (email: string): Promise<boolean> => {
    try {
      setIsLoading(true);

      if (!(await checkRateLimit('password_reset'))) return false;

      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/update-password`,
      });

      if (error) throw error;

      toast({
        title: "Password reset email sent",
        description: "Check your email for a password reset link.",
      });
      return true;
    } catch (error: any) {
      toast({
        title: "Password reset failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
      return false;
    } finally {
      setIsLoading(false);
    }
  };
  
  // Returns whether the password was actually changed, so the page
  // only shows its success state (and redirects to /login) on a real
  // update — previously it showed "Password Updated!" and redirected
  // even when this call had failed, because the method never threw.
  const updateUserPassword = async (password: string): Promise<boolean> => {
    try {
      setIsLoading(true);
      const { error } = await supabase.auth.updateUser({ password });

      if (error) throw error;

      toast({
        title: "Password updated",
        description: "Your password has been successfully changed.",
      });
      return true;
    } catch (error: any) {
      toast({
        title: "Password update failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
      return false;
    } finally {
      setIsLoading(false);
    }
  };
  
  const resendEmailConfirmation = async () => {
    try {
      setIsLoading(true);
      
      if (!(await checkRateLimit('email_confirmation'))) return;

      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: user?.email,
      });
      
      if (error) throw error;
      
      toast({
        title: "Verification email sent",
        description: "Please check your inbox for the verification link.",
      });
    } catch (error: any) {
      toast({
        title: "Failed to send verification email",
        description: toUserFacingError(error),
        variant: "destructive",
      });
    } finally {
      setIsLoading(false);
    }
  };

  // Resend a signup confirmation email to an address typed on the
  // login page, where there is no signed-in user yet (the existing
  // resendEmailConfirmation above works off the session user). The
  // outcome is returned, not toasted, so the page can present the
  // crafted feedback for each state in place.
  const resendConfirmationEmail = async (email: string): Promise<ResendConfirmationOutcome> => {
    try {
      if (!(await checkRateLimit('email_confirmation'))) return 'rate_limited';

      const { error } = await supabase.auth.resend({
        type: 'signup',
        email,
        options: {
          // Same landing rule as signUp: /login forwards a live
          // session to the dashboard and presents an expired link's
          // error with the crafted notice + resend offer.
          emailRedirectTo: `${window.location.origin}/login`,
        },
      });

      return classifyResendConfirmation(error);
    } catch (error: any) {
      return classifyResendConfirmation(error);
    }
  };

  const enable2FA = async (currentTotpCode?: string): Promise<{ qrCode: string; secret: string; backupCodes?: string[] }> => {
    try {
      // Rotating an already-enabled factor requires a current code
      // (enforced server-side in generate-totp-secret); first-time
      // setup passes none. The new secret lands in pending_* and is
      // promoted only when verify-totp sees a valid code from it.
      const { data, error } = await supabase.functions.invoke('generate-totp-secret', {
        body: { userId: user?.id, currentTotpCode }
      });

      if (error) throw error;

      return data;
    } catch (error: any) {
      toast({
        title: "2FA setup failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
      throw error;
    }
  };

  const verify2FA = async (token: string, userIdOverride?: string): Promise<boolean> => {
    try {
      // userIdOverride exists for sign-in, where the context `user`
      // state is still the pre-login value (null) — the freshly
      // signed-in user's id must be passed explicitly.
      const { data, error } = await supabase.functions.invoke('verify-totp', {
        body: { userId: userIdOverride ?? user?.id, token }
      });

      if (error) throw error;

      return data.valid;
    } catch (error: any) {
      toast({
        title: "2FA verification failed",
        description: toUserFacingError(error),
        variant: "destructive",
      });
      return false;
    }
  };

  const disable2FA = async (token: string) => {
    try {
      // RPC-only since migration 20261290: disable_2fa verifies the
      // current TOTP server-side (with attempt limiting) before it
      // clears the factor. No direct two_factor_auth write exists
      // for clients any more.
      const { data, error } = await (supabase as any).rpc('disable_2fa', {
        p_totp_code: token,
      });
      if (error) throw error;
      if (!data?.ok) {
        throw new Error(data?.message || 'Invalid 2FA code');
      }

      toast({
        title: "2FA disabled",
        description: "Two-factor authentication has been disabled.",
      });
    } catch (error: any) {
      toast({
        title: "Failed to disable 2FA",
        description: toUserFacingError(error),
        variant: "destructive",
      });
    }
  };

  /**
   * The ONLY automatic path that can end a session: ask GoTrue to
   * refresh, and sign out solely when the refresh genuinely fails
   * (see shouldSignOutAfterVerify). Wallet, SDK, chain and
   * edge-function errors never reach this function and can never
   * clear the session.
   */
  const verifySession = async () => {
    let refreshFailed = false;
    try {
      const { error } = await supabase.auth.refreshSession();
      refreshFailed = !!error;
    } catch {
      refreshFailed = true;
    }
    if (!refreshFailed) {
      setSessionTimeoutWarning(false);
      return;
    }
    // The refresh raced a successful background refresh? Re-read the
    // stored session before deciding — if it is valid again, the
    // failure was transient and the session survives.
    let expiresAtAfter: number | undefined;
    try {
      const { data } = await supabase.auth.getSession();
      expiresAtAfter = data.session?.expires_at;
    } catch {
      expiresAtAfter = undefined;
    }
    if (
      shouldSignOutAfterVerify({
        refreshFailed,
        expiresAtSecondsAfter: expiresAtAfter,
        nowMs: Date.now(),
      })
    ) {
      // The session genuinely ended (GoTrue refused the refresh):
      // clear it locally and let /login explain it with the
      // signed-out notice, rather than the manual-flow toast.
      await endSessionLocally({ notice: true });
    }
  };

  const extendSession = async () => {
    try {
      const { error } = await supabase.auth.refreshSession();
      if (error) throw error;
      
      setSessionTimeoutWarning(false);
      toast({
        title: "Session extended",
        description: "Your session has been extended.",
      });
    } catch (error: any) {
      toast({
        title: "Failed to extend session",
        description: toUserFacingError(error),
        variant: "destructive",
      });
    }
  };

  return (
    <AuthContext.Provider value={{
      user,
      session,
      isLoading,
      isAuthReady,
      hasStoredSession,
      recoverSession,
      signIn, 
      signUp, 
      signOut,
      resetPassword,
      updateUserPassword,
      resendEmailConfirmation,
      resendConfirmationEmail,
      enable2FA,
      verify2FA,
      disable2FA,
      checkRateLimit,
      sessionTimeoutWarning,
      extendSession,
      verifySession
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
};
