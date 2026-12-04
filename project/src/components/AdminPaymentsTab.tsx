import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  FileText,
  Loader2,
  Phone,
  RefreshCw,
  RotateCcw,
  Search,
  Smartphone,
  X,
  XCircle,
} from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { inr, formatDateTime } from '@/lib/format';
import { useAdminAuth } from '@/context/AdminAuthContext';
import { ADMIN_SESSION_STORAGE_KEY } from '@/lib/adminPasswordReset';
import {
  applyConfirmResultToSessions,
  applyRejectResultToSessions,
  applyReopenResultToSessions,
  applyRevertResultToSessions,
  buildLinkedOrderMap,
  buyerOf,
  computeUpiDailyStats,
  extractProfilePhone,
  filterProofBearingSessions,
  formatCustomerPhone,
  formatLinkedOrderDisplay,
  hasSessionProofPath,
  isJwtUsable,
  isProofBearingSession,
  matchesSessionSearch,
  mergeLinkedOrdersIntoSessions,
  mergeProfilePhonesIntoSessions,
  reconcileReloadedSessions,
  resolveLinkedOrderId,
  type LinkedOrderRow,
  type ProfilePhoneRow,
  type ReloadSessionsOutcome,
  type UpiPaymentSession,
} from '@/lib/upiDirectAdminState';
import { useToast } from '@/components/Toast';
import { OrderInvoiceModal } from '@/components/OrderInvoiceModal';
import { extractInvoiceItems, type InvoiceData } from '@/lib/invoice';
import {
  DEFAULT_PAYMENT_SETTINGS,
  SETTINGS_UPDATED_EVENT,
  getAdminPaymentSettings,
  saveAdminPaymentSettings,
  type PaymentGatewaySettings,
} from '@/lib/paymentSettings';

type UpSession = UpiPaymentSession;

const statusStyle: Record<string, string> = {
  SUCCESS: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
  CONFIRMED: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
  PENDING_VERIFICATION: 'bg-amber-50 text-amber-800 border border-amber-200',
  ACTIVE: 'bg-amber-50 text-amber-800 border border-amber-200',
  INITIATED: 'bg-slate-100 text-slate-700 border border-slate-200',
  EXPIRED: 'bg-slate-100 text-slate-500 border border-slate-200',
  FAILED: 'bg-rose-50 text-rose-700 border border-rose-200',
  CANCELLED: 'bg-rose-50 text-rose-700 border border-rose-200',
  REJECTED: 'bg-rose-50 text-rose-700 border border-rose-200',
  REVERTED: 'bg-amber-50 text-amber-800 border border-amber-200',
};

const REJECT_REASONS = ['Invalid UTR', 'Amount mismatch', 'Screenshot unreadable'];
const REVERT_REASONS = [
  'Approved in error / payment not credited',
  'Customer requested cancellation',
  'UTR verification mismatch',
  'Duplicate credit / chargeback',
];
const PAGE_SIZES = [10, 25, 50];
const FETCH_CAP = 500;

// Display ref for TOPUP rows: TOP-XXXXXXXX derived from the session id
// (double-tapped: order/ID columns); VOUCHER rows keep the raw order_id.
const topupRef = (s: Pick<UpSession, 'id'>) => `TOP-${s.id.slice(0, 8).toUpperCase()}`;
const displayRef = (s: UpSession) => (s.category === 'TOPUP' ? topupRef(s) : s.order_id);

const localDay = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

interface StoredAdminCache {
  email?: string;
  userId?: string;
  token?: string;
  refreshToken?: string;
}

