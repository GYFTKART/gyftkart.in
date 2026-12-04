import { supabase } from '@/lib/supabase';
import {
  normalizePublicGatewaySettings,
  resolvePublicSettingsWithFallback,
  type PaymentGatewaySettings,
} from '@/lib/paymentGatewayPolicy';

export type { PaymentGatewaySettings } from '@/lib/paymentGatewayPolicy';

export interface AdminAuthCredentials {
  userId?: string;
  token?: string;
  refreshToken?: string;
}

export const SETTINGS_STORAGE_KEY = 'gyftkart_payment_settings';
export const SETTINGS_UPDATED_EVENT = 'gyftkart:payment_settings_updated';
const ADMIN_SESSION_KEY = 'gyftkart_admin_session';

// Default: Razorpay DISABLED by default. Only UPI Direct and Wallet Balance are active.
export const DEFAULT_PAYMENT_SETTINGS: PaymentGatewaySettings = {
  razorpay_enabled: false,
  razorpay_key_id: (import.meta.env.VITE_RAZORPAY_KEY_ID as string) || '',
  razorpay_key_secret: '',
  razorpay_webhook_secret: '',
  upi_direct_enabled: true,
  wallet_enabled: true,
};

function getSupabaseRestConfig() {
  const rawUrl = (import.meta.env.VITE_SUPABASE_URL as string) || '';
  const url =
    rawUrl.startsWith('http://localhost') || rawUrl.startsWith('http://127.0.0.1')
      ? rawUrl
      : rawUrl.replace(/^http:\/\//i, 'https://');
  const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string) || '';
  return { url: url.replace(/\/+$/, ''), anonKey };
}

function tokenUsable(token: string | undefined | null): token is string {
  if (!token) return false;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp !== 'number' || payload.exp > Date.now() / 1000 + 30;
  } catch {
    return true;
  }
}

interface StoredAdminSession {
  email?: string;
  userId?: string;
  token?: string;
  refreshToken?: string;
}

function readStoredAdminSession(): StoredAdminSession | null {
  try {
    const raw = localStorage.getItem(ADMIN_SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredAdminSession;
  } catch {
    return null;
  }
}

function updateStoredAdminTokens(userId: string, token: string, refreshToken: string) {
  try {
    const stored = readStoredAdminSession();
    if (!stored || stored.userId !== userId) return;
    localStorage.setItem(
      ADMIN_SESSION_KEY,
      JSON.stringify({ ...stored, token, refreshToken })
    );
  } catch {
    // Ignore storage errors
  }
}

let inFlightRefresh: Promise<string | null> | null = null;

async function refreshWithToken(refreshToken: string, expectedUserId?: string): Promise<string | null> {
  if (inFlightRefresh) return inFlightRefresh;
  inFlightRefresh = (async () => {
    try {
      const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
      if (error || !data.session?.access_token) return null;
      if (expectedUserId && data.session.user?.id && data.session.user.id !== expectedUserId) {
        return null;
      }
      if (!tokenUsable(data.session.access_token)) return null;
      if (data.session.user?.id && data.session.refresh_token) {
        updateStoredAdminTokens(
          data.session.user.id,
          data.session.access_token,
          data.session.refresh_token
        );
      }
      return data.session.access_token;
    } catch {
      return null;
    } finally {
      inFlightRefresh = null;
    }
  })();
  return inFlightRefresh;
}

/**
 * Resolves a valid admin JWT using the isolated admin session credentials
 * (falling back to localStorage admin cache and refreshing via refreshSession
 * if expired, never lifting a non-admin customer session onto an admin call).
 */
export async function resolveAdminAccessToken(
  adminAuth?: AdminAuthCredentials,
  forceRefresh = false
): Promise<string | null> {
  const stored = readStoredAdminSession();
  const userId = adminAuth?.userId ?? stored?.userId;
  const cachedToken = adminAuth?.token ?? stored?.token;
  const refreshToken = adminAuth?.refreshToken ?? stored?.refreshToken;

  if (!forceRefresh && tokenUsable(cachedToken)) {
    return cachedToken;
  }

  if (!forceRefresh) {
    try {
      const { data } = await supabase.auth.getSession();
      const s = data.session;
      if (s?.user?.id && userId && s.user.id === userId && tokenUsable(s.access_token)) {
        return s.access_token;
      }
    } catch {
      // Fall through to refresh
    }
  }

  if (refreshToken) {
    const refreshed = await refreshWithToken(refreshToken, userId);
    if (refreshed) return refreshed;
  }

  return tokenUsable(cachedToken) ? cachedToken : null;
}

function readCachedSettings(): Partial<PaymentGatewaySettings> | null {
  try {
    const cached = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!cached) return null;
    return JSON.parse(cached) as Partial<PaymentGatewaySettings>;
  } catch (err) {
    console.warn('Failed reading payment settings from cache:', err);
    return null;
  }
}

