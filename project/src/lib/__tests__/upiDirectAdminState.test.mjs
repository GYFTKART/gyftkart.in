import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyConfirmResultToSessions,
  applyRejectResultToSessions,
  applyReopenResultToSessions,
  applyRevertResultToSessions,
  buyerOf,
  computeUpiDailyStats,
  extractProfilePhone,
  formatCustomerPhone,
  formatRevertRemark,
  hasSessionProofPath,
  isJwtUsable,
  isProofBearingSession,
  matchesPhoneSearch,
  matchesSessionSearch,
  mergeProfilePhonesIntoSessions,
  reconcileReloadedSessions,
  resolveCustomerPhone,
} from '../upiDirectAdminState.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');

const NOW = new Date('2026-12-04T12:00:00.000Z');
const TODAY_ISO = '2026-12-04T10:15:00.000Z';
const TODAY_COMPLETED_ISO = '2026-12-04T10:20:00.000Z';
const REVERTED_AT_ISO = '2026-12-04T11:30:00.000Z';

function makeSession(overrides = {}) {
  return {
    id: 'sess-1',
    order_id: 'ORD-1001',
    user_id: 'user-1',
    amount_paise: 50000,
    status: 'SUCCESS',
    bank_ref: 'UTR111111111111',
    verification_level: 'MANUAL',
    buyer: { name: 'Asha', email: 'asha@example.com' },
    items: [{ brand: 'Amazon', name: 'Gift Card', amount: 500, quantity: 1 }],
    category: 'VOUCHER',
    customer_utr: 'UTR111111111111',
    proof_path: null,
    admin_remark: null,
    created_at: TODAY_ISO,
    expires_at: '2026-12-04T10:30:00.000Z',
    completed_at: TODAY_COMPLETED_ISO,
    ...overrides,
  };
}

function makeFakeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

test('applyRevertResultToSessions updates only target row from Edge Function session and recalculates stats', () => {
  const topupConfirmed = makeSession({
    id: 'sess-topup-1',
    order_id: 'TOP-9001',
    category: 'TOPUP',
    amount_paise: 100000,
    status: 'SUCCESS',
  });
  const voucherConfirmed = makeSession({
    id: 'sess-voucher-2',
    order_id: 'ORD-9002',
    category: 'VOUCHER',
    amount_paise: 50000,
    status: 'CONFIRMED',
  });
  const pendingRow = makeSession({
    id: 'sess-pending-3',
    order_id: 'ORD-9003',
    category: 'VOUCHER',
    amount_paise: 25000,
    status: 'PENDING_VERIFICATION',
    completed_at: null,
  });

  const initial = [topupConfirmed, voucherConfirmed, pendingRow];
  const beforeStats = computeUpiDailyStats(initial, NOW);
  assert.equal(beforeStats.created, 3);
  assert.equal(beforeStats.confirmedPaise, 150000);
  assert.equal(beforeStats.topups, 1);
  assert.equal(beforeStats.topupsConfirmedPaise, 100000);
  assert.equal(beforeStats.pending, 1);
  assert.equal(beforeStats.reverted, 0);

  const edgeReturnedSession = {
    ...topupConfirmed,
    status: 'REVERTED',
    admin_remark: 'Reverted by Admin: Customer requested cancellation',
    completed_at: REVERTED_AT_ISO,
  };

  const updated = applyRevertResultToSessions(initial, topupConfirmed, {
    session: edgeReturnedSession,
    reason: 'Customer requested cancellation',
  });

  assert.equal(updated.length, 3);
  assert.equal(updated[0].id, 'sess-topup-1');
  assert.equal(updated[0].status, 'REVERTED');
  assert.equal(updated[0].admin_remark, 'Reverted by Admin: Customer requested cancellation');
  assert.equal(updated[0].completed_at, REVERTED_AT_ISO);

  // Other rows remain completely intact
  assert.deepEqual(updated[1], voucherConfirmed);
  assert.deepEqual(updated[2], pendingRow);

  const afterStats = computeUpiDailyStats(updated, NOW);
  assert.equal(afterStats.created, 3);
  assert.equal(afterStats.confirmedPaise, 50000);
  assert.equal(afterStats.topups, 1);
  assert.equal(afterStats.topupsConfirmedPaise, 0);
  assert.equal(afterStats.pending, 1);
  assert.equal(afterStats.reverted, 1);
});

