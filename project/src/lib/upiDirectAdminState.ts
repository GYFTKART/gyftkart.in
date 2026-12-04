import { normalizeIndianMobile } from './indianMobile.ts';

export interface UpiBuyerInfo {
  name?: string;
  email?: string;
  phone?: string | null;
  mobile?: string | null;
}

export interface ProfilePhoneRow {
  id?: string | null;
  phone?: string | null;
  contact_phone?: string | null;
}

export interface LinkedOrderRow {
  id?: string | null;
  youpi_payment_id?: string | null;
  youpi_order_id?: string | null;
  upi_payment_id?: string | null;
  upi_order_id?: string | null;
  razorpay_payment_id?: string | null;
  razorpay_order_id?: string | null;
  status?: string | null;
  created_at?: string | null;
}

export type ProfilePhoneMap =
  | Map<string, string | null | undefined>
  | Record<string, string | null | undefined>;

export type LinkedOrderMap =
  | Map<string, string | null | undefined>
  | Record<string, string | null | undefined>;

export interface UpiPaymentSession {
  id: string;
  order_id: string;
  user_id: string;
  amount_paise: number | string;
  status: string;
  bank_ref: string | null;
  verification_level: string | null;
  buyer: UpiBuyerInfo | null;
  customer_phone?: string | null;
  linked_order_id?: string | null;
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

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function lookupMapValue(
  key: string | null | undefined,
  map?: Map<string, string | null | undefined> | Record<string, string | null | undefined>
): string {
  if (!key || !map) return '';
  const raw = map instanceof Map ? map.get(key) : map[key];
  return cleanString(raw);
}

function lookupProfilePhone(
  userId: string | null | undefined,
  profilePhoneMap?: ProfilePhoneMap
): string {
  return lookupMapValue(userId, profilePhoneMap);
}

export function formatLinkedOrderRef(orderId: string | null | undefined): string {
  const clean = cleanString(orderId);
  if (!clean) return '';
  return `GK-${clean.slice(0, 8).toUpperCase()}`;
}

export function formatLinkedOrderDisplay(orderId: string | null | undefined): string {
  const ref = formatLinkedOrderRef(orderId);
  return ref ? `#${ref}` : '';
}

export function resolveLinkedOrderId(
  session: Pick<UpiPaymentSession, 'id' | 'linked_order_id'> | null | undefined,
  orderIdMap?: LinkedOrderMap
): string {
  if (!session) return '';
  return (
    lookupMapValue(session.id, orderIdMap) ||
    cleanString(session.linked_order_id) ||
    ''
  );
}

const COMPLETED_ORDER_STATUSES = new Set(['successful', 'confirmed', 'delivered']);

function orderMatchPriority(
  order: LinkedOrderRow,
  matchedByPaymentId: boolean
): [number, number, number] {
  const paymentRank = matchedByPaymentId ? 2 : 1;
  const statusRank = COMPLETED_ORDER_STATUSES.has(cleanString(order.status).toLowerCase()) ? 1 : 0;
  const ts = order.created_at ? Date.parse(order.created_at) : 0;
  return [paymentRank, statusRank, Number.isFinite(ts) ? ts : 0];
}

function isHigherPriorityOrder(
  candidate: [number, number, number],
  current: [number, number, number] | undefined
): boolean {
  if (!current) return true;
  if (candidate[0] !== current[0]) return candidate[0] > current[0];
  if (candidate[1] !== current[1]) return candidate[1] > current[1];
  return candidate[2] > current[2];
}

export function buildLinkedOrderMap(
  sessions: Array<Pick<UpiPaymentSession, 'id' | 'order_id' | 'category'>>,
  orders: LinkedOrderRow[]
): Record<string, string> {
  const sessionIdByPaymentRef = new Map<string, string>();
  const sessionIdsByOrderRef = new Map<string, string[]>();

  for (const s of sessions) {
    if (s.category === 'TOPUP') continue;
    const sid = cleanString(s.id);
    if (!sid) continue;
    sessionIdByPaymentRef.set(sid, sid);
    const oid = cleanString(s.order_id);
    if (oid) {
      const list = sessionIdsByOrderRef.get(oid) ?? [];
      list.push(sid);
      sessionIdsByOrderRef.set(oid, list);
    }
  }

  const bestScoreBySessionId = new Map<string, [number, number, number]>();
  const result: Record<string, string> = {};

  for (const order of orders) {
    const orderUuid = cleanString(order.id);
    if (!orderUuid) continue;

    const paymentRefs = [
      cleanString(order.youpi_payment_id),
      cleanString(order.upi_payment_id),
      cleanString(order.razorpay_payment_id),
    ].filter(Boolean);

    const matchedViaPayment = new Set<string>();
    for (const ref of paymentRefs) {
      const sid = sessionIdByPaymentRef.get(ref);
      if (sid) matchedViaPayment.add(sid);
    }

    for (const sid of matchedViaPayment) {
      const score = orderMatchPriority(order, true);
      if (isHigherPriorityOrder(score, bestScoreBySessionId.get(sid))) {
        bestScoreBySessionId.set(sid, score);
        result[sid] = orderUuid;
      }
    }

    const orderRefs = [
      cleanString(order.youpi_order_id),
      cleanString(order.upi_order_id),
      cleanString(order.razorpay_order_id),
    ].filter(Boolean);

    for (const ref of orderRefs) {
      const sids = sessionIdsByOrderRef.get(ref) ?? [];
      for (const sid of sids) {
        if (matchedViaPayment.has(sid)) continue;
        const score = orderMatchPriority(order, false);
        if (isHigherPriorityOrder(score, bestScoreBySessionId.get(sid))) {
          bestScoreBySessionId.set(sid, score);
          result[sid] = orderUuid;
        }
      }
    }
  }

  return result;
}

export function mergeLinkedOrdersIntoSessions(
  sessions: UpiPaymentSession[],
  orderIdMap: LinkedOrderMap,
  lookedUpSessionIds?: Set<string>
): UpiPaymentSession[] {
  return sessions.map((s) => {
    if (s.category === 'TOPUP') {
      return s.linked_order_id ? { ...s, linked_order_id: null } : s;
    }
    const orderUuid = lookupMapValue(s.id, orderIdMap);
    if (orderUuid) {
      return { ...s, linked_order_id: orderUuid };
    }
    if (lookedUpSessionIds && lookedUpSessionIds.has(s.id)) {
      return { ...s, linked_order_id: null };
    }
    return s;
  });
}

export function extractProfilePhone(profile: ProfilePhoneRow | null | undefined): string {
  if (!profile) return '';
  return cleanString(profile.phone) || cleanString(profile.contact_phone) || '';
}

export function resolveCustomerPhone(
  session: Pick<UpiPaymentSession, 'user_id' | 'buyer' | 'customer_phone'> | null | undefined,
  profilePhoneMap?: ProfilePhoneMap
): string {
  if (!session) return '';
  return (
    lookupProfilePhone(session.user_id, profilePhoneMap) ||
    cleanString(session.customer_phone) ||
    cleanString(session.buyer?.phone) ||
    cleanString(session.buyer?.mobile) ||
    ''
  );
}

export function formatCustomerPhone(raw: string | null | undefined): string {
  const trimmed = cleanString(raw);
  if (!trimmed) return '';
  const normalized = normalizeIndianMobile(trimmed);
  if (/^[6-9]\d{9}$/.test(normalized)) {
    return `+91 ${normalized}`;
  }
  return trimmed;
}

export function buyerOf(
  sessionOrBuyer:
    | Pick<UpiPaymentSession, 'user_id' | 'buyer' | 'customer_phone'>
    | UpiBuyerInfo
    | null
    | undefined,
  profilePhoneMap?: ProfilePhoneMap
): { name: string; email: string; phone: string } {
  if (!sessionOrBuyer) {
    return { name: '', email: '', phone: '' };
  }
  if ('buyer' in sessionOrBuyer || 'user_id' in sessionOrBuyer) {
    const session = sessionOrBuyer as Pick<
      UpiPaymentSession,
      'user_id' | 'buyer' | 'customer_phone'
    >;
    return {
      name: cleanString(session.buyer?.name),
      email: cleanString(session.buyer?.email),
      phone: resolveCustomerPhone(session, profilePhoneMap),
    };
  }
  const buyer = sessionOrBuyer as UpiBuyerInfo;
  return {
    name: cleanString(buyer.name),
    email: cleanString(buyer.email),
    phone: cleanString(buyer.phone) || cleanString(buyer.mobile) || '',
  };
}

export function mergeProfilePhonesIntoSessions(
  sessions: UpiPaymentSession[],
  profilePhoneMap: ProfilePhoneMap,
  lookedUpUserIds?: Set<string>
): UpiPaymentSession[] {
  return sessions.map((s) => {
    const profilePhone = lookupProfilePhone(s.user_id, profilePhoneMap);
    if (profilePhone) {
      return { ...s, customer_phone: profilePhone };
    }
    if (lookedUpUserIds && lookedUpUserIds.has(s.user_id)) {
      return { ...s, customer_phone: null };
    }
    return s;
  });
}

export function matchesPhoneSearch(
  phone: string | null | undefined,
  query: string
): boolean {
  const rawPhone = cleanString(phone);
  const q = query.trim().toLowerCase();
  if (!rawPhone || !q) return false;

  const formatted = formatCustomerPhone(rawPhone);
  if (
    rawPhone.toLowerCase().includes(q) ||
    formatted.toLowerCase().includes(q)
  ) {
    return true;
  }

  // Only apply digit-normalized matching when the query itself is phone-like
  // so alphanumeric queries (order ids, emails) never false-match phone digits.
  if (!/^[\d\s+\-()]+$/.test(q)) {
    return false;
  }

  const qDigits = q.replace(/\D/g, '');
  if (!qDigits) return false;

  const phoneNormalized = normalizeIndianMobile(rawPhone);
  const rawDigits = rawPhone.replace(/\D/g, '');
  const phoneCandidates = new Set<string>();
  if (phoneNormalized) {
    phoneCandidates.add(phoneNormalized);
    if (/^[6-9]\d{9}$/.test(phoneNormalized)) {
      phoneCandidates.add(`91${phoneNormalized}`);
      phoneCandidates.add(`0${phoneNormalized}`);
    }
  }
  if (rawDigits) {
    phoneCandidates.add(rawDigits);
  }

  const qNormalized = normalizeIndianMobile(q);
  const qTrimmedZero = qDigits.replace(/^0+/, '');
  const qVariants = new Set<string>([qDigits]);
  if (qNormalized) qVariants.add(qNormalized);
  if (qTrimmedZero) qVariants.add(qTrimmedZero);
  if (qDigits.startsWith('0091') && qDigits.length > 4) {
    qVariants.add(qDigits.slice(4));
  }

  for (const candidate of phoneCandidates) {
    for (const variant of qVariants) {
      if (variant && candidate.includes(variant)) {
        return true;
      }
    }
  }

  return false;
}

export function matchesSessionSearch(
  session: UpiPaymentSession,
  query: string,
  profilePhoneMap?: ProfilePhoneMap,
  orderIdMap?: LinkedOrderMap
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const buyer = buyerOf(session, profilePhoneMap);
  const linkedOrderId = resolveLinkedOrderId(session, orderIdMap);
  const linkedOrderDisplay = formatLinkedOrderDisplay(linkedOrderId);
  const topupShortRef =
    session.category === 'TOPUP' ? `top-${session.id.slice(0, 8).toLowerCase()}` : '';
  return (
    session.order_id.toLowerCase().includes(q) ||
    session.user_id.toLowerCase().includes(q) ||
    (linkedOrderId ? linkedOrderId.toLowerCase().includes(q) : false) ||
    (linkedOrderDisplay ? linkedOrderDisplay.toLowerCase().includes(q) : false) ||
    (topupShortRef ? topupShortRef.includes(q) : false) ||
    (session.customer_utr ?? '').toLowerCase().includes(q) ||
    (session.bank_ref ?? '').toLowerCase().includes(q) ||
    buyer.name.toLowerCase().includes(q) ||
    buyer.email.toLowerCase().includes(q) ||
    matchesPhoneSearch(buyer.phone, q)
  );
}

export function mergeUpdatedSession(
  sessions: UpiPaymentSession[],
  updatedRow: Partial<UpiPaymentSession> & { id: string }
): UpiPaymentSession[] {
  return sessions.map((s) => {
    if (s.id !== updatedRow.id) return s;

    const mergedCustomerPhone =
      cleanString(updatedRow.customer_phone) ||
      cleanString(s.customer_phone) ||
      '';
    const hasCustomerPhoneField =
      mergedCustomerPhone !== '' ||
      'customer_phone' in s ||
      'customer_phone' in updatedRow;

    const mergedLinkedOrderId =
      cleanString(updatedRow.linked_order_id) ||
      cleanString(s.linked_order_id) ||
      '';
    const hasLinkedOrderField =
      mergedLinkedOrderId !== '' ||
      'linked_order_id' in s ||
      'linked_order_id' in updatedRow;

    let mergedBuyer = updatedRow.buyer !== undefined ? updatedRow.buyer : s.buyer;
    if (updatedRow.buyer && s.buyer) {
      const retainedPhone =
        cleanString(updatedRow.buyer.phone) || cleanString(s.buyer.phone);
      const retainedMobile =
        cleanString(updatedRow.buyer.mobile) || cleanString(s.buyer.mobile);
      mergedBuyer = {
        ...s.buyer,
        ...updatedRow.buyer,
        ...(retainedPhone ? { phone: retainedPhone } : {}),
        ...(retainedMobile ? { mobile: retainedMobile } : {}),
      };
    }

    const next: UpiPaymentSession = {
      ...s,
      ...updatedRow,
      buyer: mergedBuyer ?? null,
    };

    if (hasCustomerPhoneField) {
      next.customer_phone =
        mergedCustomerPhone ||
        (updatedRow.customer_phone === null || s.customer_phone === null ? null : undefined);
    }

    if (hasLinkedOrderField) {
      next.linked_order_id =
        mergedLinkedOrderId ||
        (updatedRow.linked_order_id === null || s.linked_order_id === null ? null : undefined);
    }

    return next;
  });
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
    order?: { id?: string | null } | null;
    orderId?: string | null;
    bankRef: string;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;
  const resolvedOrderId =
    cleanString(result.orderId) ||
    cleanString(result.order?.id) ||
    cleanString(returned?.linked_order_id);

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || 'SUCCESS',
    bank_ref: returned?.bank_ref ?? result.bankRef,
    verification_level: returned?.verification_level ?? target.verification_level ?? 'MANUAL',
    completed_at: returned?.completed_at ?? completedAt,
    ...(resolvedOrderId ? { linked_order_id: resolvedOrderId } : {}),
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
    order?: { id?: string | null } | null;
    orderId?: string | null;
    status?: string | null;
    note?: string | null;
    completedAt?: string;
  }
): UpiPaymentSession[] {
  const completedAt = result.completedAt ?? new Date().toISOString();
  const returned = result.session ?? null;
  const cleanNote = (result.note ?? '').trim() || DEFAULT_REOPEN_NOTE;
  const resolvedOrderId =
    cleanString(result.orderId) ||
    cleanString(result.order?.id) ||
    cleanString(returned?.linked_order_id);

  const patch: Partial<UpiPaymentSession> & { id: string } = {
    ...(returned ?? {}),
    id: target.id,
    status: returned?.status || result.status || 'CONFIRMED',
    admin_remark: returned?.admin_remark ?? cleanNote,
    completed_at: returned?.completed_at ?? completedAt,
    ...(resolvedOrderId ? { linked_order_id: resolvedOrderId } : {}),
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

  const prevPhoneBySessionId = new Map<string, string>();
  const prevPhoneByUserId = new Map<string, string>();
  const prevOrderBySessionId = new Map<string, string>();
  for (const prev of currentSessions) {
    const prevPhone = cleanString(prev.customer_phone);
    if (prevPhone) {
      prevPhoneBySessionId.set(prev.id, prevPhone);
      if (prev.user_id) prevPhoneByUserId.set(prev.user_id, prevPhone);
    }
    const prevOrderId = cleanString(prev.linked_order_id);
    if (prevOrderId) {
      prevOrderBySessionId.set(prev.id, prevOrderId);
    }
  }

  const hydratedSessions = validSessions.map((row) => {
    let next = row;
    if (next.customer_phone === undefined) {
      const preservedPhone =
        prevPhoneBySessionId.get(row.id) ||
        (row.user_id ? prevPhoneByUserId.get(row.user_id) : undefined);
      if (preservedPhone) {
        next = { ...next, customer_phone: preservedPhone };
      }
    }
    if (next.linked_order_id === undefined) {
      const preservedOrderId = prevOrderBySessionId.get(row.id);
      if (preservedOrderId) {
        next = { ...next, linked_order_id: preservedOrderId };
      }
    }
    return next;
  });

  return {
    sessions: hydratedSessions,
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