function readStoredAdminCache(): StoredAdminCache | null {
  try {
    const raw = localStorage.getItem(ADMIN_SESSION_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StoredAdminCache;
  } catch {
    return null;
  }
}

function getSupabaseRestConfig() {
  const rawUrl = (import.meta.env.VITE_SUPABASE_URL as string) || '';
  const url =
    rawUrl.startsWith('http://localhost') || rawUrl.startsWith('http://127.0.0.1')
      ? rawUrl
      : rawUrl.replace(/^http:\/\//i, 'https://');
  const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string) || '';
  return { url: url.replace(/\/+$/, ''), anonKey };
}

// CSV cells must stay single-line: the multiline-JSON trap chokes the
// escaper and splits rows, so every value is flattened first.
const csvCell = (v: unknown) => {
  const flat = String(v ?? '').replace(/\r?\n|\r/g, ' ').trim();
  return `"${flat.replace(/"/g, '""')}"`;
};

type ItemView = { label: string; size: string };

// Session items are stored as cart-item snapshots
// (brand_name/brand/gift-card name + denomination/amount + quantity);
// parse defensively so odd rows never crash the table.
function itemsOf(s: UpSession): ItemView[] {
  if (!Array.isArray(s.items)) return [];
  return s.items
    .map((raw) => {
      const it = raw as Record<string, unknown> | null;
      if (!it || typeof it !== 'object') return null;
      const brand = String(it.brand ?? it.brand_name ?? '').trim();
      const nameRaw = String(it.name ?? it.gift_card_name ?? it.brand_name ?? '').trim();
      const denom = Number(it.amount ?? it.denomination ?? 0) || 0;
      const qty = Math.max(1, Number(it.quantity ?? it.qty ?? 1) || 1);
      // When brand and gift-card name are the same ("GyftKart GyftKart"),
      // say it once — compare on whitespace-collapsed lowercase.
      const dup = brand.toLowerCase().replace(/\s+/g, ' ') === nameRaw.toLowerCase().replace(/\s+/g, ' ');
      const label = dup ? brand : [brand, nameRaw].filter(Boolean).join(' ');
      return { label: label || 'Gift card', size: `${inr(denom)} × ${qty}` };
    })
    .filter((v): v is ItemView => v !== null);
}

type DateMode = 'all' | 'today' | 'yesterday' | 'week' | 'custom';
type StatusFilter = 'all' | 'pending' | 'success' | 'rejected' | 'reverted';

export default function AdminPaymentsTab() {
  // Admin tokens come from the ISOLATED admin session cache (separate
  // storage key) — a customer sign-in on this tab can never swap the
  // bearer under the confirm/reject calls again (403 'Admins only').
  const { admin: authSession, loading: authLoading, syncSession } = useAdminAuth();
  const { push } = useToast();
  // Latest admin tokens via ref — lets stable useCallback helpers resolve
  // the CURRENT bearer at call time even after a late context hydration.
  const authRef = useRef(authSession);
  authRef.current = authSession;
  const inFlightRefreshRef = useRef<Promise<{ token: string; via: 'refresh' | 'cache' } | null> | null>(null);
  const [sessions, setSessions] = useState<UpSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<UpSession | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [dateMode, setDateMode] = useState<DateMode>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [rejectTarget, setRejectTarget] = useState<UpSession | null>(null);
  const [rejectRemark, setRejectRemark] = useState('');
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [revertTarget, setRevertTarget] = useState<UpSession | null>(null);
  const [revertReason, setRevertReason] = useState('');
  const [revertError, setRevertError] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const [reopenTarget, setReopenTarget] = useState<UpSession | null>(null);
  const [reopenNote, setReopenNote] = useState('');
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [reopeningId, setReopeningId] = useState<string | null>(null);
  const [proofPreview, setProofPreview] = useState<{ url: string; path: string } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Bulk select & batch action state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchAction, setBatchAction] = useState<'confirm' | 'reject' | null>(null);
  const [batchRejectOpen, setBatchRejectOpen] = useState(false);
  const [batchRejectRemark, setBatchRejectRemark] = useState('');
  const [batchRejectError, setBatchRejectError] = useState<string | null>(null);

  // Invoice modal state
  const [selectedInvoice, setSelectedInvoice] = useState<InvoiceData | null>(null);
  const [isInvoiceOpen, setIsInvoiceOpen] = useState(false);

  // UPI Direct gateway ON/OFF toggle state
  const [gatewaySettings, setGatewaySettings] = useState<PaymentGatewaySettings>(DEFAULT_PAYMENT_SETTINGS);
  const [gatewaySettingsLoading, setGatewaySettingsLoading] = useState(true);
  const [togglingGateway, setTogglingGateway] = useState(false);
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);

  const loadGatewaySettings = useCallback(async () => {
    setGatewaySettingsLoading(true);
    try {
      const current = authRef.current;
      const loaded = await getAdminPaymentSettings(
        current
          ? { userId: current.userId, token: current.token, refreshToken: current.refreshToken }
          : undefined
      );
      setGatewaySettings(loaded);
    } catch (err) {
      console.error('Failed to load gateway settings:', err);
    } finally {
      setGatewaySettingsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGatewaySettings();

    const handleSettingsUpdated = (e: Event) => {
      const detail = (e as CustomEvent<PaymentGatewaySettings>).detail;
      if (detail) {
        setGatewaySettings((prev) => ({ ...prev, ...detail }));
      }
    };
    window.addEventListener(SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
    return () => {
      window.removeEventListener(SETTINGS_UPDATED_EVENT, handleSettingsUpdated);
    };
  }, [loadGatewaySettings, authSession?.userId]);

  const applyUpiDirectToggle = async (nextEnabled: boolean) => {
    const current = authRef.current;
    if (!current?.token) {
      push('Admin session expired — please sign in again and retry.', 'error');
      return;
    }
    setTogglingGateway(true);
    try {
      const adminCreds = {
        userId: current.userId,
        token: current.token,
        refreshToken: current.refreshToken,
      };
      // Fetch latest full row first so we never clobber Razorpay keys or wallet flag
      const latest = await getAdminPaymentSettings(adminCreds);
      const nextSettings: PaymentGatewaySettings = {
        ...latest,
        upi_direct_enabled: nextEnabled,
      };
      const res = await saveAdminPaymentSettings(nextSettings, adminCreds);
      if (!res.success) {
        push(res.error || 'Failed to update UPI Direct gateway status.', 'error');
        setMessage({
          kind: 'err',
          text: res.error || 'Failed to update UPI Direct gateway status.',
        });
        return;
      }
      setGatewaySettings(nextSettings);
      setConfirmDisableOpen(false);
      const statusMsg = nextEnabled
        ? 'UPI Direct gateway is now ACTIVE for Checkout and Wallet Top-Up.'
        : 'UPI Direct gateway has been DISABLED. Existing pending transactions remain actionable.';
      push(statusMsg, 'success');
      setMessage({ kind: 'ok', text: statusMsg });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to update gateway status.';
      push(errMsg, 'error');
      setMessage({ kind: 'err', text: errMsg });
    } finally {
      setTogglingGateway(false);
    }
  };

  const handleToggleGatewayClick = () => {
    if (gatewaySettingsLoading || togglingGateway) return;
    if (gatewaySettings.upi_direct_enabled) {
      setConfirmDisableOpen(true);
    } else {
      void applyUpiDirectToggle(true);
    }
  };

  const handleOpenInvoice = (s: UpSession) => {
    const amountRs = Number(s.amount_paise) / 100;
    const invItems = extractInvoiceItems(s.items, amountRs);
    const buyer = buyerOf(s);
    const invData: InvoiceData = {
      invoiceNumber: `INV-${displayRef(s)}`,
      orderId: displayRef(s),
      date: s.created_at,
      completedAt: s.completed_at,
      paymentMethod: 'UPI Direct',
      paymentRef: s.customer_utr || s.bank_ref || null,
      status: s.status,
      customer: {
        name: buyer.name || 'Valued Customer',
        email: buyer.email || '',
        userId: s.user_id,
      },
      items: invItems,
      subtotal: amountRs,
      totalAmount: amountRs,
      category: s.category || 'VOUCHER',
    };
    setSelectedInvoice(invData);
    setIsInvoiceOpen(true);
  };


  // The Supabase singleton has persistSession:false and
  // autoRefreshToken:false, and the auth context refreshes only on mount;
  // a tab left open past the ~1h token expiry holds an expired
  // access_token, so tokens are resolved at CALL time:
  //   1. usable cached/context admin token when not force-refreshing
  //      (must belong to expected admin userId).
  //   2. supabase.auth.getSession() — the SDK in-memory session, used
  //      ONLY when it belongs to the same admin (a customer session on
  //      the shared singleton is NEVER lifted onto the admin bearer —
  //      that silently mailed a non-admin identity → 403).
  //   3. supabase.auth.refreshSession() with the cached admin refresh
  //      token (deduplicated via inFlightRefreshRef) — and immediately
  //      synced back via syncSession(data.session) so rotated tokens
  //      stay valid across AdminPaymentsTab, AdminAuthContext, and
  //      localStorage.
  const resolveAdminBearer = useCallback(
    async (forceRefresh = false): Promise<{ token: string; via: 'refresh' | 'cache' } | null> => {
      const current = authRef.current;
      const stored = readStoredAdminCache();
      const expectedUserId = current?.userId ?? stored?.userId;
      const cachedToken = current?.token ?? stored?.token;
      const refreshToken = current?.refreshToken ?? stored?.refreshToken;

      if (!forceRefresh && cachedToken && isJwtUsable(cachedToken, Date.now() / 1000, expectedUserId)) {
        return { token: cachedToken, via: 'cache' };
      }

      if (!forceRefresh) {
        try {
          const { data } = await supabase.auth.getSession();
          const s = data.session;
          if (
            s?.user?.id &&
            expectedUserId &&
            s.user.id === expectedUserId &&
            isJwtUsable(s.access_token, Date.now() / 1000, expectedUserId)
          ) {
            authRef.current = {
              email: s.user.email ?? current?.email ?? stored?.email ?? '',
              userId: s.user.id,
              token: s.access_token,
              refreshToken: s.refresh_token || refreshToken || '',
            };
            syncSession(s);
            return { token: s.access_token, via: 'cache' };
          }
        } catch {
          /* session read rejections fall through to refresh */
        }
      }

      if (refreshToken) {
        if (inFlightRefreshRef.current) {
          return inFlightRefreshRef.current;
        }
        const refreshPromise = (async (): Promise<{ token: string; via: 'refresh' | 'cache' } | null> => {
          try {
            const { data, error } = await supabase.auth.refreshSession({ refresh_token: refreshToken });
            if (error || !data.session?.access_token) {
              // Another context/tab may have already rotated the token into localStorage.
              const latest = readStoredAdminCache();
              if (
                latest?.token &&
                latest.refreshToken &&
                latest.refreshToken !== refreshToken &&
                isJwtUsable(latest.token, Date.now() / 1000, expectedUserId)
              ) {
                authRef.current = {
                  email: latest.email ?? current?.email ?? '',
                  userId: latest.userId ?? expectedUserId ?? '',
                  token: latest.token,
                  refreshToken: latest.refreshToken,
                };
                return { token: latest.token, via: 'cache' };
              }
              return null;
            }
            const refreshedSession = data.session;
            if (
              expectedUserId &&
              refreshedSession.user?.id &&
              refreshedSession.user.id !== expectedUserId
            ) {
              return null;
            }
            const fresh = refreshedSession.access_token;
            if (!isJwtUsable(fresh, Date.now() / 1000, expectedUserId)) {
              return null;
            }
            authRef.current = {
              email: refreshedSession.user?.email ?? current?.email ?? stored?.email ?? '',
              userId: refreshedSession.user?.id ?? expectedUserId ?? '',
              token: fresh,
              refreshToken: refreshedSession.refresh_token || refreshToken,
            };
            syncSession(refreshedSession);
            return { token: fresh, via: 'refresh' };
          } catch {
            return null;
          } finally {
            inFlightRefreshRef.current = null;
          }
        })();
        inFlightRefreshRef.current = refreshPromise;
        return refreshPromise;
      }

      return cachedToken && isJwtUsable(cachedToken, Date.now() / 1000, expectedUserId)
        ? { token: cachedToken, via: 'cache' }
        : null;
    },
    [syncSession]
  );

  // Direct-transport debug (god-directed): makes the human's next console
  // contact decisive. The token itself is never logged in full.
  // TODO: REMOVE once the transport mystery is closed.
  const adminFnDebug = (fn: string, r: { token: string; via: 'refresh' | 'cache' } | null) => {
    console.log(
      `[admin-fn-debug] fn:${fn} resolvedToken:${r ? 'present' : 'none'} ` +
        `len:${r ? r.token.length : 'n/a'} tail:${r ? r.token.slice(-4) : 'n/a'} path:${r ? r.via : 'none'}`
    );
  };

  const restRequest = useCallback(
    async (
      path: string,
      init: RequestInit = {}
    ): Promise<{ ok: boolean; status: number; data: unknown; errorMessage: string | null }> => {
      const { url, anonKey } = getSupabaseRestConfig();
      if (!url || !anonKey) {
        return {
          ok: false,
          status: 0,
          data: null,
          errorMessage: 'Supabase REST configuration is missing.',
        };
      }
      let bearer = await resolveAdminBearer();
      if (!bearer) {
        return {
          ok: false,
          status: 401,
          data: null,
          errorMessage: 'Admin session expired — please sign in again and retry.',
        };
      }

      const send = (token: string) =>
        fetch(`${url}/rest/v1/${path}`, {
          ...init,
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${token}`,
            ...(init.headers ?? {}),
          },
        });

      let res = await send(bearer.token);
      if (res.status === 401) {
        const refreshed = await resolveAdminBearer(true);
        if (refreshed) {
          bearer = refreshed;
          res = await send(bearer.token);
        }
      }

      const text = await res.text().catch(() => '');
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }

      if (!res.ok) {
        const errObj =
          parsed && typeof parsed === 'object'
            ? (parsed as { message?: string; error?: string; details?: string; code?: string })
            : null;
        const msg =
          errObj?.message ||
          errObj?.error ||
          errObj?.details ||
          `Request failed (HTTP ${res.status})`;
        return { ok: false, status: res.status, data: parsed, errorMessage: msg };
      }

      return { ok: true, status: res.status, data: parsed, errorMessage: null };
    },
    [resolveAdminBearer]
  );

  const restRpc = useCallback(
    async (fnName: string, params: Record<string, unknown>) => {
      return restRequest(`rpc/${fnName}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
    },
    [restRequest]
  );

  const load = useCallback(
    async (options?: { preserveMessage?: boolean; silent?: boolean; isPostAction?: boolean }) => {
      const preserveMessage = Boolean(options?.preserveMessage);
      const silent = Boolean(options?.silent);
      const isPostAction = Boolean(options?.isPostAction);

      if (!silent) {
        setLoading(true);
      }

      try {
        const bearer = await resolveAdminBearer();
        if (!bearer) {
          const authErr = 'Admin session expired — please sign in again and retry.';
          setSessions((prev) =>
            reconcileReloadedSessions(prev, {
              ok: false,
              status: 401,
              error: authErr,
            }).sessions
          );
          if (preserveMessage) {
            push(authErr, 'error');
          } else {
            setMessage({ kind: 'err', text: authErr });
          }
          return;
        }

        const res = await restRequest('upi_payment_sessions?select=*&order=created_at.desc', {
          method: 'GET',
        });

        let outcome: ReloadSessionsOutcome;
        if (!res.ok) {
          outcome = {
            ok: false,
            status: res.status,
            error: `Load failed: ${res.errorMessage || `HTTP ${res.status}`}`,
          };
        } else if (!Array.isArray(res.data)) {
          outcome = {
            ok: false,
            status: res.status,
            error: 'Load failed: unexpected response format.',
          };
        } else {
          const rawRows = res.data as UpSession[];
          const proofBearing = filterProofBearingSessions(rawRows);
          const uniqueUserIds = Array.from(
            new Set(proofBearing.map((s) => (s.user_id ?? '').trim()).filter(Boolean))
          );
          const profilePhoneMap: Record<string, string> = {};
          const lookedUpUserIds = new Set<string>();

          if (uniqueUserIds.length > 0) {
            const PROFILE_BATCH_SIZE = 50;
            for (let i = 0; i < uniqueUserIds.length; i += PROFILE_BATCH_SIZE) {
              const chunk = uniqueUserIds.slice(i, i + PROFILE_BATCH_SIZE);
              const inList = chunk.map((id) => encodeURIComponent(id)).join(',');
              try {
                const pRes = await restRequest(
                  `profiles?select=id,phone,contact_phone&id=in.(${inList})`,
                  { method: 'GET' }
                );
                if (pRes.ok && Array.isArray(pRes.data)) {
                  for (const id of chunk) {
                    lookedUpUserIds.add(id);
                  }
                  for (const row of pRes.data as ProfilePhoneRow[]) {
                    const pid = typeof row.id === 'string' ? row.id.trim() : '';
                    if (!pid) continue;
                    const phone = extractProfilePhone(row);
                    if (phone) {
                      profilePhoneMap[pid] = phone;
                    }
                  }
                } else {
                  console.warn(
                    'Profile phone lookup failed (sessions will still render):',
                    pRes.errorMessage || `HTTP ${pRes.status}`
                  );
                }
              } catch (profileErr) {
                console.warn('Profile phone lookup error:', profileErr);
              }
            }
          }

          const orderTargets = proofBearing.filter((s) => s.category !== 'TOPUP');
          const fetchedOrders: LinkedOrderRow[] = [];
          const lookedUpOrderSessionIds = new Set<string>();

          if (orderTargets.length > 0) {
            const ORDER_BATCH_SIZE = 20;
            for (let i = 0; i < orderTargets.length; i += ORDER_BATCH_SIZE) {
              const chunk = orderTargets.slice(i, i + ORDER_BATCH_SIZE);
              const sessionIds = Array.from(
                new Set(chunk.map((s) => (s.id ?? '').trim()).filter(Boolean))
              );
              const sessionOrderIds = Array.from(
                new Set(chunk.map((s) => (s.order_id ?? '').trim()).filter(Boolean))
              );
              const orFilters: string[] = [];
              if (sessionIds.length > 0) {
                const encodedIds = sessionIds.map((id) => encodeURIComponent(id)).join(',');
                orFilters.push(`youpi_payment_id.in.(${encodedIds})`);
                orFilters.push(`upi_payment_id.in.(${encodedIds})`);
                orFilters.push(`razorpay_payment_id.in.(${encodedIds})`);
              }
              if (sessionOrderIds.length > 0) {
                const encodedOrderIds = sessionOrderIds
                  .map((id) => encodeURIComponent(id))
                  .join(',');
                orFilters.push(`youpi_order_id.in.(${encodedOrderIds})`);
                orFilters.push(`upi_order_id.in.(${encodedOrderIds})`);
                orFilters.push(`razorpay_order_id.in.(${encodedOrderIds})`);
              }
              if (orFilters.length === 0) continue;

              try {
                const oRes = await restRequest(
                  `orders?select=id,youpi_payment_id,youpi_order_id,upi_payment_id,upi_order_id,razorpay_payment_id,razorpay_order_id,status,created_at&or=(${orFilters.join(',')})`,
                  { method: 'GET' }
                );
                if (oRes.ok && Array.isArray(oRes.data)) {
                  for (const s of chunk) {
                    lookedUpOrderSessionIds.add(s.id);
                  }
                  for (const row of oRes.data as LinkedOrderRow[]) {
                    fetchedOrders.push(row);
                  }
                } else {
                  console.warn(
                    'Order ID lookup failed (sessions will still render):',
                    oRes.errorMessage || `HTTP ${oRes.status}`
                  );
                }
              } catch (orderErr) {
                console.warn('Order ID lookup error:', orderErr);
              }
            }
          }

          const linkedOrderMap = buildLinkedOrderMap(orderTargets, fetchedOrders);
          const hydratedWithPhones = mergeProfilePhonesIntoSessions(
            rawRows,
            profilePhoneMap,
            lookedUpUserIds
          );
          const hydratedRows = mergeLinkedOrdersIntoSessions(
            hydratedWithPhones,
            linkedOrderMap,
            lookedUpOrderSessionIds
          );

          outcome = {
            ok: true,
            rows: hydratedRows,
            authenticated: true,
            preserveNonEmptyOnEmpty: isPostAction,
          };
        }

        let reconciliationError: string | null = null;
        setSessions((prev) => {
          const reconciled = reconcileReloadedSessions(prev, outcome);
          reconciliationError = reconciled.error;
          return reconciled.sessions;
        });

        if (reconciliationError) {
          if (preserveMessage) {
            push(reconciliationError, 'error');
          } else {
            setMessage({ kind: 'err', text: reconciliationError });
          }
        } else if (!preserveMessage) {
          setMessage(null);
        }
      } catch (err) {
        console.error('Fetch failed', err);
        const errMsg = err instanceof Error ? err.message : 'Failed to load payment sessions.';
        if (preserveMessage) {
          push(`Refresh failed: ${errMsg}`, 'error');
        } else {
          setMessage({ kind: 'err', text: `Load failed: ${errMsg}` });
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [push, resolveAdminBearer, restRequest]
  );

  const reloadAfterAction = useCallback(async () => {
    try {
      await load({ preserveMessage: true, silent: true, isPostAction: true });
    } catch (err) {
      console.error('Post-action refresh failed:', err);
      push(
        err instanceof Error ? `Refresh failed: ${err.message}` : 'Refresh failed after action.',
        'error'
      );
    }
  }, [load, push]);

  useEffect(() => {
    if (authLoading) return;
    void load();
  }, [authLoading, authSession?.userId, load]);

  // HTTP POST straight to the /functions/v1 endpoint — the SDK-level
  // transport (supabase.functions.invoke) is bypassed so any remaining
  // 401/403 is observable at the wire level.
  const fnPost = async (
    fn: string,
    body: unknown
  ): Promise<{ ok: boolean; json: Record<string, unknown> | null; status: number }> => {
    let bearer = await resolveAdminBearer();
    if (!bearer) {
      return { ok: false, json: { error: 'Admin session expired — please sign in again and retry.' }, status: 0 };
    }
    adminFnDebug(fn, bearer);
    const baseUrl = (import.meta.env.VITE_SUPABASE_URL || '')
      .replace(/^http:\/\/(?!localhost|127\.0\.0\.1)/i, 'https://');
    const postWithToken = (token: string) =>
      fetch(`${baseUrl}/functions/v1/${fn}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });

    let res = await postWithToken(bearer.token);
    if (res.status === 401) {
      const refreshed = await resolveAdminBearer(true);
      if (refreshed) {
        bearer = refreshed;
        adminFnDebug(fn, bearer);
        res = await postWithToken(bearer.token);
      }
    }
    const json = await res.json().catch(() => null);
    return { ok: res.ok, json, status: res.status };
  };

  const confirm = async (s: UpSession) => {
    const bankRef = (s.customer_utr ?? '').trim();
    if (!bankRef) {
      setMessage({ kind: 'err', text: 'This session has no customer UTR to confirm against.' });
      return;
    }
    const bearer = await resolveAdminBearer();
    if (!bearer) {
      setMessage({ kind: 'err', text: 'Admin session expired — please sign in again and retry.' });
      return;
    }
    setConfirmingId(s.id);
    setMessage(null);
    try {
      const res = await fnPost('upi-manual-confirm', {
        payment_id: s.id,
        order_id: s.order_id,
        bank_ref: bankRef,
        amount_rupees: Number(s.amount_paise) / 100,
      });
      const json = res.json ?? {};
      if (json && typeof json.error === 'string' && json.error) {
        setMessage({ kind: 'err', text: json.error });
        push(json.error, 'error');
        return;
      }
      if (!res.ok) {
        const errMsg = `Confirmation failed (HTTP ${res.status || 'transport'})`;
        setMessage({ kind: 'err', text: errMsg });
        push(errMsg, 'error');
        return;
      }
      const returnedSession =
        json.session && typeof json.session === 'object'
          ? (json.session as Partial<UpSession>)
          : null;
      const returnedOrderId =
        json.order &&
        typeof json.order === 'object' &&
        typeof (json.order as { id?: unknown }).id === 'string'
          ? ((json.order as { id: string }).id).trim()
          : null;
      setSessions((prev) =>
        applyConfirmResultToSessions(prev, s, {
          session: returnedSession,
          orderId: returnedOrderId,
          bankRef,
        })
      );
      setMessage({ kind: 'ok', text: `Confirmed ${s.order_id} against UTR ${bankRef}. Order recorded.` });
      setConfirmTarget(null);
      await reloadAfterAction();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Confirmation failed unexpectedly.';
      setMessage({ kind: 'err', text: errMsg });
      push(errMsg, 'error');
    } finally {
      setConfirmingId(null);
    }
  };

  const openReject = (s: UpSession) => {
    setRejectTarget(s);
    setRejectRemark('');
    setRejectError(null);
  };

  const submitReject = async () => {
    const remark = rejectRemark.trim();
    if (!rejectTarget) return;
    if (remark.length < 3) {
      const msg = 'Rejection remark is mandatory (min 3 chars).';
      setRejectError(msg);
      push(msg, 'error');
      return;
    }
    if (remark.length > 500) {
      const msg = 'Rejection remark too long (max 500 chars).';
      setRejectError(msg);
      push(msg, 'error');
      return;
    }
    const bearer = await resolveAdminBearer();
    if (!bearer) {
      const msg = 'Admin session expired — please sign in again and retry.';
      setRejectError(msg);
      push(msg, 'error');
      return;
    }
    const target = rejectTarget;
    setRejecting(true);
    setRejectError(null);
    try {
      const res = await fnPost('upi-reject-payment', { payment_id: target.id, remark });
      const json = res.json ?? {};
      if (json && typeof json.error === 'string' && json.error) {
        setRejectError(json.error);
        push(json.error, 'error');
        return;
      }
      if (!res.ok) {
        const errMsg = `Rejection failed (HTTP ${res.status || 'transport'})`;
        setRejectError(errMsg);
        push(errMsg, 'error');
        return;
      }
      const returnedSession =
        json.session && typeof json.session === 'object'
          ? (json.session as Partial<UpSession>)
          : null;
      setSessions((prev) =>
        applyRejectResultToSessions(prev, target, {
          session: returnedSession,
          remark,
        })
      );
      setMessage({ kind: 'ok', text: `Rejected ${target.order_id}: ${remark}` });
      setRejectTarget(null);
      await reloadAfterAction();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Rejection failed unexpectedly.';
      setRejectError(errMsg);
      push(errMsg, 'error');
    } finally {
      setRejecting(false);
    }
  };

  const openRevert = (s: UpSession) => {
    setRevertTarget(s);
    setRevertReason('');
    setRevertError(null);
  };

  const submitRevert = async () => {
    if (!revertTarget) return;
    const s = revertTarget;
    const rawReason = revertReason.trim();
    const effectiveReason = rawReason || 'Approved in error / payment not credited';

    if (effectiveReason.length < 3) {
      const msg = 'Reason for reversion is required (min 3 chars).';
      setRevertError(msg);
      push(msg, 'error');
      return;
    }
    if (effectiveReason.length > 500) {
      const msg = 'Reason too long (max 500 chars).';
      setRevertError(msg);
      push(msg, 'error');
      return;
    }

    const bearer = await resolveAdminBearer();
    if (!bearer) {
      const msg = 'Admin session expired — please sign in again and retry.';
      setRevertError(msg);
      push(msg, 'error');
      return;
    }

    setReverting(true);
    setRevertingId(s.id);
    setRevertError(null);

    try {
      // 1. Dedicated Edge Function upi-revert-payment
      const edgeRes = await fnPost('upi-revert-payment', {
        payment_id: s.id,
        order_id: s.order_id,
        reason: effectiveReason,
      });

      if (edgeRes.ok) {
        const returnedSession =
          edgeRes.json?.session && typeof edgeRes.json.session === 'object'
            ? (edgeRes.json.session as Partial<UpSession>)
            : null;
        setSessions((prev) =>
          applyRevertResultToSessions(prev, s, {
            session: returnedSession,
            reason: effectiveReason,
          })
        );
        setRevertTarget(null);
        push('Session reverted and wallet balance adjusted successfully', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} reverted and wallet balance adjusted successfully.`,
        });
        await reloadAfterAction();
        return;
      }

      // If Edge Function returned a specific functional error (not 404/transport)
      if (edgeRes.status !== 404 && edgeRes.status !== 0 && edgeRes.json && typeof edgeRes.json.error === 'string') {
        setRevertError(edgeRes.json.error);
        push(edgeRes.json.error, 'error');
        return;
      }
      if (edgeRes.status === 401 || edgeRes.status === 403) {
        const msg = `Revert unauthorized (HTTP ${edgeRes.status}). Please sign in again.`;
        setRevertError(msg);
        push(msg, 'error');
        return;
      }

      // 2. Direct atomic execution fallback: RPC admin_revert_payment_session
      const rpcRes = await restRpc('admin_revert_payment_session', {
        p_payment_id: s.id,
        p_reason: effectiveReason,
      });
      const rpcData =
        rpcRes.data && typeof rpcRes.data === 'object'
          ? (rpcRes.data as { ok?: boolean; status?: string })
          : null;

      if (rpcRes.ok && rpcData?.ok) {
        setSessions((prev) =>
          applyRevertResultToSessions(prev, s, {
            status: typeof rpcData.status === 'string' ? rpcData.status : 'REVERTED',
            reason: effectiveReason,
          })
        );
        setRevertTarget(null);
        push('Session reverted and wallet balance adjusted successfully', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} reverted and wallet balance adjusted successfully.`,
        });
        await reloadAfterAction();
        return;
      }

      if (
        !rpcRes.ok &&
        rpcRes.status !== 404 &&
        rpcRes.errorMessage &&
        !/could not find the function|does not exist/i.test(rpcRes.errorMessage)
      ) {
        setRevertError(rpcRes.errorMessage);
        push(rpcRes.errorMessage, 'error');
        return;
      }

      // 3. Fallback: For TOPUP sessions, call existing wallet_debit RPC directly
      const updateSessionAsReverted = async (remarkNote: string) => {
        const completedAt = new Date().toISOString();
        let updRes = await restRequest(`upi_payment_sessions?id=eq.${encodeURIComponent(s.id)}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            status: 'REVERTED',
            bank_ref: null,
            admin_remark: remarkNote,
            completed_at: completedAt,
          }),
        });
        let appliedStatus = 'REVERTED';
        if (!updRes.ok) {
          appliedStatus = 'REJECTED';
          updRes = await restRequest(`upi_payment_sessions?id=eq.${encodeURIComponent(s.id)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'return=representation',
            },
            body: JSON.stringify({
              status: 'REJECTED',
              bank_ref: null,
              admin_remark: remarkNote,
              completed_at: completedAt,
            }),
          });
        }
        const rows = Array.isArray(updRes.data) ? (updRes.data as UpSession[]) : [];
        return {
          ok: updRes.ok,
          errorMessage: updRes.errorMessage,
          updatedRow: rows[0] ?? null,
          appliedStatus,
          completedAt,
        };
      };

      if (s.category === 'TOPUP') {
        const amountPaise = Number(s.amount_paise);
        const debitRes = await restRpc('wallet_debit', {
          p_user: s.user_id,
          p_amount: amountPaise,
          p_category: 'REFUND',
          p_order: s.order_id,
          p_reference: `Reversal of top-up session ${s.order_id}`,
        });

        if (!debitRes.ok) {
          const msg = debitRes.errorMessage || 'Failed to deduct customer wallet balance.';
          setRevertError(msg);
          push(msg, 'error');
          return;
        }
        const balanceAfter = debitRes.data;

        // Also decrement monthly_added_amount in wallets table
        const walletRes = await restRequest(
          `wallets?select=monthly_added_amount&user_id=eq.${encodeURIComponent(s.user_id)}&limit=1`,
          { method: 'GET' }
        );
        const walletRows = Array.isArray(walletRes.data)
          ? (walletRes.data as Array<{ monthly_added_amount?: number | string | null }>)
          : [];
        const currentWallet = walletRows[0] ?? null;

        if (currentWallet) {
          await restRequest(`wallets?user_id=eq.${encodeURIComponent(s.user_id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              monthly_added_amount: Math.max(0, Number(currentWallet.monthly_added_amount || 0) - amountPaise),
              updated_at: new Date().toISOString(),
            }),
          });
        }

        const remarkNote = `Reverted by Admin: ${effectiveReason}`;
        const updResult = await updateSessionAsReverted(remarkNote);

        if (!updResult.ok) {
          const msg = `Session status update failed: ${updResult.errorMessage || 'Unknown error'}`;
          setRevertError(msg);
          push(msg, 'error');
          return;
        }

        setSessions((prev) =>
          applyRevertResultToSessions(prev, s, {
            session: updResult.updatedRow,
            status: updResult.appliedStatus,
            reason: effectiveReason,
            completedAt: updResult.completedAt,
          })
        );
        setRevertTarget(null);
        push('Session reverted and wallet balance adjusted successfully', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} reverted. Customer balance updated to ₹${(Number(balanceAfter) / 100).toFixed(2)}.`,
        });
        await reloadAfterAction();
        return;
      }

      // For non-topup (voucher) sessions:
      const remarkNote = `Reverted by Admin: ${effectiveReason}`;
      const updResult = await updateSessionAsReverted(remarkNote);

      if (!updResult.ok) {
        const msg = `Session update failed: ${updResult.errorMessage || 'Unknown error'}`;
        setRevertError(msg);
        push(msg, 'error');
        return;
      }

      setSessions((prev) =>
        applyRevertResultToSessions(prev, s, {
          session: updResult.updatedRow,
          status: updResult.appliedStatus,
          reason: effectiveReason,
          completedAt: updResult.completedAt,
        })
      );
      setRevertTarget(null);
      push('Session reverted and wallet balance adjusted successfully', 'success');
      setMessage({ kind: 'ok', text: `Session ${displayRef(s)} marked as reverted.` });
      await reloadAfterAction();
    } catch (err) {
      console.error('Revert exception:', err);
      const msg = err instanceof Error ? err.message : 'Reversion failed unexpectedly.';
      setRevertError(msg);
      push(msg, 'error');
    } finally {
      setReverting(false);
      setRevertingId(null);
    }
  };

  const openReopen = (s: UpSession) => {
    setReopenTarget(s);
    setReopenNote('');
    setReopenError(null);
  };
  const handleOpenReopenModal = openReopen;

  const submitReopen = async () => {
    if (!reopenTarget) return;
    const s = reopenTarget;
    const rawNote = reopenNote.trim();
    const effectiveNote = rawNote || 'Approved after review';

    const bearer = await resolveAdminBearer();
    if (!bearer) {
      const msg = 'Admin session expired — please sign in again and retry.';
      setReopenError(msg);
      push(msg, 'error');
      return;
    }

    setReopening(true);
    setReopeningId(s.id);
    setReopenError(null);

    try {
      // 1. Dedicated Edge Function upi-reopen-payment
      const edgeRes = await fnPost('upi-reopen-payment', {
        payment_id: s.id,
        order_id: s.order_id,
        reason: effectiveNote,
      });

      if (edgeRes.ok) {
        const returnedSession =
          edgeRes.json?.session && typeof edgeRes.json.session === 'object'
            ? (edgeRes.json.session as Partial<UpSession>)
            : null;
        const returnedOrderId =
          edgeRes.json?.order &&
          typeof edgeRes.json.order === 'object' &&
          typeof (edgeRes.json.order as { id?: unknown }).id === 'string'
            ? ((edgeRes.json.order as { id: string }).id).trim()
            : null;
        setSessions((prev) =>
          applyReopenResultToSessions(prev, s, {
            session: returnedSession,
            orderId: returnedOrderId,
            note: effectiveNote,
          })
        );
        setReopenTarget(null);
        push('Session approved and processed successfully', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} approved successfully.`,
        });
        await reloadAfterAction();
        return;
      }

      if (edgeRes.status !== 404 && edgeRes.status !== 0 && edgeRes.json && typeof edgeRes.json.error === 'string') {
        setReopenError(edgeRes.json.error);
        push(edgeRes.json.error, 'error');
        return;
      }

      // 2. Direct atomic execution fallback: RPC admin_reopen_payment_session
      const rpcRes = await restRpc('admin_reopen_payment_session', {
        p_payment_id: s.id,
        p_reason: effectiveNote,
      });
      const rpcData =
        rpcRes.data && typeof rpcRes.data === 'object'
          ? (rpcRes.data as { ok?: boolean; status?: string })
          : null;

      if (rpcRes.ok && rpcData?.ok) {
        setSessions((prev) =>
          applyReopenResultToSessions(prev, s, {
            status: typeof rpcData.status === 'string' ? rpcData.status : 'CONFIRMED',
            note: effectiveNote,
          })
        );
        setReopenTarget(null);
        push('Session approved and processed successfully', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} approved successfully.`,
        });
        await reloadAfterAction();
        return;
      }

      const updateSessionAsConfirmed = async () => {
        const completedAt = new Date().toISOString();
        let updRes = await restRequest(`upi_payment_sessions?id=eq.${encodeURIComponent(s.id)}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            status: 'CONFIRMED',
            admin_remark: effectiveNote,
            completed_at: completedAt,
          }),
        });
        let appliedStatus = 'CONFIRMED';
        if (!updRes.ok) {
          appliedStatus = 'SUCCESS';
          updRes = await restRequest(`upi_payment_sessions?id=eq.${encodeURIComponent(s.id)}`, {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Prefer: 'return=representation',
            },
            body: JSON.stringify({
              status: 'SUCCESS',
              admin_remark: effectiveNote,
              completed_at: completedAt,
            }),
          });
        }
        const rows = Array.isArray(updRes.data) ? (updRes.data as UpSession[]) : [];
        return {
          ok: updRes.ok,
          errorMessage: updRes.errorMessage,
          updatedRow: rows[0] ?? null,
          appliedStatus,
          completedAt,
        };
      };

      // 3. Fallback: For TOPUP sessions, call existing wallet_credit RPC directly
      if (s.category === 'TOPUP') {
        const amountPaise = Number(s.amount_paise);
        const creditRes = await restRpc('wallet_credit', {
          p_user: s.user_id,
          p_amount: amountPaise,
          p_reference: `Approved after review: ${s.order_id}`,
          p_order: s.order_id,
        });

        if (!creditRes.ok) {
          const msg = creditRes.errorMessage || 'Failed to credit customer wallet balance.';
          setReopenError(msg);
          push(msg, 'error');
          return;
        }
        const balanceAfter = creditRes.data;

        const updResult = await updateSessionAsConfirmed();
        if (!updResult.ok) {
          const msg = `Session update failed: ${updResult.errorMessage || 'Unknown error'}`;
          setReopenError(msg);
          push(msg, 'error');
          return;
        }

        setSessions((prev) =>
          applyReopenResultToSessions(prev, s, {
            session: updResult.updatedRow,
            status: updResult.appliedStatus,
            note: effectiveNote,
            completedAt: updResult.completedAt,
          })
        );
        setReopenTarget(null);
        push('Session approved and customer wallet credited', 'success');
        setMessage({
          kind: 'ok',
          text: `Session ${displayRef(s)} approved. Customer balance updated to ₹${(Number(balanceAfter) / 100).toFixed(2)}.`,
        });
        await reloadAfterAction();
        return;
      }

      // For non-topup (voucher) sessions:
      const updResult = await updateSessionAsConfirmed();
      if (!updResult.ok) {
        const msg = `Session update failed: ${updResult.errorMessage || 'Unknown error'}`;
        setReopenError(msg);
        push(msg, 'error');
        return;
      }

      // Reconcile order & gift cards
      const totalRupees = Number(s.amount_paise) / 100;
      const orderRes = await restRequest('orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify({
          user_id: s.user_id,
          total_amount: totalRupees,
          status: 'successful',
          youpi_order_id: s.order_id,
          youpi_payment_id: s.id,
          youpi_utr: s.customer_utr || s.bank_ref || null,
          items: s.items,
        }),
      });
      const insertedOrders = Array.isArray(orderRes.data)
        ? (orderRes.data as Array<{ id?: unknown }>)
        : orderRes.data && typeof orderRes.data === 'object'
          ? [orderRes.data as { id?: unknown }]
          : [];
      const createdOrderId =
        typeof insertedOrders[0]?.id === 'string' ? insertedOrders[0].id.trim() : null;

      const items = Array.isArray(s.items) ? s.items : [];
      if (items.length > 0) {
        const seg = () => Math.random().toString(16).slice(2, 6).toUpperCase();
        const rows = items.map((raw) => {
          const it = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {};
          const brandName = String(it.brand_name || it.brand || it.name || 'Gift Card').trim();
          const brandSlug = String(it.brand_slug || it.slug || brandName.toLowerCase().replace(/\s+/g, '-'));
          const denom = Number(it.amount || it.denomination || 0) || totalRupees;
          const qty = Math.max(1, Number(it.quantity || it.qty || 1));
          return {
            session_id: s.order_id,
            user_id: s.user_id,
            brand_slug: brandSlug,
            brand_name: brandName,
            brand_color: String(it.brand_color || '#6b21a8'),
            brand_color2: String(it.brand_color2 || '#3b0764'),
            amount: denom,
            quantity: qty,
            recipient_name: String(it.recipient_name || ''),
            recipient_email: String(it.recipient_email || ''),
            recipient_phone: String(it.recipient_phone || ''),
            message: String(it.message || ''),
            occasion: String(it.occasion || ''),
            gift_card_code: `${seg()}-${seg()}-${seg()}-${seg()}`,
            status: 'active',
            balance: denom * qty,
            issued_under_payment_id: s.id,
          };
        });
        try {
          await restRequest('purchases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(rows),
          });
        } catch (e) {
          console.warn('Could not insert purchases rows:', e);
        }
      }

      setSessions((prev) =>
        applyReopenResultToSessions(prev, s, {
          session: updResult.updatedRow,
          orderId: createdOrderId,
          status: updResult.appliedStatus,
          note: effectiveNote,
          completedAt: updResult.completedAt,
        })
      );
      setReopenTarget(null);
      push('Session approved and gift card order fulfilled', 'success');
      setMessage({ kind: 'ok', text: `Session ${displayRef(s)} approved and order fulfilled.` });
      await reloadAfterAction();
    } catch (err) {
      console.error('Re-approval exception:', err);
      const msg = err instanceof Error ? err.message : 'Re-approval failed unexpectedly.';
      setReopenError(msg);
      push(msg, 'error');
    } finally {
      setReopening(false);
      setReopeningId(null);
    }
  };

  const openProofPreview = async (s: UpSession) => {
    const proofPath = (s.proof_path ?? '').trim();
    if (!proofPath) return;
    setPreviewLoading(true);
    setPreviewError(null);
    setProofPreview(null);

    try {
      let bearer = await resolveAdminBearer();
      if (!bearer) {
        const msg = 'Admin session expired — please sign in again and retry.';
        setPreviewError(msg);
        push(msg, 'error');
        return;
      }

      const { url, anonKey } = getSupabaseRestConfig();
      const normalizedPath = proofPath.replace(/^\/+/, '');
      const encodedPath = normalizedPath
        .split('/')
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join('/');

      let signedUrl: string | null = null;
      let restErrMsg: string | null = null;

      if (url && anonKey && encodedPath) {
        const requestSign = (token: string) =>
          fetch(`${url}/storage/v1/object/sign/upi-payment-proofs/${encodedPath}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              apikey: anonKey,
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ expiresIn: 60 }),
          });

        let res = await requestSign(bearer.token);
        if (res.status === 401) {
          const refreshed = await resolveAdminBearer(true);
          if (refreshed) {
            bearer = refreshed;
            res = await requestSign(bearer.token);
          }
        }

        const payload = (await res.json().catch(() => null)) as
          | { signedURL?: string; signedUrl?: string; error?: string; message?: string }
          | null;

        if (res.ok && payload) {
          const rawSigned = payload.signedURL ?? payload.signedUrl ?? '';
          if (rawSigned) {
            if (/^https?:\/\//i.test(rawSigned)) {
              signedUrl = rawSigned;
            } else if (rawSigned.startsWith('/storage/v1/')) {
              signedUrl = `${url}${rawSigned}`;
            } else if (rawSigned.startsWith('/')) {
              signedUrl = `${url}/storage/v1${rawSigned}`;
            } else {
              signedUrl = `${url}/storage/v1/${rawSigned}`;
            }
          }
        } else if (payload) {
          restErrMsg = payload.message || payload.error || `Failed to load screenshot (HTTP ${res.status})`;
        } else {
          restErrMsg = `Failed to load screenshot (HTTP ${res.status})`;
        }
      }

      if (!signedUrl) {
        const { data, error } = await supabase.storage
          .from('upi-payment-proofs')
          .createSignedUrl(proofPath, 60);
        if (!error && data?.signedUrl) {
          signedUrl = data.signedUrl;
        } else {
          const msg = restErrMsg || error?.message || 'Could not open the screenshot.';
          setPreviewError(msg);
          push(msg, 'error');
          return;
        }
      }

      setProofPreview({ url: signedUrl, path: proofPath });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not open the screenshot.';
      setPreviewError(msg);
      push(msg, 'error');
    } finally {
      setPreviewLoading(false);
    }
  };

  const inDateRange = useCallback(
    (iso: string | null) => {
      if (dateMode === 'all') return true;
      const day = localDay(iso);
      if (day === null) return false;
      if (dateMode === 'today' || dateMode === 'yesterday') {
        const now = new Date();
        const offset = dateMode === 'today' ? 0 : 1;
        const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset).getTime();
        return day === target;
      }
      if (dateMode === 'week') {
        const now = new Date();
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
        return day >= start && day <= new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      }
      const from = customFrom ? new Date(customFrom + 'T00:00:00').getTime() : null;
      const to = customTo ? new Date(customTo + 'T00:00:00').getTime() : null;
      if (from !== null && day < from) return false;
      if (to !== null && day > to) return false;
      return from !== null || to !== null;
    },
    [dateMode, customFrom, customTo]
  );

  const inStatusMatch = useCallback(
    (s: UpSession) => {
      const status = s.status;
      const hasUtr = Boolean((s.customer_utr ?? '').trim());
      const hasProof = hasSessionProofPath(s);

      if (statusFilter === 'all') {
        return isProofBearingSession(s);
      }
      if (statusFilter === 'pending') {
        return (status === 'PENDING_VERIFICATION' || status === 'INITIATED' || status === 'ACTIVE') && (hasUtr || hasProof);
      }
      if (statusFilter === 'success') return status === 'SUCCESS' || status === 'CONFIRMED' || status === 'DELIVERED';
      if (statusFilter === 'rejected') return status === 'REJECTED';
      if (statusFilter === 'reverted') return status === 'REVERTED';
      return true;
    },
    [statusFilter]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (!isProofBearingSession(s)) {
        return false;
      }
      if (!inStatusMatch(s)) return false;
      if (!inDateRange(s.created_at)) return false;
      if (!q) return true;
      return matchesSessionSearch(s, q);
    });
  }, [sessions, search, inStatusMatch, inDateRange]);

  const stats = useMemo(() => computeUpiDailyStats(sessions), [sessions]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const visible = useMemo(
    () => filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize),
    [filtered, currentPage, pageSize]
  );

  const selectedPendingCount = useMemo(() => {
    return sessions.filter(
      (s) =>
        selectedIds.has(s.id) &&
        (s.status === 'INITIATED' || s.status === 'ACTIVE' || s.status === 'PENDING_VERIFICATION') &&
        Boolean((s.customer_utr ?? '').trim())
    ).length;
  }, [sessions, selectedIds]);

  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allSelected = visible.length > 0 && visible.every((s) => next.has(s.id));
      if (allSelected) {
        for (const s of visible) {
          next.delete(s.id);
        }
      } else {
        for (const s of visible) {
          next.add(s.id);
        }
      }
      return next;
    });
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleBatchConfirm = async () => {
    const targets = sessions.filter(
      (s) => selectedIds.has(s.id) && (s.customer_utr ?? '').trim()
    );
    if (targets.length === 0) {
      setMessage({
        kind: 'err',
        text: 'None of the selected sessions have a customer UTR available to confirm.',
      });
      return;
    }
    const bearer = await resolveAdminBearer();
    if (!bearer) {
      const msg = 'Admin session expired — please sign in again and retry.';
      setMessage({ kind: 'err', text: msg });
      push(msg, 'error');
      return;
    }

    setBatchBusy(true);
    setBatchAction('confirm');
    setMessage(null);
    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];
    const succeeded: Array<{
      target: UpSession;
      bankRef: string;
      session: Partial<UpSession> | null;
      orderId: string | null;
    }> = [];

    try {
      for (const s of targets) {
        const bankRef = (s.customer_utr ?? '').trim();
        const res = await fnPost('upi-manual-confirm', {
          payment_id: s.id,
          order_id: s.order_id,
          bank_ref: bankRef,
          amount_rupees: Number(s.amount_paise) / 100,
        });
        if (res.ok) {
          successCount++;
          const returnedSession =
            res.json?.session && typeof res.json.session === 'object'
              ? (res.json.session as Partial<UpSession>)
              : null;
          const returnedOrderId =
            res.json?.order &&
            typeof res.json.order === 'object' &&
            typeof (res.json.order as { id?: unknown }).id === 'string'
              ? ((res.json.order as { id: string }).id).trim()
              : null;
          succeeded.push({ target: s, bankRef, session: returnedSession, orderId: returnedOrderId });
        } else {
          failCount++;
          const json = res.json ?? {};
          const errText = typeof json.error === 'string' ? json.error : `HTTP ${res.status || 'transport'}`;
          errors.push(`${s.order_id}: ${errText}`);
        }
      }

      if (succeeded.length > 0) {
        setSessions((prev) => {
          let next = prev;
          for (const item of succeeded) {
            next = applyConfirmResultToSessions(next, item.target, {
              session: item.session,
              orderId: item.orderId,
              bankRef: item.bankRef,
            });
          }
          return next;
        });
      }

      clearSelection();

      if (failCount === 0) {
        setMessage({
          kind: 'ok',
          text: `Successfully confirmed ${successCount} session${successCount === 1 ? '' : 's'}.`,
        });
      } else {
        setMessage({
          kind: successCount > 0 ? 'ok' : 'err',
          text: `Batch confirm finished: ${successCount} succeeded, ${failCount} failed. ${errors.slice(0, 2).join('; ')}`,
        });
      }

      if (succeeded.length > 0) {
        await reloadAfterAction();
      }
    } finally {
      setBatchBusy(false);
      setBatchAction(null);
    }
  };

  const handleBatchReject = async () => {
    const remark = batchRejectRemark.trim();
    if (remark.length < 3) {
      const msg = 'Rejection remark is mandatory (min 3 chars).';
      setBatchRejectError(msg);
      push(msg, 'error');
      return;
    }
    if (remark.length > 500) {
      const msg = 'Rejection remark too long (max 500 chars).';
      setBatchRejectError(msg);
      push(msg, 'error');
      return;
    }
    const targets = sessions.filter(
      (s) =>
        selectedIds.has(s.id) &&
        (s.status === 'INITIATED' || s.status === 'ACTIVE' || s.status === 'PENDING_VERIFICATION')
    );
    if (targets.length === 0) {
      setBatchRejectError('No pending sessions selected to reject.');
      return;
    }
    const bearer = await resolveAdminBearer();
    if (!bearer) {
      const msg = 'Admin session expired — please sign in again and retry.';
      setBatchRejectError(msg);
      push(msg, 'error');
      return;
    }

    setBatchBusy(true);
    setBatchAction('reject');
    setBatchRejectError(null);
    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];
    const succeeded: Array<{ target: UpSession; session: Partial<UpSession> | null }> = [];

    try {
      for (const s of targets) {
        const res = await fnPost('upi-reject-payment', { payment_id: s.id, remark });
        if (res.ok) {
          successCount++;
          const returnedSession =
            res.json?.session && typeof res.json.session === 'object'
              ? (res.json.session as Partial<UpSession>)
              : null;
          succeeded.push({ target: s, session: returnedSession });
        } else {
          failCount++;
          const json = res.json ?? {};
          const errText = typeof json.error === 'string' ? json.error : `HTTP ${res.status || 'transport'}`;
          errors.push(`${s.order_id}: ${errText}`);
        }
      }

      if (succeeded.length > 0) {
        setSessions((prev) => {
          let next = prev;
          for (const item of succeeded) {
            next = applyRejectResultToSessions(next, item.target, {
              session: item.session,
              remark,
            });
          }
          return next;
        });
      }

      setBatchRejectOpen(false);
      clearSelection();

      if (failCount === 0) {
        setMessage({
          kind: 'ok',
          text: `Successfully rejected ${successCount} session${successCount === 1 ? '' : 's'}: ${remark}`,
        });
      } else {
        setMessage({
          kind: successCount > 0 ? 'ok' : 'err',
          text: `Batch reject finished: ${successCount} succeeded, ${failCount} failed. ${errors.slice(0, 2).join('; ')}`,
        });
      }

      if (succeeded.length > 0) {
        await reloadAfterAction();
      }
    } finally {
      setBatchBusy(false);
      setBatchAction(null);
    }
  };
  const showingFrom = filtered.length === 0 ? 0 : (currentPage - 1) * pageSize + 1;
  const showingTo = Math.min(currentPage * pageSize, filtered.length);

  const pageButtons: (number | 'gap')[] = useMemo(() => {
    const nums = new Set(
      [1, currentPage - 1, currentPage, currentPage + 1, pageCount].filter((n) => n >= 1 && n <= pageCount)
    );
    const sorted = [...nums].sort((a, b) => a - b);
    const out: (number | 'gap')[] = [];
    let prev = 0;
    for (const n of sorted) {
      if (n - prev > 1) out.push('gap');
      out.push(n);
      prev = n;
    }
    return out;
  }, [currentPage, pageCount]);

  const exportCsv = () => {
    const header = [
      'created_at',
      'order_id',
      'gk_order_id',
      'linked_order_id',
      'payment_session_id',
      'status',
      'category',
      'amount_rupees',
      'buyer_name',
      'buyer_email',
      'buyer_phone',
      'user_id',
      'customer_utr',
      'verified_utr',
      'admin_remark',
      'completed_at',
    ];
    const rows = filtered.map((s) => {
      const buyer = buyerOf(s);
      const linkedOrderId = resolveLinkedOrderId(s);
      const gkOrderId = formatLinkedOrderDisplay(linkedOrderId);
      return [
        s.created_at,
        s.order_id,
        gkOrderId,
        linkedOrderId,
        s.id,
        s.status,
        s.category,
        (Number(s.amount_paise) / 100).toFixed(2),
        buyer.name,
        buyer.email,
        formatCustomerPhone(buyer.phone),
        s.user_id,
        s.customer_utr ?? '',
        s.bank_ref ?? '',
        s.admin_remark ?? '',
        s.completed_at ?? '',
      ];
    });
    const csv = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `upi-direct-daily-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const topSelectClass =
    'rounded-lg border border-slate-200 py-2 px-3 text-xs outline-none focus:border-slate-400';

  return (
    <div className="bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 max-w-full overflow-hidden">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-emerald-600" /> UPI Direct Payments
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Confirm a session when you've verified the credit in your bank against the customer's UTR. Toggle the gateway ON/OFF anytime; pending sessions remain actionable.
          </p>
        </div>
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="inline-flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50/90 px-3 py-1.5">
            <span className="text-xs font-semibold text-slate-700">UPI Direct Gateway:</span>
            {gatewaySettingsLoading ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-500">
                <Loader2 className="h-3 w-3 animate-spin" /> Loading
              </span>
            ) : gatewaySettings.upi_direct_enabled ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                <CheckCircle2 className="h-3 w-3" /> Active
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 border border-rose-200 px-2 py-0.5 text-[11px] font-bold text-rose-700">
                <XCircle className="h-3 w-3" /> Disabled
              </span>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={gatewaySettings.upi_direct_enabled}
              aria-label="Toggle UPI Direct Gateway"
              disabled={gatewaySettingsLoading || togglingGateway}
              onClick={handleToggleGatewayClick}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-1 disabled:opacity-50 disabled:cursor-not-allowed ${
                gatewaySettings.upi_direct_enabled ? 'bg-emerald-600' : 'bg-slate-300'
              }`}
            >
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                  gatewaySettings.upi_direct_enabled ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
          <button
            onClick={() => {
              void load();
              void loadGatewaySettings();
            }}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-slate-900 rounded-lg border border-slate-200 px-3 py-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading || gatewaySettingsLoading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {!gatewaySettingsLoading && !gatewaySettings.upi_direct_enabled && (
        <div className="mt-3 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50/80 px-3.5 py-2.5 text-xs text-rose-800">
          <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />
          <div>
            <span className="font-bold">UPI Direct Gateway is currently DISABLED.</span>{' '}
            Customers cannot start new UPI Direct payments on Checkout or Wallet Top-Up. Existing pending transactions below remain fully actionable for verification, confirmation, reversion, reopening, or rejection.
          </div>
        </div>
      )}

      {/* Daily stats bar (all proof-bearing sessions of today — day stats, not table stats) */}
      <div className="mt-4 grid grid-cols-2 gap-2 md:grid-cols-4 lg:grid-cols-7">
        <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">Created today</p>
          <p className="text-sm font-bold text-slate-900">{stats.created}</p>
        </div>
        <div className="rounded-xl border border-emerald-100 bg-emerald-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-emerald-500">Confirmed today</p>
          <p className="text-sm font-bold text-emerald-700">{inr(stats.confirmedPaise / 100)}</p>
        </div>
        <div className="rounded-xl border border-amber-100 bg-amber-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-amber-500">Pending today</p>
          <p className="text-sm font-bold text-amber-700">{stats.pending}</p>
        </div>
        <div className="rounded-xl border border-rose-100 bg-rose-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-rose-500">Rejected today</p>
          <p className="text-sm font-bold text-rose-700">{stats.rejected}</p>
        </div>
        <div className="rounded-xl border border-orange-100 bg-orange-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-orange-500">Reverted today</p>
          <p className="text-sm font-bold text-orange-700">{stats.reverted}</p>
        </div>
        <div className="rounded-xl border border-sky-100 bg-sky-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-sky-500">Top-ups today</p>
          <p className="text-sm font-bold text-sky-700">{stats.topups}</p>
        </div>
        <div className="rounded-xl border border-sky-100 bg-sky-50 px-3 py-2">
          <p className="text-[10px] font-bold uppercase tracking-wide text-sky-500">Top-up amount (confirmed)</p>
          <p className="text-sm font-bold text-sky-700">{inr(stats.topupsConfirmedPaise / 100)}</p>
        </div>
        <button
          onClick={exportCsv}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[11px] font-bold text-slate-600 hover:bg-slate-50"
        >
          <Download className="h-3.5 w-3.5" /> Export Daily Report (CSV)
        </button>
      </div>

      {/* Search + status filter + date filter + rows-per-page (combined AND) */}
      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex-1 min-w-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search #GK- order id, session ref, UTR, customer name/email/mobile…"
            className="w-full rounded-lg border border-slate-200 py-2 pl-9 pr-3 text-xs outline-none focus:border-slate-400"
          />
        </div>
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as StatusFilter);
              setPage(1);
            }}
            className={`${topSelectClass} shrink-0`}
          >
            <option value="all">All Status</option>
            <option value="pending">Pending Verification</option>
            <option value="success">Confirmed / Success</option>
            <option value="rejected">Rejected</option>
            <option value="reverted">Reverted</option>
          </select>
          <select
            value={dateMode}
            onChange={(e) => {
              setDateMode(e.target.value as DateMode);
              setPage(1);
            }}
            className={`${topSelectClass} shrink-0`}
          >
            <option value="all">All Dates</option>
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="week">Last 7 Days</option>
            <option value="custom">Custom</option>
          </select>
          {dateMode === 'custom' && (
            <input
              type="date"
              value={customFrom}
              max={customTo || undefined}
              onChange={(e) => {
                setCustomFrom(e.target.value);
                setPage(1);
              }}
              className={`${topSelectClass} w-36`}
            />
          )}
          {dateMode === 'custom' && (
            <input
              type="date"
              value={customTo}
              min={customFrom || undefined}
              onChange={(e) => {
                setCustomTo(e.target.value);
                setPage(1);
              }}
              className={`${topSelectClass} w-36 shrink-0`}
            />
          )}
          <select
            title="Items per page"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="text-xs px-2.5 py-1.5 border border-gray-200 rounded-lg bg-white text-gray-700 font-medium hover:border-gray-300 focus:outline-none focus:ring-1 focus:ring-emerald-500 shrink-0"
          >
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n} / page
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Bulk actions bar */}
      {selectedIds.size > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-bold text-emerald-900">
              {selectedIds.size} session{selectedIds.size === 1 ? '' : 's'} selected
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => void handleBatchConfirm()}
              disabled={batchBusy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {batchBusy && batchAction === 'confirm' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5" />
              )}
              Batch Confirm
            </button>
            <button
              onClick={() => {
                setBatchRejectOpen(true);
                setBatchRejectRemark('');
                setBatchRejectError(null);
              }}
              disabled={batchBusy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {batchBusy && batchAction === 'reject' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <XCircle className="h-3.5 w-3.5" />
              )}
              Batch Reject
            </button>
            <button
              onClick={clearSelection}
              disabled={batchBusy}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Clear Selection
            </button>
          </div>
        </div>
      )}

      {message && (
        <div
          className={`mt-3 text-xs font-semibold rounded-lg px-3 py-2 ${
            message.kind === 'ok'
              ? 'bg-emerald-50 text-emerald-700'
              : 'bg-rose-50 text-rose-700'
          }`}
        >
          <p>{message.text}</p>
          {message.kind === 'err' && (
            <p className="mt-1 text-[11px] font-normal text-slate-500">
              Admin identity: <span className="font-mono">{authSession?.email || '—'}</span>
            </p>
          )}
        </div>
      )}

      {loading ? (
        <div className="grid gap-2 mt-4">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="h-12 rounded-xl shimmer" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <p className="mt-4 text-xs text-slate-500">{sessions.length === 0 ? 'No proof-bearing sessions yet.' : 'No sessions match these filters.'}</p>
      ) : (
        <>
          <div className="mt-4 overflow-x-auto w-full rounded-xl border border-slate-200 px-4 pb-4 pt-3">
            <table className="w-full min-w-[1050px] text-left text-xs table-fixed">
              <thead>
                <tr className="bg-slate-50">
                  <th className="w-[80px] shrink-0 px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400 whitespace-nowrap rounded-l-lg">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={visible.length > 0 && visible.every((s) => selectedIds.has(s.id))}
                        onChange={toggleSelectAll}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                        aria-label="Select all"
                      />
                      <span>S. No.</span>
                    </div>
                  </th>
                  <th className="w-[18%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400">User / Customer</th>
                  <th className="w-[19%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400">Reference</th>
                  <th className="w-[15%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400">Order / Item</th>
                  <th className="w-[8%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400 text-left">Amount</th>
                  <th className="w-[14%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400">Date &amp; Time</th>
                  <th className="w-[12%] px-3 py-2 text-[10px] font-bold uppercase tracking-wide text-slate-400">UTR &amp; Proof</th>
                  <th className="w-[14%] min-w-[160px] px-3 py-2 pr-4 text-[10px] font-bold uppercase tracking-wide text-slate-400 text-right md:text-center rounded-r-lg">Actions</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((s, index) => {
                  const buyer = buyerOf(s);
                  const formattedPhone = formatCustomerPhone(buyer.phone);
                  const linkedOrderId = resolveLinkedOrderId(s);
                  const linkedOrderDisplay = formatLinkedOrderDisplay(linkedOrderId);
                  const items = itemsOf(s);
                  const displayIndex = filtered.length - ((currentPage - 1) * pageSize + index);
                  return (
                    <tr key={s.id} className={`border-t border-slate-100 align-top ${selectedIds.has(s.id) ? 'bg-emerald-50/40' : ''}`}>
                      <td className="w-[80px] shrink-0 px-3 py-3 whitespace-nowrap text-slate-500">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(s.id)}
                            onChange={() => toggleSelect(s.id)}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                            aria-label={`Select session ${s.order_id}`}
                          />
                          <span className="font-mono text-xs text-slate-600">
                            {displayIndex}
                          </span>
                        </div>
                      </td>
                      <td className="w-[18%] px-3 py-3">
                        {buyer.name ? (
                          <p className="truncate font-semibold text-slate-600" title={buyer.name}>{buyer.name}</p>
                        ) : (
                          <p className="truncate font-semibold text-slate-400">Unnamed customer</p>
                        )}
                        <p className="break-all text-[11px] text-slate-500">{buyer.email || '—'}</p>
                        {formattedPhone ? (
                          <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-slate-600">
                            <Phone className="h-3 w-3 shrink-0 text-slate-400" />
                            <span className="truncate font-mono" title={formattedPhone}>{formattedPhone}</span>
                          </p>
                        ) : (
                          <p className="mt-0.5 text-[11px] text-slate-400">No mobile</p>
                        )}
                      </td>
                      <td className="w-[19%] px-3 py-3">
                        <p className="truncate font-bold text-slate-900" title={displayRef(s)}>{displayRef(s)}</p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              s.status === 'INITIATED' || s.status === 'ACTIVE' || s.status === 'PENDING_VERIFICATION'
                                ? 'bg-amber-100 text-amber-800'
                                : (statusStyle[s.status] ?? 'bg-slate-100 text-slate-600')
                            }`}
                          >
                            {s.status === 'INITIATED' || s.status === 'ACTIVE' || s.status === 'PENDING_VERIFICATION' ? 'PENDING VERIFICATION' : s.status}
                            {s.verification_level === 'MANUAL' ? ' · manual' : s.verification_level === 'GMAIL' ? ' · observer' : ''}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                              s.category === 'TOPUP'
                                ? 'bg-sky-100 text-sky-700'
                                : 'bg-purple-100 text-purple-700'
                            }`}
                          >
                            {s.category === 'TOPUP' ? 'TOPUP' : 'VOUCHER'}
                          </span>
                        </p>
                      </td>
                      <td className="w-[15%] px-3 py-3">
                        {s.category === 'TOPUP' ? (
                          <>
                            <p className="truncate font-medium text-slate-700" title="GyftKart Wallet">
                              GyftKart Wallet
                            </p>
                            <p className="mt-0.5 truncate font-mono text-[11px] text-slate-500" title={s.order_id}>
                              {topupRef(s)}
                            </p>
                          </>
                        ) : (
                          <>
                            {items.length === 0 ? (
                              <p className="text-[11px] text-slate-400">—</p>
                            ) : (
                              <p className="truncate text-[11px] text-slate-600" title={items.map((it) => `${it.label} (${it.size})`).join(' · ')}>
                                {items.slice(0, 2).map((it) => `${it.label} · ${it.size}`).join('  ·  ')}
                                {items.length > 2 ? ` · +${items.length - 2} more` : ''}
                              </p>
                            )}
                            {linkedOrderDisplay ? (
                              <p className="mt-1 flex items-center gap-1 text-[11px]">
                                <span className="shrink-0 text-slate-500">Order ID:</span>
                                <span
                                  className="inline-flex items-center rounded border border-slate-200/80 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-800"
                                  title={`Order UUID: ${linkedOrderId} · Session: ${s.order_id}`}
                                >
                                  {linkedOrderDisplay}
                                </span>
                              </p>
                            ) : (
                              <p
                                className="mt-1 truncate text-[11px] font-medium text-slate-400"
                                title={`No order row generated yet · Session: ${s.order_id}`}
                              >
                                Order: Pending
                              </p>
                            )}
                          </>
                        )}
                      </td>
                      <td className="w-[8%] whitespace-nowrap px-3 py-3 font-semibold text-slate-900 text-left">
                        {inr(Number(s.amount_paise) / 100)}
                      </td>
                      <td className="w-[14%] px-3 py-3">
                        <p className="text-[11px] text-slate-500">
                          <span className="font-semibold text-slate-600">Created</span>{' '}
                          <span className="whitespace-nowrap text-slate-900">{formatDateTime(s.created_at)}</span>
                        </p>
                        {s.completed_at && (
                          <p className="text-[11px] text-slate-500">
                            <span className="font-semibold text-slate-600">Completed</span>{' '}
                            <span className="whitespace-nowrap text-slate-900">{formatDateTime(s.completed_at)}</span>
                          </p>
                        )}
                      </td>
                      <td className="w-[12%] px-3 py-3">
                        {s.customer_utr ? (
                          <p className="break-all font-mono text-[11px] font-semibold text-slate-900">{s.customer_utr}</p>
                        ) : (
                          <p className="text-[11px] text-slate-400">—</p>
                        )}
                        {(s.status === 'SUCCESS' ||
                          s.status === 'CONFIRMED' ||
                          s.status === 'SUCCESS-manual' ||
                          (Boolean(s.bank_ref) && s.status !== 'REVERTED' && s.status !== 'REJECTED')) && (
                          <p className="mt-0.5 text-[11px] font-semibold text-emerald-700" title={s.bank_ref ? `Bank Ref: ${s.bank_ref}` : undefined}>
                            Approve
                          </p>
                        )}
                        {hasSessionProofPath(s) && (
                          <button
                            onClick={() => void openProofPreview(s)}
                            disabled={previewLoading}
                            title="View screenshot"
                            className="mt-1 inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[10px] font-bold text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-70"
                          >
                            {previewLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Eye className="h-3 w-3" />}
                            View screenshot
                          </button>
                        )}
                        {s.admin_remark && (
                          <p className="mt-1 text-[11px] font-semibold text-rose-600">
                            {s.admin_remark.replace(/^Remark:\s*/i, '')}
                          </p>
                        )}
                      </td>
                      <td className="w-[14%] min-w-[160px] px-3 py-3 pr-4 text-right md:text-center">
                        {(s.status === 'ACTIVE' || s.status === 'INITIATED' || s.status === 'PENDING_VERIFICATION') ? (
                          <div className="flex items-center justify-end md:justify-center gap-1.5 pr-2 shrink-0 whitespace-nowrap">
                            <button
                              onClick={() => setConfirmTarget(s)}
                              disabled={confirmingId === s.id || !s.customer_utr}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs whitespace-nowrap font-medium text-white hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Confirm
                            </button>
                            <button
                              onClick={() => openReject(s)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-rose-600 px-2.5 py-1 text-xs whitespace-nowrap font-medium text-white hover:bg-rose-700"
                            >
                              <XCircle className="h-3.5 w-3.5" />
                              Reject
                            </button>
                          </div>
                        ) : (s.status === 'CONFIRMED' || s.status === 'SUCCESS' || s.status === 'SUCCESS-manual') ? (
                          <div className="flex items-center justify-end md:justify-center pr-2 shrink-0 whitespace-nowrap gap-1.5">
                            <button
                              onClick={() => handleOpenInvoice(s)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs whitespace-nowrap font-semibold text-slate-700 hover:bg-slate-50 hover:text-brand-700 hover:border-brand-300 transition-colors shadow-xs"
                              title="View and download tax invoice"
                            >
                              <FileText className="h-3.5 w-3.5 text-brand-600" />
                              Invoice
                            </button>
                            <button
                              onClick={() => openRevert(s)}
                              disabled={revertingId === s.id}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs whitespace-nowrap font-semibold text-amber-700 hover:bg-amber-100 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                              title="Revert / Rollback confirmed payment session"
                            >
                              {revertingId === s.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-600" />
                              ) : (
                                <RotateCcw className="h-3.5 w-3.5 text-amber-600" />
                              )}
                              Revert
                            </button>
                          </div>
                        ) : s.status === 'REJECTED' ? (
                          <div className="flex items-center justify-end md:justify-center pr-2 shrink-0 whitespace-nowrap">
                            <button
                              onClick={() => handleOpenReopenModal(s)}
                              disabled={reopeningId === s.id}
                              className="px-2.5 py-1 text-xs font-semibold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-md transition disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              Reopen
                            </button>
                          </div>
                        ) : s.status === 'REVERTED' ? (
                          <div className="flex items-center justify-end md:justify-center gap-1.5 pr-2 shrink-0 whitespace-nowrap">
                            <button
                              onClick={() => setConfirmTarget(s)}
                              disabled={confirmingId === s.id || !(s.customer_utr ?? '').trim()}
                              title={
                                !(s.customer_utr ?? '').trim()
                                  ? 'Customer UTR required to confirm'
                                  : 'Confirm reverted payment session'
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-xs whitespace-nowrap font-medium text-white hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Confirm
                            </button>
                            <button
                              onClick={() => openReject(s)}
                              disabled={rejecting && rejectTarget?.id === s.id}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-rose-600 px-2.5 py-1 text-xs whitespace-nowrap font-medium text-white hover:bg-rose-700 disabled:opacity-60 disabled:cursor-not-allowed"
                            >
                              <XCircle className="h-3.5 w-3.5" />
                              Reject
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center justify-end md:justify-center pr-2">
                            <span className="whitespace-nowrap text-xs text-gray-400">No action</span>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination footer (rows-per-page selects live in the top filter bar) */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <p>
              Showing {showingFrom}–{showingTo} of {filtered.length} results
              {sessions.length >= FETCH_CAP ? ' (showing latest 500)' : ''}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                onClick={() => setPage(currentPage - 1)}
                disabled={currentPage <= 1}
                className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 px-2 py-1 font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> Previous
              </button>
              {pageButtons.map((p, i) =>
                p === 'gap' ? (
                  <span key={`gap-${i}`} className="px-0.5">…</span>
                ) : (
                  <button
                    key={p}
                    onClick={() => setPage(p)}
                    className={`min-w-[1.75rem] rounded-lg px-1.5 py-1 font-bold ${
                      p === currentPage
                        ? 'bg-emerald-600 text-white'
                        : 'border border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {p}
                  </button>
                )
              )}
              <button
                onClick={() => setPage(currentPage + 1)}
                disabled={currentPage >= pageCount}
                className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 px-2 py-1 font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Next <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </>
      )}

      {/* Screenshot preview modal (signed URL, valid 60s) */}
      {previewError && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4" onClick={() => setPreviewError(null)}>
          <div className="w-full max-w-sm rounded-2xl bg-white p-5 text-center shadow-xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-xs font-semibold text-rose-600">{previewError}</p>
            <button
              onClick={() => setPreviewError(null)}
              className="mt-3 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
            >
              Close
            </button>
          </div>
        </div>
      )}
      {(proofPreview || previewLoading) && !previewError && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4"
          onClick={() => !previewLoading && setProofPreview(null)}
        >
          <div className="max-h-[85vh] w-full max-w-xl overflow-auto rounded-2xl bg-white p-4 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-xs font-bold text-slate-900">{proofPreview?.path}</p>
              <button
                onClick={() => setProofPreview(null)}
                disabled={previewLoading}
                className="rounded-lg px-2 py-1 text-xs font-semibold text-slate-500 hover:bg-slate-100"
              >
                Close
              </button>
            </div>
            {previewLoading ? (
              <div className="mt-4 grid place-items-center py-8">
                <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
              </div>
            ) : (
              <>
                <img src={proofPreview!.url} alt="Payment proof screenshot" className="mx-auto max-h-[70vh] rounded-xl" />
                <p className="mt-2 text-center">
                  <a
                    href={proofPreview!.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-semibold text-brand-700 hover:text-brand-800"
                  >
                    open in new tab
                  </a>
                </p>
              </>
            )}
          </div>
        </div>
      )}

      {/* Confirm modal (keyed to the session row, safe across search/filters) */}
      {confirmTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4" onClick={() => !confirmingId && setConfirmTarget(null)}>
          <div
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-slate-900">Confirm Payment Verification</h3>
            <p className="mt-0.5 text-[11px] text-slate-500">
              I've checked my bank statement / app and verified the customer's credit against the UTR they reported.
            </p>
            <div className="mt-3 space-y-1 rounded-xl bg-slate-50 p-3 text-xs">
              <p className="flex justify-between gap-3">
                <span className="font-semibold text-slate-500">Customer name</span>
                <span className="text-right text-slate-900">{buyerOf(confirmTarget).name || 'Unnamed customer'}</span>
              </p>
              <p className="flex justify-between gap-3">
                <span className="font-semibold text-slate-500">UTR number</span>
                <span className="text-right font-mono text-slate-900">{confirmTarget.customer_utr ?? '—'}</span>
              </p>
              <p className="flex justify-between gap-3">
                <span className="font-semibold text-slate-500">Amount</span>
                <span className="text-right font-semibold text-emerald-700">{inr(Number(confirmTarget.amount_paise) / 100)}</span>
              </p>
            </div>
            <p className="mt-3 text-[11px] font-semibold text-amber-700">
              Are you sure you want to approve this UPI payment? This will mark the order as paid and deliver the gift card.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                onClick={() => setConfirmTarget(null)}
                disabled={confirmingId === confirmTarget.id}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                onClick={() => void confirm(confirmTarget)}
                disabled={confirmingId === confirmTarget.id}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                {confirmingId === confirmTarget.id ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                )}
                Yes, Confirm Payment
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reject modal */}
      {rejectTarget && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4" onClick={() => !rejecting && setRejectTarget(null)}>
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-slate-900">Reject session {rejectTarget.order_id}</h3>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Marks the {rejectTarget.status} session REJECTED and records the remark. The customer's submitted evidence is kept for the audit trail. This cannot be undone — to accept the payment instead, use Confirm.
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {REJECT_REASONS.map((r) => (
                <button
                  key={r}
                  onClick={() => setRejectRemark(r)}
                  className="rounded-full border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
                >
                  {r}
                </button>
              ))}
            </div>
            <textarea
              value={rejectRemark}
              onChange={(e) => {
                setRejectRemark(e.target.value);
                setRejectError(null);
              }}
              rows={3}
              maxLength={500}
              placeholder="Rejection remark (mandatory, 3–500 chars)"
              className="mt-2 w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-slate-400"
            />
            {rejectError && (
              <p className="mt-1 text-[11px] font-semibold text-rose-600">
                {rejectError}
                <span className="ml-2 font-normal text-slate-500">
                  Admin identity: <span className="font-mono">{authSession?.email || '—'}</span>
                </span>
              </p>
            )}
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                onClick={() => setRejectTarget(null)}
                disabled={rejecting}
                className="rounded-lg px-3 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800"
              >
                Cancel
              </button>
              <button
                onClick={() => void submitReject()}
                disabled={rejecting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {rejecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                Reject session
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Reject modal */}
      {batchRejectOpen && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4"
          onClick={() => !batchBusy && setBatchRejectOpen(false)}
        >
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-slate-900">
              Batch Reject ({selectedPendingCount} pending session{selectedPendingCount === 1 ? '' : 's'})
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-500">
              Marks selected pending sessions REJECTED with the remark below (min 3 chars). Non-pending sessions will be skipped.
            </p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {REJECT_REASONS.map((r) => (
                <button
                  key={r}
                  onClick={() => setBatchRejectRemark(r)}
                  className="rounded-full border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
                >
                  {r}
                </button>
              ))}
            </div>
            <textarea
              value={batchRejectRemark}
              onChange={(e) => {
                setBatchRejectRemark(e.target.value);
                setBatchRejectError(null);
              }}
              rows={3}
              maxLength={500}
              placeholder="Rejection remark (mandatory, min 3 chars)"
              className="mt-2 w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-slate-400"
            />
            {batchRejectError && (
              <p className="mt-1 text-[11px] font-semibold text-rose-600">
                {batchRejectError}
              </p>
            )}
            <div className="mt-3 flex items-center justify-end gap-2">
              <button
                onClick={() => setBatchRejectOpen(false)}
                disabled={batchBusy}
                className="rounded-lg px-3 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleBatchReject()}
                disabled={batchBusy || selectedPendingCount === 0}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {batchBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                Reject {selectedPendingCount} Selected
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Revert / Rollback modal */}
      {revertTarget && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4"
          onClick={() => !reverting && setRevertTarget(null)}
        >
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2.5">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-amber-100 text-amber-700">
                  <RotateCcw className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Revert Payment Session</h3>
                  <p className="text-[11px] text-slate-500">
                    Rollback confirmed transaction &amp; adjust ledger
                  </p>
                </div>
              </div>
              <button
                onClick={() => !reverting && setRevertTarget(null)}
                disabled={reverting}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-4 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Session ID:</span>
                <span className="font-mono font-semibold text-slate-900">{displayRef(revertTarget)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Amount:</span>
                <span className="font-bold text-slate-900">{inr(Number(revertTarget.amount_paise) / 100)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Category:</span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  revertTarget.category === 'TOPUP' ? 'bg-sky-100 text-sky-700' : 'bg-purple-100 text-purple-700'
                }`}>
                  {revertTarget.category === 'TOPUP' ? 'Wallet Top-up' : 'Voucher Purchase'}
                </span>
              </div>
              {buyerOf(revertTarget).email && (
                <div className="flex items-center justify-between">
                  <span className="text-slate-500">Customer:</span>
                  <span className="font-medium text-slate-700 truncate max-w-[200px]">
                    {buyerOf(revertTarget).email}
                  </span>
                </div>
              )}
            </div>

            <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/80 p-2.5 text-[11px] text-amber-900 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
              <span>
                {revertTarget.category === 'TOPUP'
                  ? `Reverting this top-up will immediately deduct ${inr(Number(revertTarget.amount_paise) / 100)} from the customer's wallet balance and record a compensating debit in the ledger.`
                  : `Reverting this confirmed session will mark it as REVERTED with the audit remark below.`}
              </span>
            </div>

            <div className="mt-3">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Reason for Reversion
              </label>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {REVERT_REASONS.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => {
                      setRevertReason(r);
                      setRevertError(null);
                    }}
                    disabled={reverting}
                    className="rounded-full border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800 transition-colors"
                  >
                    {r}
                  </button>
                ))}
              </div>
              <textarea
                value={revertReason}
                onChange={(e) => {
                  setRevertReason(e.target.value);
                  setRevertError(null);
                }}
                rows={3}
                maxLength={500}
                placeholder="Approved in error / payment not credited"
                disabled={reverting}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-slate-400"
              />
            </div>

            {revertError && (
              <p className="mt-2 text-[11px] font-semibold text-rose-600">{revertError}</p>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRevertTarget(null)}
                disabled={reverting}
                className="rounded-lg px-3 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submitRevert()}
                disabled={reverting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-amber-700 transition-colors disabled:opacity-60"
              >
                {reverting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Reverting...
                  </>
                ) : (
                  <>
                    <RotateCcw className="h-3.5 w-3.5" />
                    Confirm Revert
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Revert rejection / Re-open modal for rejected sessions */}
      {reopenTarget && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4"
          onClick={() => !reopening && setReopenTarget(null)}
        >
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl animate-scale-in" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2.5">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-emerald-100 text-emerald-700">
                  <CheckCircle2 className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Approve Previously Rejected Request</h3>
                  <p className="text-[11px] text-slate-500">
                    Re-open request and credit customer or fulfill order
                  </p>
                </div>
              </div>
              <button
                onClick={() => !reopening && setReopenTarget(null)}
                disabled={reopening}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                aria-label="Close"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-4 rounded-xl border border-slate-100 bg-slate-50/70 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Reference:</span>
                <span className="font-mono font-semibold text-slate-900">{displayRef(reopenTarget)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Customer:</span>
                <span className="font-medium text-slate-700 truncate max-w-[200px]">
                  {buyerOf(reopenTarget).email || reopenTarget.user_id}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Amount:</span>
                <span className="font-bold text-slate-900">{inr(Number(reopenTarget.amount_paise) / 100)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Category:</span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  reopenTarget.category === 'TOPUP' ? 'bg-sky-100 text-sky-700' : 'bg-purple-100 text-purple-700'
                }`}>
                  {reopenTarget.category === 'TOPUP' ? 'Wallet Top-up' : 'Voucher Purchase'}
                </span>
              </div>
              {reopenTarget.admin_remark && (
                <div className="flex items-start justify-between gap-2 pt-1 border-t border-slate-200/60">
                  <span className="text-slate-500">Previous Remark:</span>
                  <span className="text-rose-600 font-medium text-right text-[11px]">
                    {reopenTarget.admin_remark.replace(/^Remark:\s*/i, '')}
                  </span>
                </div>
              )}
            </div>

            <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/80 p-2.5 text-[11px] text-emerald-900 flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />
              <span>
                {reopenTarget.category === 'TOPUP'
                  ? `Approving this top-up will immediately credit ${inr(Number(reopenTarget.amount_paise) / 100)} to the customer's wallet balance and record a ledger transaction.`
                  : `Approving this voucher order will mark the session as CONFIRMED and fulfill gift cards for the customer.`}
              </span>
            </div>

            <div className="mt-3">
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Reason for re-approval (optional)
              </label>
              <textarea
                value={reopenNote}
                onChange={(e) => {
                  setReopenNote(e.target.value);
                  setReopenError(null);
                }}
                rows={2}
                maxLength={500}
                placeholder="Approved after review"
                disabled={reopening}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-emerald-500"
              />
            </div>

            {reopenError && (
              <p className="mt-2 text-[11px] font-semibold text-rose-600">{reopenError}</p>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setReopenTarget(null)}
                disabled={reopening}
                className="rounded-lg px-3 py-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void submitReopen()}
                disabled={reopening}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 transition-colors disabled:opacity-60"
              >
                {reopening ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Approving...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Confirm Approval
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Disable UPI Direct confirmation modal */}
      {confirmDisableOpen && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4"
          onClick={() => !togglingGateway && setConfirmDisableOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl animate-scale-in"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-rose-100 text-rose-700">
                  <AlertTriangle className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Disable UPI Direct Gateway?</h3>
                  <p className="text-[11px] text-slate-500">Immediate change across customer Checkout &amp; Wallet</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConfirmDisableOpen(false)}
                disabled={togglingGateway}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-3 text-xs leading-relaxed text-slate-600">
              Turning OFF UPI Direct will immediately hide/disable UPI Direct at Checkout and Wallet Top-Up for all users and block new payment sessions on the backend.
            </p>
            <p className="mt-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-[11px] font-medium text-amber-900">
              Existing pending transactions in this table remain accessible so you can still verify, confirm, revert, reopen, or reject them.
            </p>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDisableOpen(false)}
                disabled={togglingGateway}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void applyUpiDirectToggle(false)}
                disabled={togglingGateway}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                {togglingGateway ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Disabling...
                  </>
                ) : (
                  <>
                    <XCircle className="h-3.5 w-3.5" /> Yes, Disable UPI Direct
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Tax Invoice / Receipt Modal */}
      <OrderInvoiceModal
        isOpen={isInvoiceOpen}
        onClose={() => setIsInvoiceOpen(false)}
        invoice={selectedInvoice}
      />
    </div>
  );
}