test('applyRevertResultToSessions handles RPC and fallback results cleanly while preserving existing remarks', () => {
  const target = makeSession({
    id: 'sess-rpc-1',
    status: 'CONFIRMED',
    admin_remark: 'Approved after review',
    amount_paise: 75000,
  });
  const other = makeSession({
    id: 'sess-other-2',
    status: 'SUCCESS',
    amount_paise: 30000,
  });

  const afterRpc = applyRevertResultToSessions([target, other], target, {
    status: 'REVERTED',
    reason: 'UTR verification mismatch',
    completedAt: REVERTED_AT_ISO,
  });

  assert.equal(afterRpc.length, 2);
  assert.equal(afterRpc[0].status, 'REVERTED');
  assert.equal(
    afterRpc[0].admin_remark,
    'Approved after review | Reverted by Admin: UTR verification mismatch'
  );
  assert.equal(afterRpc[0].completed_at, REVERTED_AT_ISO);
  assert.deepEqual(afterRpc[1], other);

  const stats = computeUpiDailyStats(afterRpc, NOW);
  assert.equal(stats.confirmedPaise, 30000);
  assert.equal(stats.reverted, 1);
  assert.equal(formatRevertRemark(null, '   '), 'Reverted by Admin: Approved in error / payment not credited');
});

test('reconcileReloadedSessions never wipes existing sessions on failed or unauthorized reload', () => {
  const existing = [
    makeSession({ id: 'sess-1', status: 'REVERTED', completed_at: REVERTED_AT_ISO }),
    makeSession({ id: 'sess-2', status: 'SUCCESS' }),
  ];

  // 1. HTTP 401 unauthorized / expired token error
  const res401 = reconcileReloadedSessions(existing, {
    ok: false,
    status: 401,
    error: 'Admin session expired — please sign in again and retry.',
  });
  assert.equal(res401.preservedExisting, true);
  assert.equal(res401.sessions.length, 2);
  assert.deepEqual(res401.sessions, existing);
  assert.match(res401.error ?? '', /expired/i);

  // 2. Network / 500 error
  const res500 = reconcileReloadedSessions(existing, {
    ok: false,
    status: 500,
    error: 'Load failed: gateway timeout',
  });
  assert.equal(res500.preservedExisting, true);
  assert.deepEqual(res500.sessions, existing);

  // 3. Unauthenticated query returning []
  const unauthEmpty = reconcileReloadedSessions(existing, {
    ok: true,
    authenticated: false,
    rows: [],
  });
  assert.equal(unauthEmpty.preservedExisting, true);
  assert.deepEqual(unauthEmpty.sessions, existing);

  // 4. Post-action reload unexpectedly returning [] while non-empty sessions exist
  const postActionEmpty = reconcileReloadedSessions(existing, {
    ok: true,
    authenticated: true,
    rows: [],
    preserveNonEmptyOnEmpty: true,
  });
  assert.equal(postActionEmpty.preservedExisting, true);
  assert.deepEqual(postActionEmpty.sessions, existing);
  assert.match(postActionEmpty.error ?? '', /empty/i);
});

test('reconcileReloadedSessions replaces rows on valid authenticated reload and filters unsubmitted drafts', () => {
  const existing = [makeSession({ id: 'sess-old' })];
  const validServerRows = [
    makeSession({ id: 'sess-1', status: 'REVERTED', completed_at: REVERTED_AT_ISO }),
    makeSession({
      id: 'sess-draft-no-utr',
      status: 'PENDING_VERIFICATION',
      customer_utr: null,
    }),
    makeSession({
      id: 'sess-qr-no-utr',
      status: 'QR_GENERATED',
      customer_utr: '   ',
    }),
  ];

  const reconciled = reconcileReloadedSessions(existing, {
    ok: true,
    authenticated: true,
    rows: validServerRows,
    preserveNonEmptyOnEmpty: true,
  });

  assert.equal(reconciled.preservedExisting, false);
  assert.equal(reconciled.error, null);
  assert.equal(reconciled.sessions.length, 1);
  assert.equal(reconciled.sessions[0].id, 'sess-1');
});

