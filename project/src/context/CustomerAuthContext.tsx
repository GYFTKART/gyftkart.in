import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocation } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import {
  INDIAN_MOBILE_ERROR,
  sanitizeEmail,
  sanitizeInput,
  validateIndianMobile,
  checkRateLimit,
  resetRateLimit,
} from '@/lib/security';

export interface Session {
  id: string;
  name: string;
  email: string;
  phone: string;
  token: string;
  refreshToken: string;
  customer_type?: 'B2C' | 'B2B';
  company_name?: string;
  brand_trade_name?: string;
  gstin?: string;
  pan?: string;
  billing_address?: string;
  billing_state?: string;
  billing_city?: string;
  billing_pincode?: string;
  credit_limit?: number;
}

interface LoginResult {
  ok: boolean;
  error?: string;
  name?: string;
}

interface SignupResult {
  ok: boolean;
  error?: string;
  /** true if Supabase requires the person to confirm their email before logging in */
  needsEmailConfirmation?: boolean;
}

interface ProfileUpdateResult {
  ok: boolean;
  error?: string;
  /** true when the email change needs the person to click a confirmation link */
  needsEmailConfirmation?: boolean;
}

interface CustomerAuthContextValue {
  session: Session | null;
  login: (email: string, password: string) => Promise<LoginResult>;
  signup: (name: string, email: string, phone: string, password: string) => Promise<SignupResult>;
  logout: () => void;
  requestPasswordReset: (email: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * False until the cached session (if any) has been re-attached to the
   * Supabase client via setSession — or, if there was no cached session,
   * until that check has run and confirmed there's nothing to restore.
   * Anything that queries Supabase using the logged-in user's identity
   * (e.g. CartContext's fetchRemoteCart) must wait for this to be true
   * before running, otherwise it queries with no JWT attached and gets
   * an empty/anonymous result even though `session` already looks
   * populated (the local profile cache resolves synchronously; actually
   * re-attaching the token to the Supabase client is async).
   */
  authReady: boolean;
  /**
   * Updates the logged-in person's profile fields (name / phone in user
   * metadata, optional email + password via Supabase Auth) and refreshes
   * the local cached session so ProfilePage's fields reflect the change.
   */
  updateProfile: (profile: {
    name: string;
    phone: string;
    email?: string;
    password?: string;
  }) => Promise<ProfileUpdateResult>;
}

const CustomerAuthContext = createContext<CustomerAuthContextValue | null>(null);

// The Supabase client is created with `persistSession: false`, so it will
// NOT automatically restore a session after a page refresh. This small
// local cache mirrors the profile fields we display in the UI
// (name/email/phone) *and* both Supabase tokens, so "Hi, <name>" keeps
// working across refreshes AND — via the setSession() call in the effect
// below — the Supabase client itself gets its JWT re-attached, so
// RLS-scoped queries (cart, orders, etc.) actually authenticate instead
// of silently running anonymous. The actual credential check
// (signup/login) always goes through Supabase Auth on the server.
const SESSION_KEY = 'gyftkart_session';

function getCachedSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function cacheSession(session: Session | null) {
  try {
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------
// Session restore: deduped + lock-guarded.
//
// supabase.auth.setSession() ROTATES the refresh token — the one we
// send in is consumed and a new one comes back. That new pair only
// reaches localStorage once the response arrives (cacheSession below).
// Two things used to be able to go wrong when the page refreshes
// rapidly or multiple tabs are open:
//
//  1. A page unloads (next refresh fires) before its in-flight
//     setSession() response lands and gets cached. The next load then
//     reads the OLD refresh token — already consumed/rotated away by
//     the previous load — and Supabase correctly rejects it, which we
//     used to treat as "not logged in" and wipe the cache.
//  2. Two near-simultaneous callers (two tabs refreshed together, or a
//     dev-mode double-mount) both read the same cached token and both
//     call setSession(). Only one can win; the loser's rejection used
//     to wipe the cache even when the winner had just written a
//     perfectly good, fresher pair.
//
// `inFlightRestore` dedupes concurrent calls within this tab so only
// one setSession() call is ever made per cached token generation.
// `navigator.locks` (Web Locks API — supported in all current major
// browsers) extends that guarantee across TABS: if another tab is
// mid-rotation, this one waits for the lock instead of racing it, then
// re-reads localStorage to pick up whatever the lock-holder just wrote.
// ---------------------------------------------------------------------

let inFlightRestore: Promise<Session | null> | null = null;

async function performRestore(): Promise<Session | null> {
  // Re-read here (not just at the top of restoreSessionOnce) because by
  // the time we actually get the lock, another tab may have already
  // rotated the tokens — we want the freshest cache, not the one that
  // was current when we started waiting.
  const cached = getCachedSession();

  if (!cached) return null;

  if (!cached.token || !cached.refreshToken) {
    // Cached profile exists but is missing a usable token pair — most
    // likely saved by an older build of this file, before refreshToken
    // was tracked. There is no way to re-attach a JWT to the Supabase
    // client from this, so it cannot be trusted. Leaving it in place
    // would make `session` look logged-in while the Supabase client
    // stays anonymous underneath — the exact mismatch that silently
    // empties the cart.
    cacheSession(null);
    return null;
  }

  const attemptSetSession = () =>
    supabase.auth.setSession({
      access_token: cached.token,
      refresh_token: cached.refreshToken,
    });

  let result: Awaited<ReturnType<typeof supabase.auth.setSession>>;
  try {
    result = await attemptSetSession();
  } catch (err) {
    // Network/transport failure — NOT a rejection of the token itself.
    // The cached refresh token may still be perfectly valid; it just
    // couldn't be exchanged on this attempt. Keep the cache as-is
    // (optimistically stay "logged in" in the UI) so the next load can
    // retry, instead of treating a dropped connection as a logout.
    console.error('Session restore failed (network):', err);
    return cached;
  }

  if (result.error) {
    // Supabase already forgives reuse of the *immediate* parent token
    // on its own (10s default reuse interval) — a real revoke means
    // either the reuse interval was exceeded, or more than one
    // generation was skipped. Neither of those is a local timing
    // hiccup we can retry our way out of. This one retry only exists
    // to absorb a genuine edge case: our own request landing in the
    // same instant a *different* tab's rotation is being committed on
    // Supabase's side. It will not and should not "undo" a real,
    // intentional session termination.
    await new Promise((r) => setTimeout(r, 350));
    try {
      result = await attemptSetSession();
    } catch (err) {
      console.error('Session restore retry failed (network):', err);
      return cached;
    }
  }

  const { data, error } = result;

  if (error || !data.session) {
    // Still rejected after the retry — this is a genuine termination
    // (reuse interval exceeded, or a generation was skipped). Only now
    // is it safe to drop the cache; nothing client-side should try to
    // paper over an intentional security revoke.
    cacheSession(null);
    return null;
  }

  // Tokens rotate on every refresh — keep the cache in sync so the
  // next hard refresh (or the next tab to grab the lock) uses the
  // current pair, not the one from however many refreshes ago.
  let freshProfileFields: Partial<Session> = {};
  try {
    const { data: prof } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', data.session.user.id)
      .maybeSingle();
    if (prof) {
      if (prof.is_blocked || (data.session.user.app_metadata as Record<string, unknown>)?.is_blocked === true) {
        cacheSession(null);
        await supabase.auth.signOut();
        return null;
      }
      const rawPhone = prof.phone || cached.phone;
      const phoneCheck = validateIndianMobile(rawPhone);
      freshProfileFields = {
        name: prof.full_name || cached.name,
        phone: phoneCheck.isValid ? phoneCheck.normalized : rawPhone,
        customer_type: prof.customer_type || cached.customer_type || 'B2C',
        company_name: prof.company_name ?? cached.company_name,
        brand_trade_name: prof.brand_trade_name ?? cached.brand_trade_name,
        gstin: prof.gstin ?? cached.gstin,
        pan: prof.pan ?? cached.pan,
        billing_address: prof.billing_address ?? cached.billing_address,
        billing_state: prof.billing_state ?? cached.billing_state,
        billing_city: prof.billing_city ?? cached.billing_city,
        billing_pincode: prof.billing_pincode ?? cached.billing_pincode,
        credit_limit: prof.credit_limit ?? cached.credit_limit,
      };
    }
  } catch {
    // Keep cached if network or query fails
  }

  const refreshed: Session = {
    ...cached,
    ...freshProfileFields,
    token: data.session.access_token,
    refreshToken: data.session.refresh_token,
  };
  cacheSession(refreshed);
  return refreshed;
}

function restoreSessionOnce(): Promise<Session | null> {
  if (inFlightRestore) return inFlightRestore;

  inFlightRestore = (async () => {
    try {
      const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
      if (locks) {
        return await locks.request('gyftkart-auth-refresh', performRestore);
      }
      // Browsers without the Locks API still get the same-tab dedupe
      // above — just not the cross-tab coordination.
      return await performRestore();
    } finally {
      // Cleared in finally (not after await resolves) so a call that
      // arrives while we're still inside the lock genuinely awaits the
      // same promise rather than starting a second one.
      inFlightRestore = null;
    }
  })();

  return inFlightRestore;
}

export function CustomerAuthProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const [session, setSession] = useState<Session | null>(() => getCachedSession());
  const [authReady, setAuthReady] = useState(false);
  const hasRestoredRef = useRef(false);

  // On mount, re-attach the cached JWT to the Supabase client so it's
  // actually authenticated for this page load — the local `session`
  // state above only restores the UI-facing profile fields synchronously
  // from localStorage; it does nothing to the Supabase client itself.
  // Skip while on /admin* routes so a cached customer session never
  // overwrites an admin session or a /admin/reset-password recovery session
  // on the shared Supabase singleton.
  useEffect(() => {
    if (pathname.startsWith('/admin')) {
      setAuthReady(true);
      return;
    }
    if (hasRestoredRef.current) return;

    let cancelled = false;

    restoreSessionOnce().then((restored) => {
      if (cancelled) return;
      hasRestoredRef.current = true;
      setSession(restored);
      setAuthReady(true);
    });

    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const signup = useCallback(
    async (name: string, email: string, phone: string, password: string): Promise<SignupResult> => {
      // Rate-limiting: maximum 5 registration attempts per minute
      const rateCheck = checkRateLimit('customer:signup', 5, 60);
      if (!rateCheck.allowed) {
        return {
          ok: false,
          error: `Too many registration attempts. Please wait ${rateCheck.retryAfterSeconds} seconds before trying again.`,
        };
      }

      const trimmedName = sanitizeInput(name, 100);
      const trimmedEmail = sanitizeEmail(email);
      const phoneCheck = validateIndianMobile(phone);
      if (!phoneCheck.isValid) {
        return {
          ok: false,
          error: phoneCheck.error ?? INDIAN_MOBILE_ERROR,
        };
      }
      const trimmedPhone = phoneCheck.normalized;

      const { data, error } = await supabase.auth.signUp({
        email: trimmedEmail,
        password,
        options: {
          data: { name: trimmedName, phone: trimmedPhone },
        },
      });

      if (error) {
        return { ok: false, error: error.message };
      }

      // If Supabase's "Confirm email" setting is ON, `data.session` comes
      // back null here — the account exists but can't log in yet until
      // the person clicks the confirmation link in their inbox.
      const needsEmailConfirmation = !data.session;

      return { ok: true, needsEmailConfirmation };
    },
    []
  );

  const login = useCallback(async (email: string, password: string): Promise<LoginResult> => {
    // Rate-limiting: maximum 8 customer login attempts per minute
    const rateCheck = checkRateLimit('customer:login', 8, 60);
    if (!rateCheck.allowed) {
      return {
        ok: false,
        error: `Too many login attempts. Please wait ${rateCheck.retryAfterSeconds} seconds before trying again.`,
      };
    }

    const trimmedEmail = sanitizeEmail(email);

    const { data, error } = await supabase.auth.signInWithPassword({
      email: trimmedEmail,
      password,
    });

    if (error || !data.user) {
      return { ok: false, error: error?.message ?? 'Incorrect email or password.' };
    }

    // Reset rate limiter on successful authentication
    resetRateLimit('customer:login');

    const meta = data.user.user_metadata as {
      name?: string;
      phone?: string;
      customer_type?: 'B2C' | 'B2B';
      company_name?: string;
      brand_trade_name?: string;
      gstin?: string;
      pan?: string;
      billing_address?: string;
      billing_state?: string;
      billing_city?: string;
      billing_pincode?: string;
      credit_limit?: number;
    } | null;

    let profileData: {
      customer_type?: 'B2C' | 'B2B';
      company_name?: string;
      brand_trade_name?: string;
      gstin?: string;
      pan?: string;
      billing_address?: string;
      billing_state?: string;
      billing_city?: string;
      billing_pincode?: string;
      credit_limit?: number;
      full_name?: string;
      phone?: string;
    } | null = null;

    try {
      const { data: prof } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', data.user.id)
        .maybeSingle();
      if (prof) {
        profileData = prof;
      }
    } catch {
      // fallback to metadata
    }

    const isBlocked =
      (profileData as Record<string, unknown>)?.is_blocked === true ||
      (data.user.app_metadata as Record<string, unknown>)?.is_blocked === true;
    if (isBlocked) {
      await supabase.auth.signOut();
      cacheSession(null);
      return {
        ok: false,
        error: 'Your account has been suspended/blocked. Please contact support@gyftkart.in for assistance.',
      };
    }

    const rawLoginPhone = profileData?.phone ?? meta?.phone ?? '';
    const loginPhoneCheck = validateIndianMobile(rawLoginPhone);
    const newSession: Session = {
      id: data.user.id,
      name: profileData?.full_name ?? meta?.name ?? '',
      email: data.user.email ?? trimmedEmail,
      phone: loginPhoneCheck.isValid ? loginPhoneCheck.normalized : rawLoginPhone,
      token: data.session?.access_token ?? '',
      refreshToken: data.session?.refresh_token ?? '',
      customer_type: profileData?.customer_type ?? meta?.customer_type ?? 'B2C',
      company_name: profileData?.company_name ?? meta?.company_name,
      brand_trade_name: profileData?.brand_trade_name ?? meta?.brand_trade_name,
      gstin: profileData?.gstin ?? meta?.gstin,
      pan: profileData?.pan ?? meta?.pan,
      billing_address: profileData?.billing_address ?? meta?.billing_address,
      billing_state: profileData?.billing_state ?? meta?.billing_state,
      billing_city: profileData?.billing_city ?? meta?.billing_city,
      billing_pincode: profileData?.billing_pincode ?? meta?.billing_pincode,
      credit_limit: profileData?.credit_limit ?? meta?.credit_limit,
    };

    cacheSession(newSession);
    setSession(newSession);

    return { ok: true, name: newSession.name };
  }, []);

  const logout = useCallback(() => {
    // Fire and forget — we don't need to block the UI on the network
    // round trip for signOut to clear the locally cached session.
    void supabase.auth.signOut();
    cacheSession(null);
    setSession(null);
  }, []);

  const requestPasswordReset = useCallback(async (email: string) => {
    const trimmedEmail = email.trim().toLowerCase();
    const { error } = await supabase.auth.resetPasswordForEmail(trimmedEmail);
    if (error) {
      return { ok: false, error: error.message };
    }
    return { ok: true };
  }, []);

  const updateProfile = useCallback(
    async (profile: {
      name: string;
      phone: string;
      email?: string;
      password?: string;
    }): Promise<ProfileUpdateResult> => {
      // Requires a live Supabase session on this client (login or
      // restoreSessionOnce must have re-attached the token) — updateUser
      // is a no-op against the anon key.
      const trimmedName = profile.name.trim();
      const phoneCheck = validateIndianMobile(profile.phone);
      if (!phoneCheck.isValid) {
        return { ok: false, error: phoneCheck.error ?? INDIAN_MOBILE_ERROR };
      }
      const normalizedPhone = phoneCheck.normalized;

      const attributes: Parameters<typeof supabase.auth.updateUser>[0] = {
        data: { name: trimmedName, phone: normalizedPhone },
      };
      if (profile.password) attributes.password = profile.password;
      if (profile.email) attributes.email = profile.email.trim().toLowerCase();

      const { data, error } = await supabase.auth.updateUser(attributes);
      if (error || !data.user) {
        return { ok: false, error: error?.message ?? 'Could not update your profile.' };
      }

      const { error: profileError } = await supabase
        .from('profiles')
        .update({
          full_name: trimmedName,
          phone: normalizedPhone,
          updated_at: new Date().toISOString(),
        })
        .eq('id', data.user.id);

      if (profileError) {
        return { ok: false, error: profileError.message || 'Could not update your profile.' };
      }

      // Email changes: when "confirm email change" is on, Supabase keeps
      // the old email on the user row until the new one is confirmed —
      // detect that so ProfilePage can tell the person to check their
      // inbox instead of claiming a change that hasn't taken effect yet.
      const emailChanged = Boolean(profile.email && data.user.email !== null);
      const confirmedNewerEmail = data.user.email === attributes.email;
      const needsEmailConfirmation = emailChanged && attributes.email !== undefined && !confirmedNewerEmail;

      // Sync the cached profile with what Supabase now knows. Only adopt
      // the new email into the cache when Supabase actually recorded it.
      const current = getCachedSession();
      if (current) {
        const updated: Session = {
          ...current,
          name: trimmedName,
          phone: normalizedPhone,
          // Keep the old email in the local cache until Supabase has
          // actually recorded the change (confirm-email flow).
          email: needsEmailConfirmation ? current.email : (data.user.email ?? current.email),
        };
        cacheSession(updated);
        setSession(updated);
      }

      return { ok: true, needsEmailConfirmation };
    },
    []
  );

  return (
    <CustomerAuthContext.Provider
      value={{ session, login, signup, logout, requestPasswordReset, updateProfile, authReady }}
    >
      {children}
    </CustomerAuthContext.Provider>
  );
}

export function useAuth(): CustomerAuthContextValue {
  const ctx = useContext(CustomerAuthContext);
  if (!ctx) throw new Error('useAuth must be used within CustomerAuthProvider');
  return ctx;
}
