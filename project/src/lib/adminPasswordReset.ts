import { sanitizeEmail } from './security.ts';

export const MIN_ADMIN_PASSWORD_LENGTH = 8;
export const ADMIN_SESSION_STORAGE_KEY = 'gyftkart_admin_session';
export const PASSWORD_RESET_RATE_LIMIT_ERROR =
  'Too many reset requests. Please wait 1 hour before trying again.';

export interface PasswordResetErrorLike {
  status?: number | string | null;
  code?: string | null;
  message?: string | null;
  name?: string | null;
}

const RATE_LIMIT_MESSAGE_RE =
  /(?:rate[\s_-]*limit|too many requests|email rate limit exceeded|over_email_send_rate_limit|\b429\b)/i;
const RATE_LIMIT_CODE_RE =
  /(?:over_email_send_rate_limit|rate[\s_-]*limit|too_many_requests)/i;

export function formatPasswordResetRequestError(
  error: unknown,
  fallback = 'Could not send password reset link. Please try again.'
): string {
  if (typeof error === 'string') {
    const trimmed = error.trim();
    if (!trimmed) return fallback;
    if (RATE_LIMIT_MESSAGE_RE.test(trimmed)) {
      return PASSWORD_RESET_RATE_LIMIT_ERROR;
    }
    return trimmed;
  }

  if (error && typeof error === 'object') {
    const errObj = error as PasswordResetErrorLike;
    const statusNum =
      typeof errObj.status === 'number'
        ? errObj.status
        : typeof errObj.status === 'string' && errObj.status.trim() !== ''
          ? Number(errObj.status)
          : NaN;
    const code = typeof errObj.code === 'string' ? errObj.code.trim() : '';
    const message = typeof errObj.message === 'string' ? errObj.message.trim() : '';

    if (
      statusNum === 429 ||
      RATE_LIMIT_CODE_RE.test(code) ||
      RATE_LIMIT_MESSAGE_RE.test(message)
    ) {
      return PASSWORD_RESET_RATE_LIMIT_ERROR;
    }

    if (message) {
      return message;
    }
  }

  return fallback;
}

export interface RecoveryUrlParams {
  error: string | null;
  errorCode: string | null;
  errorDescription: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  tokenHash: string | null;
  code: string | null;
  type: string | null;
  rawKey: string;
}

export interface RecoverySessionLike {
  access_token: string;
  refresh_token?: string;
  user?: { id?: string; email?: string | null } | null;
}

export type RecoveryResolution =
  | {
      ok: true;
      session: RecoverySessionLike;
      source: 'existing-session' | 'verify-otp' | 'pkce-code' | 'hash-tokens';
    }
  | {
      ok: false;
      error: string;
    };

function parseQueryString(raw: string | undefined): URLSearchParams {
  if (!raw) return new URLSearchParams();
  const trimmed = raw.trim();
  if (!trimmed) return new URLSearchParams();
  return new URLSearchParams(trimmed.startsWith('?') ? trimmed.slice(1) : trimmed);
}

function parseHashString(raw: string | undefined): URLSearchParams {
  if (!raw) return new URLSearchParams();
  let trimmed = raw.trim();
  if (!trimmed) return new URLSearchParams();
  if (trimmed.startsWith('#')) trimmed = trimmed.slice(1);
  // Handle hash-router-like prefixes such as "#/admin/reset-password?access_token=..."
  const qIndex = trimmed.indexOf('?');
  if (trimmed.startsWith('/') && qIndex !== -1) {
    trimmed = trimmed.slice(qIndex + 1);
  }
  return new URLSearchParams(trimmed);
}

export function parseRecoveryParams(locationLike: {
  search?: string;
  hash?: string;
}): RecoveryUrlParams {
  const searchParams = parseQueryString(locationLike.search);
  const hashParams = parseHashString(locationLike.hash);

  const pick = (key: string): string | null => {
    const fromHash = hashParams.get(key);
    if (fromHash !== null && fromHash.length > 0) return fromHash;
    const fromSearch = searchParams.get(key);
    if (fromSearch !== null && fromSearch.length > 0) return fromSearch;
    return null;
  };

  return {
    error: pick('error'),
    errorCode: pick('error_code'),
    errorDescription: pick('error_description'),
    accessToken: pick('access_token'),
    refreshToken: pick('refresh_token'),
    tokenHash: pick('token_hash'),
    code: pick('code'),
    type: pick('type'),
    rawKey: `${locationLike.search ?? ''}|${locationLike.hash ?? ''}`,
  };
}