function writePublicSettingsCache(settings: PaymentGatewaySettings) {
  try {
    const safeSnapshot = normalizePublicGatewaySettings(
      settings,
      DEFAULT_PAYMENT_SETTINGS.razorpay_key_id
    );
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(safeSnapshot));
  } catch (e) {
    void e;
  }
}

/**
 * For Customer Checkout & Wallet Top-Up: always fetch fresh public gateway
 * flags from Supabase RPC first, syncing localStorage only as cache/fallback.
 */
export async function getPublicPaymentSettings(): Promise<PaymentGatewaySettings> {
  return resolvePublicSettingsWithFallback({
    fetchRemote: async () => {
      const { data, error } = await supabase.rpc('get_public_payment_gateways');
      if (error) {
        console.warn('Failed to load payment settings from Supabase RPC:', error.message);
        return null;
      }
      if (!data || typeof data !== 'object') return null;
      return data as Record<string, unknown>;
    },
    readCache: readCachedSettings,
    writeCache: writePublicSettingsCache,
    fallbackRazorpayKeyId: DEFAULT_PAYMENT_SETTINGS.razorpay_key_id,
    defaults: DEFAULT_PAYMENT_SETTINGS,
  });
}

function mapAdminRow(data: Record<string, unknown>): PaymentGatewaySettings {
  return {
    razorpay_enabled: Boolean(data.razorpay_enabled),
    razorpay_key_id:
      (typeof data.razorpay_key_id === 'string' && data.razorpay_key_id) ||
      DEFAULT_PAYMENT_SETTINGS.razorpay_key_id,
    razorpay_key_secret: typeof data.razorpay_key_secret === 'string' ? data.razorpay_key_secret : '',
    razorpay_webhook_secret:
      typeof data.razorpay_webhook_secret === 'string' ? data.razorpay_webhook_secret : '',
    upi_direct_enabled: data.upi_direct_enabled !== false,
    wallet_enabled: data.wallet_enabled !== false,
    updated_at: typeof data.updated_at === 'string' ? data.updated_at : undefined,
  };
}

/**
 * For Admin Portal: load full gateway settings including keys and webhook secrets.
 */
