import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_SESSION_STORAGE_KEY,
  clearCachedAdminSession,
  formatRecoveryLinkError,
  parseRecoveryParams,
  resolveRecoverySession,
  validateForgotPasswordEmail,
  validateResetPassword,
} from '../adminPasswordReset.ts';

function makeNoopDeps() {
  return {
    getSession: async () => ({ data: { session: null }, error: null }),
    setSession: async () => ({ data: { session: null }, error: null }),
    exchangeCodeForSession: async () => ({ data: { session: null }, error: null }),
    verifyOtp: async () => ({ data: { session: null }, error: null }),
  };
}

test('parseRecoveryParams extracts hash recovery tokens, query code, token_hash, and errors', () => {
  const hashRecovery = parseRecoveryParams({
    search: '',
    hash: '#access_token=atk_123&refresh_token=rtk_456&type=recovery&expires_in=3600',
  });
  assert.equal(hashRecovery.accessToken, 'atk_123');
  assert.equal(hashRecovery.refreshToken, 'rtk_456');
  assert.equal(hashRecovery.type, 'recovery');
  assert.equal(hashRecovery.code, null);
  assert.equal(hashRecovery.errorDescription, null);

  const pkceCode = parseRecoveryParams({
    search: '?code=pkce_code_789',
    hash: '',
  });
  assert.equal(pkceCode.code, 'pkce_code_789');
  assert.equal(pkceCode.accessToken, null);

  const tokenHash = parseRecoveryParams({
    search: '?token_hash=th_abc&type=recovery',
    hash: '',
  });
  assert.equal(tokenHash.tokenHash, 'th_abc');
  assert.equal(tokenHash.type, 'recovery');

  const errorHash = parseRecoveryParams({
    search: '',
    hash: '#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
  });
  assert.equal(errorHash.error, 'access_denied');
  assert.equal(errorHash.errorCode, 'otp_expired');
  assert.equal(errorHash.errorDescription, 'Email link is invalid or has expired');

  const prefixedHash = parseRecoveryParams({
    search: '',
    hash: '#/admin/reset-password?access_token=atk_pref&refresh_token=rtk_pref&type=recovery',
  });
  assert.equal(prefixedHash.accessToken, 'atk_pref');
  assert.equal(prefixedHash.refreshToken, 'rtk_pref');
  assert.equal(prefixedHash.type, 'recovery');
});

test('resolveRecoverySession prioritizes URL errors over any fallback', async () => {
  const params = parseRecoveryParams({
    search: '?error=access_denied&error_description=Token%20expired',
    hash: '#access_token=atk&refresh_token=rtk&type=recovery',
  });

  let getSessionCalled = false;
  const result = await resolveRecoverySession({
    ...makeNoopDeps(),
    params,
    getSession: async () => {
      getSessionCalled = true;
      return { data: { session: { access_token: 'atk' } }, error: null };
    },
  });

  assert.equal(getSessionCalled, false);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error, 'Token expired');
  }
});

test('resolveRecoverySession uses existing SDK session when already initialized from URL', async () => {
  const params = parseRecoveryParams({ search: '', hash: '' });
  let setSessionCalled = false;

  const result = await resolveRecoverySession({
    ...makeNoopDeps(),
    params,
    getSession: async () => ({
      data: { session: { access_token: 'sdk_atk', refresh_token: 'sdk_rtk' } },
      error: null,
    }),
    setSession: async () => {
      setSessionCalled = true;
      return { data: { session: null }, error: null };
    },
  });

  assert.equal(setSessionCalled, false);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, 'existing-session');
    assert.equal(result.session.access_token, 'sdk_atk');
  }
});

test('resolveRecoverySession establishes session via verifyOtp for token_hash recovery links', async () => {
  const params = parseRecoveryParams({
    search: '?token_hash=th_valid&type=recovery',
    hash: '',
  });
  let verifiedInput = null;

  const result = await resolveRecoverySession({
    ...makeNoopDeps(),
    params,
    verifyOtp: async (input) => {
      verifiedInput = input;
      return { data: { session: { access_token: 'otp_atk' } }, error: null };
    },
  });

  assert.deepEqual(verifiedInput, { token_hash: 'th_valid', type: 'recovery' });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, 'verify-otp');
    assert.equal(result.session.access_token, 'otp_atk');
  }
});

test('resolveRecoverySession establishes session via exchangeCodeForSession for PKCE links', async () => {
  const params = parseRecoveryParams({
    search: '?code=pkce_123',
    hash: '',
  });
  let exchangedCode = null;

  const result = await resolveRecoverySession({
    ...makeNoopDeps(),
    params,
    exchangeCodeForSession: async (code) => {
      exchangedCode = code;
      return { data: { session: { access_token: 'pkce_atk' } }, error: null };
    },
  });

  assert.equal(exchangedCode, 'pkce_123');
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, 'pkce-code');
    assert.equal(result.session.access_token, 'pkce_atk');
  }
});

test('resolveRecoverySession establishes session via setSession when hash tokens were not yet consumed', async () => {
  const params = parseRecoveryParams({
    search: '',
    hash: '#access_token=hash_atk&refresh_token=hash_rtk&type=recovery',
  });
  let passedTokens = null;

  const result = await resolveRecoverySession({
    ...makeNoopDeps(),
    params,
    setSession: async (tokens) => {
      passedTokens = tokens;
      return { data: { session: { access_token: tokens.access_token } }, error: null };
    },
  });

  assert.deepEqual(passedTokens, {
    access_token: 'hash_atk',
    refresh_token: 'hash_rtk',
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.source, 'hash-tokens');
  }
});

test('resolveRecoverySession rejects non-recovery link types and missing/incomplete payloads', async () => {
  const wrongType = await resolveRecoverySession({
    ...makeNoopDeps(),
    params: parseRecoveryParams({
      search: '?token_hash=th_1&type=signup',
      hash: '',
    }),
  });
  assert.equal(wrongType.ok, false);

  const missingRefresh = await resolveRecoverySession({
    ...makeNoopDeps(),
    params: parseRecoveryParams({
      search: '',
      hash: '#access_token=only_access&type=recovery',
    }),
  });
  assert.equal(missingRefresh.ok, false);

  const empty = await resolveRecoverySession({
    ...makeNoopDeps(),
    params: parseRecoveryParams({ search: '', hash: '' }),
  });
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.error, formatRecoveryLinkError());
  }
});

test('validateResetPassword enforces minimum 8 characters and matching confirmation', () => {
  assert.equal(validateResetPassword('', '').valid, false);
  assert.equal(validateResetPassword('short7!', 'short7!').valid, false);
  assert.equal(validateResetPassword('validPass1', 'differentPass1').valid, false);
  assert.deepEqual(validateResetPassword('validPass1', 'validPass1'), { valid: true });
});

test('validateForgotPasswordEmail sanitizes and validates admin email addresses', () => {
  const bad = validateForgotPasswordEmail('not-an-email');
  assert.equal(bad.valid, false);

  const good = validateForgotPasswordEmail('  Admin@Company.COM  ');
  assert.equal(good.valid, true);
  assert.equal(good.email, 'admin@company.com');
});

test('clearCachedAdminSession removes gyftkart_admin_session and tolerates storage errors', () => {
  const removed = [];
  clearCachedAdminSession({
    removeItem(key) {
      removed.push(key);
    },
  });
  assert.deepEqual(removed, [ADMIN_SESSION_STORAGE_KEY]);

  assert.doesNotThrow(() => {
    clearCachedAdminSession({
      removeItem() {
        throw new Error('SecurityError');
      },
    });
  });
});