export function formatRecoveryLinkError(rawMessage?: string | null): string {
  const fallback =
    'This password reset link is invalid or has expired. Please request a new reset link.';
  if (!rawMessage || !rawMessage.trim()) return fallback;
  const cleaned = rawMessage.replace(/\+/g, ' ').trim();
  if (/access_denied/i.test(cleaned) && !/\s/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

export async function resolveRecoverySession(deps: {
  params: RecoveryUrlParams;
  getSession: () => Promise<{
    data: { session: RecoverySessionLike | null };
    error: { message?: string } | null;
  }>;
  setSession: (tokens: {
    access_token: string;
    refresh_token: string;
  }) => Promise<{
    data: { session: RecoverySessionLike | null };
    error: { message?: string } | null;
  }>;
  exchangeCodeForSession: (code: string) => Promise<{
    data: { session: RecoverySessionLike | null };
    error: { message?: string } | null;
  }>;
  verifyOtp: (input: {
    token_hash: string;
    type: 'recovery';
  }) => Promise<{
    data: { session: RecoverySessionLike | null };
    error: { message?: string } | null;
  }>;
}): Promise<RecoveryResolution> {
  const { params } = deps;

  if (params.errorDescription || params.error) {
    return {
      ok: false,
      error: formatRecoveryLinkError(params.errorDescription || params.error),
    };
  }

  try {
    const current = await deps.getSession();
    if (current.data?.session) {
      return {
        ok: true,
        session: current.data.session,
        source: 'existing-session',
      };
    }
  } catch {
    // Fall through to explicit URL parameter recovery
  }

  if (params.tokenHash) {
    if (params.type && params.type !== 'recovery') {
      return {
        ok: false,
        error: formatRecoveryLinkError('Invalid password recovery link type.'),
      };
    }
    try {
      const { data, error } = await deps.verifyOtp({
        token_hash: params.tokenHash,
        type: 'recovery',
      });
      if (error || !data?.session) {
        return {
          ok: false,
          error: formatRecoveryLinkError(error?.message),
        };
      }
      return {
        ok: true,
        session: data.session,
        source: 'verify-otp',
      };
    } catch (err) {
      return {
        ok: false,
        error: formatRecoveryLinkError(err instanceof Error ? err.message : undefined),
      };
    }
  }

  if (params.code) {
    try {
      const { data, error } = await deps.exchangeCodeForSession(params.code);
      if (error || !data?.session) {
        return {
          ok: false,
          error: formatRecoveryLinkError(error?.message),
        };
      }
      return {
        ok: true,
        session: data.session,
        source: 'pkce-code',
      };
    } catch (err) {
      return {
        ok: false,
        error: formatRecoveryLinkError(err instanceof Error ? err.message : undefined),
      };
    }
  }

  if (params.accessToken && params.refreshToken) {
    if (params.type && params.type !== 'recovery') {
      return {
        ok: false,
        error: formatRecoveryLinkError('Invalid password recovery link type.'),
      };
    }
    try {
      const { data, error } = await deps.setSession({
        access_token: params.accessToken,
        refresh_token: params.refreshToken,
      });
      if (error || !data?.session) {
        return {
          ok: false,
          error: formatRecoveryLinkError(error?.message),
        };
      }
      return {
        ok: true,
        session: data.session,
        source: 'hash-tokens',
      };
    } catch (err) {
      return {
        ok: false,
        error: formatRecoveryLinkError(err instanceof Error ? err.message : undefined),
      };
    }
  }

  if (params.accessToken && !params.refreshToken) {
    return {
      ok: false,
      error: 'This password reset link is incomplete or invalid. Please request a new reset link.',
    };
  }

  return {
    ok: false,
    error: formatRecoveryLinkError(),
  };
}

export function validateForgotPasswordEmail(rawEmail: string): {
  valid: boolean;
  email: string;
  error?: string;
} {
  const cleanEmail = sanitizeEmail(rawEmail);
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return {
      valid: false,
      email: cleanEmail,
      error: 'Enter a valid admin email address.',
    };
  }
  return { valid: true, email: cleanEmail };
}

export function validateResetPassword(
  newPassword: string,
  confirmPassword: string
): { valid: boolean; error?: string } {
  if (!newPassword) {
    return { valid: false, error: 'Enter a new password.' };
  }
  if (newPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters long.`,
    };
  }
  if (newPassword !== confirmPassword) {
    return { valid: false, error: 'Passwords do not match.' };
  }
  return { valid: true };
}

export function validateChangePassword(
  currentPassword: string,
  newPassword: string,
  confirmPassword: string
): { valid: boolean; error?: string } {
  if (!currentPassword) {
    return { valid: false, error: 'Enter your current password.' };
  }
  const newPasswordValidation = validateResetPassword(newPassword, confirmPassword);
  if (!newPasswordValidation.valid) {
    return newPasswordValidation;
  }
  if (newPassword === currentPassword) {
    return {
      valid: false,
      error: 'New password must be different from your current password.',
    };
  }
  return { valid: true };
}

export function formatCurrentPasswordError(rawMessage?: string | null): string {
  const cleaned = rawMessage?.trim() ?? '';
  if (!cleaned || /invalid login credentials/i.test(cleaned)) {
    return 'Current password is incorrect.';
  }
  return cleaned;
}

export interface AdminPasswordChangeSession {
  access_token: string;
  refresh_token?: string | null;
  user?: { id?: string; email?: string | null } | null;
}

export async function executeAdminPasswordChange(deps: {
  adminEmail?: string | null;
  currentPassword: string;
  newPassword: string;
  signInWithPassword: (credentials: { email: string; password: string }) => Promise<{
    data: {
      session: AdminPasswordChangeSession | null;
      user?: { id?: string; email?: string | null } | null;
    };
    error: { message?: string } | null;
  }>;
  updateUser: (attributes: { password: string }) => Promise<{
    data?: { user?: { id?: string; email?: string | null } | null };
    error: { message?: string } | null;
  }>;
  getSession?: () => Promise<{
    data: { session: AdminPasswordChangeSession | null };
    error: { message?: string } | null;
  }>;
  onSessionUpdated?: (session: AdminPasswordChangeSession) => void;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const cleanEmail = sanitizeEmail(deps.adminEmail ?? '');
  if (!cleanEmail) {
    return {
      ok: false,
      error: 'Admin email is unavailable for this session. Please sign in again.',
    };
  }

  let verifiedSession: AdminPasswordChangeSession | null = null;
  try {
    const { data, error } = await deps.signInWithPassword({
      email: cleanEmail,
      password: deps.currentPassword,
    });
    if (error || !data?.session) {
      return {
        ok: false,
        error: formatCurrentPasswordError(error?.message),
      };
    }
    verifiedSession = data.session;
  } catch (err) {
    return {
      ok: false,
      error: formatCurrentPasswordError(err instanceof Error ? err.message : undefined),
    };
  }

  // Persist the rotated tokens immediately so even if updateUser fails,
  // the admin's active session stays valid across refreshes and API calls.
  deps.onSessionUpdated?.(verifiedSession);

  try {
    const { error } = await deps.updateUser({ password: deps.newPassword });
    if (error) {
      return {
        ok: false,
        error: error.message?.trim() || 'Could not update password. Please try again.',
      };
    }
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : 'Could not update password. Please try again.',
    };
  }

  if (deps.getSession) {
    try {
      const current = await deps.getSession();
      if (current.data?.session?.access_token) {
        deps.onSessionUpdated?.(current.data.session);
      }
    } catch {
      // Session was already synced from signInWithPassword above.
    }
  }

  return { ok: true };
}

export function clearCachedAdminSession(
  storage: Pick<Storage, 'removeItem'> | null | undefined = typeof localStorage !== 'undefined'
    ? localStorage
    : null
): void {
  try {
    storage?.removeItem(ADMIN_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage access errors (private mode, SSR/tests)
  }
}
