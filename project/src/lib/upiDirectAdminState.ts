export interface UpiPaymentSession {
  id: string;
  order_id: string;
  user_id: string;
  amount_paise: number | string;
  status: string;
  bank_ref: string | null;
  verification_level: string | null;
  buyer: { name?: string; email?: string } | null;
  items: unknown[] | null;
  category: string;
  customer_utr: string | null;
  proof_path: string | null;
  admin_remark: string | null;
  created_at: string;
  expires_at: string;
  completed_at: string | null;
}

export interface UpiDailyStats {
  created: number;
  confirmedPaise: number;
  pending: number;
  rejected: number;
  reverted: number;
  topups: number;
  topupsConfirmedPaise: number;
}

export type ReloadSessionsOutcome =
  | {
      ok: true;
      rows: UpiPaymentSession[];
      authenticated: boolean;
      preserveNonEmptyOnEmpty?: boolean;
    }
  | {
      ok: false;
      status?: number;
      error: string;
    };

export const DEFAULT_REVERT_REASON = 'Approved in error / payment not credited';
export const DEFAULT_REOPEN_NOTE = 'Approved after review';

const UNSUBMITTED_PENDING_STATUSES = new Set([
  'AWAITING_PAYMENT',
  'QR_GENERATED',
  'ACTIVE',
  'INITIATED',
  'PENDING_VERIFICATION',
]);

const CONFIRMED_STATUSES = new Set(['SUCCESS', 'CONFIRMED', 'DELIVERED']);
const PENDING_REVIEW_STATUSES = new Set(['PENDING_VERIFICATION', 'INITIATED', 'ACTIVE']);

export function hasSessionProofPath(
  session: Pick<UpiPaymentSession, 'proof_path'>
): boolean {
  return Boolean((session.proof_path ?? '').trim());
}

export function isProofBearingSession(
  session: Pick<UpiPaymentSession, 'status' | 'customer_utr'> & { proof_path?: string | null }
): boolean {
  const hasUtr = Boolean((session.customer_utr ?? '').trim());
  const hasProof = Boolean((session.proof_path ?? '').trim());
  if (!hasUtr && !hasProof && UNSUBMITTED_PENDING_STATUSES.has(session.status)) {
    return false;
  }
  return true;
}

export function filterProofBearingSessions(rows: UpiPaymentSession[]): UpiPaymentSession[] {
  return rows.filter(isProofBearingSession);
}