test('confirm, reject, and reopen helpers update only the target row and preserve other rows', () => {
  const pending = makeSession({
    id: 'sess-p',
    status: 'PENDING_VERIFICATION',
    bank_ref: null,
    completed_at: null,
  });
  const untouched = makeSession({ id: 'sess-keep', status: 'SUCCESS' });

  const afterConfirm = applyConfirmResultToSessions([pending, untouched], pending, {
    bankRef: 'UTR123456789',
    completedAt: TODAY_COMPLETED_ISO,
  });
  assert.equal(afterConfirm[0].status, 'SUCCESS');
  assert.equal(afterConfirm[0].bank_ref, 'UTR123456789');
  assert.deepEqual(afterConfirm[1], untouched);

  const afterReject = applyRejectResultToSessions([pending, untouched], pending, {
    remark: 'Invalid UTR',
    completedAt: TODAY_COMPLETED_ISO,
  });
  assert.equal(afterReject[0].status, 'REJECTED');
  assert.equal(afterReject[0].admin_remark, 'Invalid UTR');
  assert.deepEqual(afterReject[1], untouched);

  const afterReopen = applyReopenResultToSessions(afterReject, afterReject[0], {
    note: 'Verified in bank statement',
    completedAt: REVERTED_AT_ISO,
  });
  assert.equal(afterReopen[0].status, 'CONFIRMED');
  assert.equal(afterReopen[0].admin_remark, 'Verified in bank statement');
  assert.deepEqual(afterReopen[1], untouched);
});

test('isJwtUsable enforces expiry margin and expected admin subject', () => {
  const nowSec = 1_700_000_000;
  const validAdminJwt = makeFakeJwt({ sub: 'admin-1', exp: nowSec + 300 });
  const expiringJwt = makeFakeJwt({ sub: 'admin-1', exp: nowSec + 10 });
  const customerJwt = makeFakeJwt({ sub: 'customer-99', exp: nowSec + 300 });

  assert.equal(isJwtUsable(validAdminJwt, nowSec, 'admin-1'), true);
  assert.equal(isJwtUsable(expiringJwt, nowSec, 'admin-1'), false);
  assert.equal(isJwtUsable(customerJwt, nowSec, 'admin-1'), false);
  assert.equal(isJwtUsable('', nowSec, 'admin-1'), false);
});

test('AdminPaymentsTab.tsx and upi-revert-payment enforce session sync, authenticated reload, and error toasts', () => {
  const tabSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src', 'components', 'AdminPaymentsTab.tsx'),
    'utf8'
  );
  const edgeSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'supabase', 'functions', 'upi-revert-payment', 'index.ts'),
    'utf8'
  );

  assert.match(tabSource, /useAdminAuth\(\)/);
  assert.match(tabSource, /syncSession/);
  assert.match(tabSource, /syncSession\(refreshedSession\)/);
  assert.match(tabSource, /upi_payment_sessions\?select=\*&order=created_at\.desc/);
  assert.match(tabSource, /reconcileReloadedSessions/);
  assert.match(tabSource, /applyRevertResultToSessions/);
  assert.match(tabSource, /preserveMessage:\s*true/);
  assert.match(tabSource, /reloadAfterAction/);
  assert.match(tabSource, /\/storage\/v1\/object\/sign\/upi-payment-proofs\//);
  assert.match(tabSource, /hasSessionProofPath/);
  assert.match(tabSource, /s\.status === 'REVERTED'/);
  assert.match(edgeSource, /CONFIRMED/);
  assert.match(edgeSource, /bank_ref:\s*null/);
});

