export type CheckoutGateway = 'upi' | 'wallet' | 'razorpay';

export interface PublicGatewayFlags {
  razorpay_enabled: boolean;
  razorpay_key_id: string;
  upi_direct_enabled: boolean;
  wallet_enabled: boolean;
  updated_at?: string;
}

export interface PaymentGatewaySettings extends PublicGatewayFlags {
  razorpay_key_secret?: string;
  razorpay_webhook_secret?: string;
}

export function normalizePublicGatewaySettings(
  raw: Partial<PaymentGatewaySettings> | Record<string, unknown>,
  fallbackRazorpayKeyId = ''
): PaymentGatewaySettings {
  return {
    razorpay_enabled: Boolean(raw.razorpay_enabled),
    razorpay_key_id:
      typeof raw.razorpay_key_id === 'string' && raw.razorpay_key_id.length > 0
        ? raw.razorpay_key_id
        : fallbackRazorpayKeyId,
    upi_direct_enabled: raw.upi_direct_enabled !== false,
    wallet_enabled: raw.wallet_enabled !== false,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
    // Never expose secrets to customer-facing context
    razorpay_key_secret: undefined,
    razorpay_webhook_secret: undefined,
  };
}

/**
 * Resolves public settings by ALWAYS querying the remote RPC first so global
 * toggles take effect immediately across all users. Local cache is only read
 * as a fallback when the remote call fails.
 */
export async function resolvePublicSettingsWithFallback(deps: {
  fetchRemote: () => Promise<Record<string, unknown> | null>;
  readCache: () => Partial<PaymentGatewaySettings> | null;
  writeCache: (settings: PaymentGatewaySettings) => void;
  fallbackRazorpayKeyId?: string;
  defaults: PaymentGatewaySettings;
}): Promise<PaymentGatewaySettings> {
  const fallbackKey = deps.fallbackRazorpayKeyId ?? deps.defaults.razorpay_key_id;

  try {
    const remote = await deps.fetchRemote();
    if (remote && typeof remote === 'object') {
      const normalized = normalizePublicGatewaySettings(remote, fallbackKey);
      try {
        deps.writeCache(normalized);
      } catch {
        // Ignore storage quota/private mode errors
      }
      return normalized;
    }
  } catch {
    // Fall through to cache fallback
  }

  try {
    const cached = deps.readCache();
    if (cached && typeof cached === 'object') {
      return normalizePublicGatewaySettings(cached, fallbackKey);
    }
  } catch {
    // Fall through to defaults
  }

  return normalizePublicGatewaySettings(deps.defaults, fallbackKey);
}

/**
 * Ensures the selected Checkout gateway is currently enabled, auto-falling back
 * when UPI Direct (or Razorpay) is disabled by an admin.
 */
export function resolveCheckoutGateway(
  currentGateway: CheckoutGateway | null,
  settings: Pick<PaymentGatewaySettings, 'upi_direct_enabled' | 'wallet_enabled' | 'razorpay_enabled'>,
  hasCustomerSession: boolean
): CheckoutGateway | null {
  const upiEnabled = settings.upi_direct_enabled !== false;
  const walletEnabled = settings.wallet_enabled !== false;
  const razorpayEnabled = Boolean(settings.razorpay_enabled);

  if (currentGateway === 'upi' && upiEnabled) return 'upi';
  if (currentGateway === 'wallet' && walletEnabled) return 'wallet';
  if (currentGateway === 'razorpay' && razorpayEnabled) return 'razorpay';

  if (upiEnabled) return 'upi';
  if (hasCustomerSession && walletEnabled) return 'wallet';
  if (razorpayEnabled) return 'razorpay';
  if (walletEnabled) return 'wallet';
  return null;
}

/**
 * Extracts a clean user-facing error message from a Supabase FunctionsHttpError
 * (or generic Error), preferring the JSON `{ error: string }` body returned by
 * Edge Functions (e.g. HTTP 503 when UPI Direct is disabled).
 */
export async function extractEdgeFunctionError(
  error: unknown,
  fallbackMessage: string
): Promise<string> {
  if (error && typeof error === 'object' && 'context' in error) {
    const ctx = (error as { context?: unknown }).context;
    if (ctx && typeof (ctx as Response).json === 'function') {
      try {
        const res = ctx as Response;
        const target = typeof res.clone === 'function' ? res.clone() : res;
        const payload: unknown = await target.json();
        if (
          payload &&
          typeof payload === 'object' &&
          typeof (payload as { error?: unknown }).error === 'string' &&
          (payload as { error: string }).error.trim()
        ) {
          return (payload as { error: string }).error.trim();
        }
      } catch {
        // Ignore JSON parse failure and fall back to error.message
      }
    }
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallbackMessage;
}