export function isSameLocalDay(
  iso: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return false;
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

export function computeUpiDailyStats(
  sessions: UpiPaymentSession[],
  now: Date = new Date()
): UpiDailyStats {
  let confirmedPaise = 0;
  let pending = 0;
  let rejected = 0;
  let reverted = 0;
  let created = 0;
  let topups = 0;
  let topupsConfirmedPaise = 0;

  for (const s of sessions) {
    if (!isProofBearingSession(s)) continue;
    const hasUtr = Boolean((s.customer_utr ?? '').trim());
    const amountPaise = Number(s.amount_paise) || 0;

    if (isSameLocalDay(s.created_at, now)) created += 1;
    if (CONFIRMED_STATUSES.has(s.status) && isSameLocalDay(s.completed_at, now)) {
      confirmedPaise += amountPaise;
    }
    if (
      PENDING_REVIEW_STATUSES.has(s.status) &&
      hasUtr &&
      isSameLocalDay(s.created_at, now)
    ) {
      pending += 1;
    }
    if (s.status === 'REJECTED' && isSameLocalDay(s.completed_at, now)) rejected += 1;
    if (s.status === 'REVERTED' && isSameLocalDay(s.completed_at, now)) reverted += 1;
    if (s.category === 'TOPUP') {
      if (isSameLocalDay(s.created_at, now)) topups += 1;
      if (CONFIRMED_STATUSES.has(s.status) && isSameLocalDay(s.completed_at, now)) {
        topupsConfirmedPaise += amountPaise;
      }
    }
  }

  return {
    created,
    confirmedPaise,
    pending,
    rejected,
    reverted,
    topups,
    topupsConfirmedPaise,
  };
}

export function mergeUpdatedSession(
  sessions: UpiPaymentSession[],
  updatedRow: Partial<UpiPaymentSession> & { id: string }
): UpiPaymentSession[] {
  return sessions.map((s) => (s.id === updatedRow.id ? { ...s, ...updatedRow } : s));
}

export function formatRevertRemark(
  existingRemark: string | null | undefined,
  reason?: string | null
): string {
  const cleanReason = (reason ?? '').trim() || DEFAULT_REVERT_REASON;
  const remarkText = `Reverted by Admin: ${cleanReason}`;
  const prev = (existingRemark ?? '').trim();
  if (!prev) return remarkText;
  if (prev.includes(remarkText)) return prev;
  return `${prev} | ${remarkText}`;
}

export function applyRevertResultToSessions(
  sessions: UpiPaymentSession[],
  target: UpiPaymentSession,
  result: {
    session?: Partial<UpiPaymentSession> | null;
    status?: string | null;
    reason?: string | null;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || result.status || 'REVERTED',
    bank_ref:
      returned && 'bank_ref' in returned ? (returned.bank_ref ?? null) : null,
    admin_remark:
      returned?.admin_remark ?? formatRevertRemark(target.admin_remark, result.reason),
    completed_at: returned?.completed_at ?? completedAt,
  };

  return mergeUpdatedSession(sessions, patch);
}

export function applyConfirmResultToSessions(
  sessions: UpiPaymentSession[],
  target: UpiPaymentSession,
  result: {
    session?: Partial<UpiPaymentSession> | null;
    bankRef: string;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || 'SUCCESS',
    bank_ref: returned?.bank_ref ?? result.bankRef,
    verification_level: returned?.verification_level ?? target.verification_level ?? 'MANUAL',
    completed_at: returned?.completed_at ?? completedAt,
  };

  return mergeUpdatedSession(sessions, patch);
}

export function applyRejectResultToSessions(
  sessions: UpiPaymentSession[],
  target: UpiPaymentSession,
  result: {
    session?: Partial<UpiPaymentSession> | null;
    remark: string;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || 'REJECTED',
    bank_ref:
      returned && 'bank_ref' in returned ? (returned.bank_ref ?? null) : null,
    admin_remark: returned?.admin_remark ?? result.remark,
    completed_at: returned?.completed_at ?? completedAt,
  };

  return mergeUpdatedSession(sessions, patch);
}

export function applyReopenResultToSessions(
  sessions: UpiPaymentSession[],
  target: UpiPaymentSession,
  result: {
    session?: Partial<UpiPaymentSession> | null;
    status?: string | null;
    note?: string | null;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;
  const cleanNote = (result.note ?? '').trim() || DEFAULT_REOPEN_NOTE;

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || result.status || 'CONFIRMED',
    admin_remark: returned?.admin_remark ?? cleanNote,
    completed_at: returned?.completed_at ?? completedAt,
  };

  return mergeUpdatedSession(sessions, patch);
}

export function reconcileReloadedSessions(
  currentSessions: UpiPaymentSession[],
  reloadOutcome: ReloadSessionsOutcome
): {
  sessions: UpiPaymentSession[];
  preservedExisting: boolean;
  error: string | null;
} {
  if (!reloadOutcome.ok) {
    return {
      sessions: currentSessions,
      preservedExisting: true,
      error: reloadOutcome.error || 'Failed to load payment sessions.',
    };
  }

  if (!reloadOutcome.authenticated) {
    return {
      sessions: currentSessions,
      preservedExisting: true,
      error: 'Admin session expired — please sign in again and retry.',
    };
  }

  const validSessions = filterProofBearingSessions(reloadOutcome.rows);

  if (
    reloadOutcome.preserveNonEmptyOnEmpty &&
    currentSessions.length > 0 &&
    validSessions.length === 0
  ) {
    return {
      sessions: currentSessions,
      preservedExisting: true,
      error: 'Refresh returned an empty list unexpectedly; preserved current payment sessions.',
    };
  }

  return {
    sessions: validSessions,
    preservedExisting: false,
    error: null,
  };
}

export function isJwtUsable(
  token: string | null | undefined,
  nowSeconds: number = Date.now() / 1000,
  expectedUserId?: string
): boolean {
  if (!token || !token.trim()) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))
    ) as { exp?: unknown; sub?: unknown };
    if (typeof payload.exp === 'number' && payload.exp <= nowSeconds + 30) {
      return false;
    }
    if (
      expectedUserId &&
      typeof payload.sub === 'string' &&
      payload.sub !== expectedUserId
    ) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}
