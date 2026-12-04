import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_SESSION_STORAGE_KEY,
  clearCachedAdminSession,
  executeAdminPasswordChange,
  formatCurrentPasswordError,
  formatPasswordResetRequestError,
  formatRecoveryLinkError,
  PASSWORD_RESET_RATE_LIMIT_ERROR,
  parseRecoveryParams,
  resolveRecoverySession,
  validateChangePassword,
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

test('validateChangePassword enforces current password, >= 8 chars, match, and difference from current', () => {
  assert.deepEqual(validateChangePassword('', 'newPass123', 'newPass123'), {
    valid: false,
    error: 'Enter your current password.',
  });
  assert.equal(validateChangePassword('oldPass123', 'short7!', 'short7!').valid, false);
  assert.equal(validateChangePassword('oldPass123', 'newPass123', 'mismatch123').valid, false);
  assert.deepEqual(validateChangePassword('samePass123', 'samePass123', 'samePass123'), {
    valid: false,
    error: 'New password must be different from your current password.',
  });
  assert.deepEqual(validateChangePassword('oldPass123', 'newPass123', 'newPass123'), {
    valid: true,
  });
});

test('formatCurrentPasswordError normalizes invalid credentials errors cleanly', () => {
  assert.equal(formatCurrentPasswordError('Invalid login credentials'), 'Current password is incorrect.');
  assert.equal(formatCurrentPasswordError(''), 'Current password is incorrect.');
  assert.equal(formatCurrentPasswordError('Too many requests'), 'Too many requests');
});

test('executeAdminPasswordChange fails early if admin email is missing', async () => {
  let signInCalled = false;
  const res = await executeAdminPasswordChange({
    adminEmail: '   ',
    currentPassword: 'oldPass123',
    newPassword: 'newPass123',
    signInWithPassword: async () => {
      signInCalled = true;
      return { data: { session: null }, error: null };
    },
    updateUser: async () => ({ error: null }),
  });

  assert.equal(signInCalled, false);
  assert.equal(res.ok, false);
});

test('executeAdminPasswordChange handles wrong current password without updating password or session', async () => {
  let updateCalled = false;
  let sessionSynced = false;

  const res = await executeAdminPasswordChange({
    adminEmail: 'Admin@GyftKart.in',
    currentPassword: 'wrongPassword',
    newPassword: 'newPass123',
    signInWithPassword: async ({ email, password }) => {
      assert.equal(email, 'admin@gyftkart.in');
      assert.equal(password, 'wrongPassword');
      return {
        data: { session: null },
        error: { message: 'Invalid login credentials' },
      };
    },
    updateUser: async () => {
      updateCalled = true;
      return { error: null };
    },
    onSessionUpdated: () => {
      sessionSynced = true;
    },
  });

  assert.equal(updateCalled, false);
  assert.equal(sessionSynced, false);
  assert.deepEqual(res, { ok: false, error: 'Current password is incorrect.' });
});

test('executeAdminPasswordChange syncs rotated tokens even if updateUser fails afterwards', async () => {
  const synced = [];

  const res = await executeAdminPasswordChange({
    adminEmail: 'admin@gyftkart.in',
    currentPassword: 'oldPass123',
    newPassword: 'newPass123',
    signInWithPassword: async () => ({
      data: {
        session: {
          access_token: 'rotated_atk_1',
          refresh_token: 'rotated_rtk_1',
          user: { id: 'uid_1', email: 'admin@gyftkart.in' },
        },
      },
      error: null,
    }),
    updateUser: async () => ({
      error: { message: 'Password should be stronger' },
    }),
    onSessionUpdated: (s) => synced.push(s),
  });

  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.error, 'Password should be stronger');
  }
  assert.equal(synced.length, 1);
  assert.equal(synced[0].access_token, 'rotated_atk_1');
  assert.equal(synced[0].refresh_token, 'rotated_rtk_1');
});

test('executeAdminPasswordChange updates password and syncs latest session tokens on success', async () => {
  const synced = [];
  let updatedPayload = null;

  const res = await executeAdminPasswordChange({
    adminEmail: 'admin@gyftkart.in',
    currentPassword: 'oldPass123',
    newPassword: 'newPass123',
    signInWithPassword: async () => ({
      data: {
        session: {
          access_token: 'signin_atk',
          refresh_token: 'signin_rtk',
          user: { id: 'uid_1', email: 'admin@gyftkart.in' },
        },
      },
      error: null,
    }),
    updateUser: async (attrs) => {
      updatedPayload = attrs;
      return { data: { user: { id: 'uid_1', email: 'admin@gyftkart.in' } }, error: null };
    },
    getSession: async () => ({
      data: {
        session: {
          access_token: 'final_atk',
          refresh_token: 'final_rtk',
          user: { id: 'uid_1', email: 'admin@gyftkart.in' },
        },
      },
      error: null,
    }),
    onSessionUpdated: (s) => synced.push(s),
  });

  assert.deepEqual(res, { ok: true });
  assert.deepEqual(updatedPayload, { password: 'newPass123' });
  assert.equal(synced.length, 2);
  assert.equal(synced[1].access_token, 'final_atk');
  assert.equal(synced[1].refresh_token, 'final_rtk');
});

test('formatPasswordResetRequestError returns exact 1-hour message for 429 and rate-limit errors', () => {
  const expected = 'Too many reset requests. Please wait 1 hour before trying again.';
  assert.equal(PASSWORD_RESET_RATE_LIMIT_ERROR, expected);

  assert.equal(
    formatPasswordResetRequestError({ status: 429, message: 'Email rate limit exceeded' }),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError({ status: '429', message: 'Request failed' }),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError({ code: 'over_email_send_rate_limit', message: 'Limit reached' }),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError({ message: 'Too many requests' }),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError({ message: 'For security purposes, you can only request this after 60 seconds (rate limit).' }),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError(new Error('HTTP 429: email rate limit exceeded')),
    expected
  );
  assert.equal(
    formatPasswordResetRequestError('over_email_send_rate_limit'),
    expected
  );

  // Non-rate-limit errors preserve original message or fallback
  assert.equal(
    formatPasswordResetRequestError({ status: 400, message: 'Unable to validate email address' }),
    'Unable to validate email address'
  );
  assert.equal(
    formatPasswordResetRequestError(null, 'Custom fallback'),
    'Custom fallback'
  );
  assert.equal(
    formatPasswordResetRequestError({ status: 500, message: '' }),
    'Could not send password reset link. Please try again.'
  );
});