test('hasSessionProofPath and REVERTED transitions (confirm & reject) behave cleanly', () => {
  assert.equal(hasSessionProofPath({ proof_path: 'user-1/proof.png' }), true);
  assert.equal(hasSessionProofPath({ proof_path: '  user-1/proof.png  ' }), true);
  assert.equal(hasSessionProofPath({ proof_path: '   ' }), false);
  assert.equal(hasSessionProofPath({ proof_path: null }), false);

  assert.equal(
    isProofBearingSession({ status: 'PENDING_VERIFICATION', customer_utr: null, proof_path: 'user-1/proof.png' }),
    true
  );
  assert.equal(
    isProofBearingSession({ status: 'REVERTED', customer_utr: null, proof_path: null }),
    true
  );

  const reverted = makeSession({
    id: 'sess-rev-1',
    status: 'REVERTED',
    customer_utr: '110033818031',
    bank_ref: null,
    proof_path: 'user-1/proof.png',
    admin_remark: 'Reverted by Admin: Customer requested cancellation',
    completed_at: REVERTED_AT_ISO,
    amount_paise: 100000,
  });

  const beforeStats = computeUpiDailyStats([reverted], NOW);
  assert.equal(beforeStats.reverted, 1);
  assert.equal(beforeStats.confirmedPaise, 0);
  assert.equal(beforeStats.rejected, 0);

  const confirmedFromReverted = applyConfirmResultToSessions([reverted], reverted, {
    bankRef: '110033818031',
    completedAt: TODAY_COMPLETED_ISO,
  });
  assert.equal(confirmedFromReverted[0].status, 'SUCCESS');
  assert.equal(confirmedFromReverted[0].bank_ref, '110033818031');
  const confirmedStats = computeUpiDailyStats(confirmedFromReverted, NOW);
  assert.equal(confirmedStats.reverted, 0);
  assert.equal(confirmedStats.confirmedPaise, 100000);

  const rejectedFromReverted = applyRejectResultToSessions([reverted], reverted, {
    remark: 'Screenshot invalid',
    completedAt: TODAY_COMPLETED_ISO,
  });
  assert.equal(rejectedFromReverted[0].status, 'REJECTED');
  assert.equal(rejectedFromReverted[0].bank_ref, null);
  assert.equal(rejectedFromReverted[0].admin_remark, 'Screenshot invalid');
  const rejectedStats = computeUpiDailyStats(rejectedFromReverted, NOW);
  assert.equal(rejectedStats.reverted, 0);
  assert.equal(rejectedStats.rejected, 1);

  const manualConfirmSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'supabase', 'functions', 'upi-manual-confirm', 'index.ts'),
    'utf8'
  );
  const rejectSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'supabase', 'functions', 'upi-reject-payment', 'index.ts'),
    'utf8'
  );
  assert.match(manualConfirmSource, /allowReverted:\s*true/);
  assert.match(manualConfirmSource, /ignoreExpiryForProof:\s*true/);
  assert.match(rejectSource, /'REVERTED'/);
  assert.match(rejectSource, /bank_ref:\s*null/);
});

test('extractProfilePhone, resolveCustomerPhone, buyerOf, and formatCustomerPhone resolve profiles and buyer fallbacks', () => {
  assert.equal(extractProfilePhone({ id: 'u1', phone: ' 9820154321 ', contact_phone: '9811111111' }), '9820154321');
  assert.equal(extractProfilePhone({ id: 'u2', phone: null, contact_phone: '9811111111' }), '9811111111');
  assert.equal(extractProfilePhone({ id: 'u3', phone: '  ', contact_phone: null }), '');

  const sessFromProfile = makeSession({ user_id: 'u-prof', buyer: { name: 'Riya', email: 'riya@example.com' } });
  const profileMap = { 'u-prof': '9820154321' };
  assert.equal(resolveCustomerPhone(sessFromProfile, profileMap), '9820154321');
  assert.deepEqual(buyerOf(sessFromProfile, profileMap), {
    name: 'Riya',
    email: 'riya@example.com',
    phone: '9820154321',
  });

  const sessBuyerPhone = makeSession({
    user_id: 'u-none',
    buyer: { name: 'Kabir', email: 'kabir@example.com', phone: '+91 98765 43210' },
  });
  assert.equal(resolveCustomerPhone(sessBuyerPhone, profileMap), '+91 98765 43210');

  const sessBuyerMobile = makeSession({
    user_id: 'u-none',
    buyer: { name: 'Meera', email: 'meera@example.com', mobile: '09123456789' },
  });
  assert.equal(resolveCustomerPhone(sessBuyerMobile, new Map()), '09123456789');

  assert.equal(formatCustomerPhone('9820154321'), '+91 9820154321');
  assert.equal(formatCustomerPhone('+91 98201 54321'), '+91 9820154321');
  assert.equal(formatCustomerPhone('09820154321'), '+91 9820154321');
  assert.equal(formatCustomerPhone('00919820154321'), '+91 9820154321');
  assert.equal(formatCustomerPhone('+1 415-555-0199'), '+1 415-555-0199');
  assert.equal(formatCustomerPhone(null), '');
});