export async function getAdminPaymentSettings(
  adminAuth?: AdminAuthCredentials
): Promise<PaymentGatewaySettings> {
  const { url, anonKey } = getSupabaseRestConfig();

  const fetchViaRest = async (bearer: string) => {
    const res = await fetch(
      `${url}/rest/v1/payment_gateway_settings?id=eq.default&select=*&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${bearer}`,
        },
      }
    );
    return res;
  };

  try {
    let bearer = await resolveAdminAccessToken(adminAuth);
    if (bearer && url && anonKey) {
      let res = await fetchViaRest(bearer);
      if (res.status === 401) {
        const refreshed = await resolveAdminAccessToken(adminAuth, true);
        if (refreshed) {
          bearer = refreshed;
          res = await fetchViaRest(bearer);
        }
      }
      if (res.ok) {
        const rows = (await res.json()) as Record<string, unknown>[];
        if (Array.isArray(rows) && rows[0]) {
          const settings = mapAdminRow(rows[0]);
          writePublicSettingsCache(settings);
          return settings;
        }
      }
    }

    const { data, error } = await supabase
      .from('payment_gateway_settings')
      .select('*')
      .eq('id', 'default')
      .maybeSingle();

    if (!error && data) {
      const settings = mapAdminRow(data as Record<string, unknown>);
      writePublicSettingsCache(settings);
      return settings;
    }
  } catch (err) {
    console.warn('Error reading payment_gateway_settings from Supabase:', err);
  }

  const cached = readCachedSettings();
  if (cached) {
    return {
      ...DEFAULT_PAYMENT_SETTINGS,
      ...cached,
    };
  }

  return DEFAULT_PAYMENT_SETTINGS;
}

/**
 * For Admin Portal: persist gateway settings to Supabase using a verified/refreshed
 * admin bearer token, then sync localStorage cache and broadcast SETTINGS_UPDATED_EVENT.
 */
export async function saveAdminPaymentSettings(
  settings: PaymentGatewaySettings,
  adminAuth?: AdminAuthCredentials
): Promise<{ success: boolean; error?: string }> {
  const { url, anonKey } = getSupabaseRestConfig();
  const normalized: PaymentGatewaySettings = {
    razorpay_enabled: Boolean(settings.razorpay_enabled),
    razorpay_key_id: (settings.razorpay_key_id || '').trim(),
    razorpay_key_secret: (settings.razorpay_key_secret || '').trim(),
    razorpay_webhook_secret: (settings.razorpay_webhook_secret || '').trim(),
    upi_direct_enabled: settings.upi_direct_enabled !== false,
    wallet_enabled: settings.wallet_enabled !== false,
    updated_at: new Date().toISOString(),
  };

  const payload = {
    id: 'default',
    razorpay_enabled: normalized.razorpay_enabled,
    razorpay_key_id: normalized.razorpay_key_id,
    razorpay_key_secret: normalized.razorpay_key_secret ?? '',
    razorpay_webhook_secret: normalized.razorpay_webhook_secret ?? '',
    upi_direct_enabled: normalized.upi_direct_enabled,
    wallet_enabled: normalized.wallet_enabled,
    updated_at: normalized.updated_at,
  };

  try {
    let bearer = await resolveAdminAccessToken(adminAuth);
    if (!bearer) {
      return {
        success: false,
        error: 'Admin session expired — please sign in again and retry.',
      };
    }

    if (url && anonKey) {
      const postUpsert = (token: string) =>
        fetch(`${url}/rest/v1/payment_gateway_settings?on_conflict=id`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: anonKey,
            Authorization: `Bearer ${token}`,
            Prefer: 'resolution=merge-duplicates,return=representation',
          },
          body: JSON.stringify(payload),
        });

      let res = await postUpsert(bearer);
      if (res.status === 401) {
        const refreshed = await resolveAdminAccessToken(adminAuth, true);
        if (refreshed) {
          bearer = refreshed;
          res = await postUpsert(bearer);
        }
      }

      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as
          | { message?: string; error?: string; details?: string }
          | null;
        const errMsg =
          errJson?.message ||
          errJson?.error ||
          errJson?.details ||
          `Failed to save payment settings (HTTP ${res.status})`;
        return { success: false, error: errMsg };
      }
    } else {
      const { error } = await supabase.from('payment_gateway_settings').upsert(payload);
      if (error) {
        return { success: false, error: error.message };
      }
    }

    writePublicSettingsCache(normalized);
    try {
      window.dispatchEvent(new CustomEvent(SETTINGS_UPDATED_EVENT, { detail: normalized }));
    } catch {
      // Ignore if window is unavailable
    }

    return { success: true };
  } catch (err) {
    console.error('Failed to save payment settings to database:', err);
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to save payment settings.',
    };
  }
}