test('mergeProfilePhonesIntoSessions and deterministic state updates preserve customer_phone', () => {
  const rawRows = [
    makeSession({ id: 's-1', user_id: 'u-1', status: 'PENDING_VERIFICATION' }),
    makeSession({ id: 's-2', user_id: 'u-2', status: 'SUCCESS' }),
    makeSession({ id: 's-3', user_id: 'u-3', status: 'REJECTED' }),
  ];

  const merged = mergeProfilePhonesIntoSessions(
    rawRows,
    { 'u-1': '9820154321' },
    new Set(['u-1', 'u-2'])
  );
  assert.equal(merged[0].customer_phone, '9820154321');
  assert.equal(merged[1].customer_phone, null);
  assert.equal(merged[2].customer_phone, undefined);

  // Confirm, reject, reopen, revert preserve customer_phone even if returned session omits/nulls it
  const confirmed = applyConfirmResultToSessions(merged, merged[0], {
    session: { id: 's-1', status: 'SUCCESS', customer_phone: null },
    bankRef: 'UTR999',
  });
  assert.equal(confirmed[0].customer_phone, '9820154321');

  const reverted = applyRevertResultToSessions(confirmed, confirmed[0], {
    session: { id: 's-1', status: 'REVERTED' },
    reason: 'Mismatch',
  });
  assert.equal(reverted[0].customer_phone, '9820154321');

  const rejected = applyRejectResultToSessions(merged, merged[0], {
    session: { id: 's-1', status: 'REJECTED' },
    remark: 'Bad UTR',
  });
  assert.equal(rejected[0].customer_phone, '9820154321');

  const reopened = applyReopenResultToSessions(rejected, rejected[0], {
    session: { id: 's-1', status: 'CONFIRMED' },
    note: 'Verified',
  });
  assert.equal(reopened[0].customer_phone, '9820154321');

  // Reload without customer_phone (e.g. transient profiles lookup failure) preserves previous phone
  const reloadedWithoutProfiles = reconcileReloadedSessions(merged, {
    ok: true,
    authenticated: true,
    rows: [makeSession({ id: 's-1', user_id: 'u-1', status: 'SUCCESS' })],
  });
  assert.equal(reloadedWithoutProfiles.sessions[0].customer_phone, '9820154321');

  // Reload with fresh profiles phone overrides cleanly
  const reloadedWithFreshProfiles = reconcileReloadedSessions(merged, {
    ok: true,
    authenticated: true,
    rows: [makeSession({ id: 's-1', user_id: 'u-1', status: 'SUCCESS', customer_phone: '9899999999' })],
  });
  assert.equal(reloadedWithFreshProfiles.sessions[0].customer_phone, '9899999999');
});

test('matchesPhoneSearch and matchesSessionSearch match normalized/spaced/+91 queries without false positives', () => {
  assert.equal(matchesPhoneSearch('9820154321', '9820154321'), true);
  assert.equal(matchesPhoneSearch('9820154321', '+91 9820154321'), true);
  assert.equal(matchesPhoneSearch('9820154321', '+919820154321'), true);
  assert.equal(matchesPhoneSearch('9820154321', '98201 54321'), true);
  assert.equal(matchesPhoneSearch('9820154321', '09820154321'), true);
  assert.equal(matchesPhoneSearch('9820154321', '0091 9820'), true);
  assert.equal(matchesPhoneSearch('9820154321', '+91 9820'), true);
  assert.equal(matchesPhoneSearch('9820154321', '54321'), true);

  // Guard against false positives
  assert.equal(matchesPhoneSearch('9820123456', '9123'), false);
  assert.equal(matchesPhoneSearch('9820154321', 'asha98'), false);
  assert.equal(matchesPhoneSearch('9820154321', 'ORD-9820'), false);
  assert.equal(matchesPhoneSearch(null, '9820'), false);

  const sessionWithProfilePhone = makeSession({
    order_id: 'ORD-5555',
    customer_phone: '9820154321',
  });
  assert.equal(matchesSessionSearch(sessionWithProfilePhone, '+91 98201 54321'), true);
  assert.equal(matchesSessionSearch(sessionWithProfilePhone, '9820154321'), true);
  assert.equal(matchesSessionSearch(sessionWithProfilePhone, '9999999999'), false);

  const sessionWithBuyerMobile = makeSession({
    order_id: 'ORD-7777',
    buyer: { name: 'Dev', email: 'dev@example.com', mobile: '9123456789' },
  });
  assert.equal(matchesSessionSearch(sessionWithBuyerMobile, '+91 91234 56789'), true);
});

test('AdminPaymentsTab.tsx batch-fetches profiles phones, displays mobile column line, searches mobile, and exports buyer_phone CSV', () => {
  const tabSource = fs.readFileSync(
    path.join(PROJECT_ROOT, 'src', 'components', 'AdminPaymentsTab.tsx'),
    'utf8'
  );
  assert.match(tabSource, /profiles\?select=id,phone,contact_phone&id=in\.\(/);
  assert.match(tabSource, /Phone,/);
  assert.match(tabSource, /No mobile/);
  assert.match(tabSource, /matchesSessionSearch/);
  assert.match(tabSource, /'buyer_phone'/);
  assert.match(tabSource, /mobile/i);
});
