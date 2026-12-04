import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePublicGatewaySettings,
  resolvePublicSettingsWithFallback,
  resolveCheckoutGateway,
  extractEdgeFunctionError,
} from '../paymentGatewayPolicy.ts';

const DEFAULTS = {
  razorpay_enabled: false,
  razorpay_key_id: 'rzp_default',
  razorpay_key_secret: '',
  razorpay_webhook_secret: '',
  upi_direct_enabled: true,
  wallet_enabled: true,
};

test('getPublicPaymentSettings policy always prefers fresh remote RPC over stale local cache', async () => {
  let cache = {
    upi_direct_enabled: true,
    wallet_enabled: true,
    razorpay_enabled: false,
    razorpay_key_id: 'rzp_cached',
    razorpay_key_secret: 'secret_should_never_leak',
  };

  const result = await resolvePublicSettingsWithFallback({
    fetchRemote: async () => ({
      upi_direct_enabled: false,
      wallet_enabled: true,
      razorpay_enabled: true,
      razorpay_key_id: 'rzp_live_123',
    }),
    readCache: () => cache,
    writeCache: (next) => {
      cache = next;
    },
    defaults: DEFAULTS,
  });

  assert.equal(result.upi_direct_enabled, false);
  assert.equal(result.razorpay_enabled, true);
  assert.equal(result.razorpay_key_id, 'rzp_live_123');
  assert.equal(result.razorpay_key_secret, undefined);
  assert.equal(cache.upi_direct_enabled, false);
});

test('getPublicPaymentSettings policy falls back to cache only when remote RPC fails', async () => {
  const result = await resolvePublicSettingsWithFallback({
    fetchRemote: async () => {
      throw new Error('network down');
    },
    readCache: () => ({
      upi_direct_enabled: false,
      wallet_enabled: true,
      razorpay_enabled: false,
      razorpay_key_secret: 'secret_leak',
      razorpay_webhook_secret: 'whsec_leak',
    }),
    writeCache: () => {},
    defaults: DEFAULTS,
  });

  assert.equal(result.upi_direct_enabled, false);
  assert.equal(result.wallet_enabled, true);
  assert.equal(result.razorpay_key_secret, undefined);
  assert.equal(result.razorpay_webhook_secret, undefined);
});

test('normalizePublicGatewaySettings strips secrets and preserves explicit false flags', () => {
  const normalized = normalizePublicGatewaySettings({
    upi_direct_enabled: false,
    wallet_enabled: false,
    razorpay_enabled: true,
    razorpay_key_id: 'rzp_test_1',
    razorpay_key_secret: 'super_secret',
    razorpay_webhook_secret: 'whsec_123',
  });

  assert.equal(normalized.upi_direct_enabled, false);
  assert.equal(normalized.wallet_enabled, false);
  assert.equal(normalized.razorpay_enabled, true);
  assert.equal(normalized.razorpay_key_secret, undefined);
  assert.equal(normalized.razorpay_webhook_secret, undefined);
});

test('resolveCheckoutGateway auto-falls back from upi when upi_direct_enabled is false', () => {
  // Signed-in customer: falls back from upi -> wallet
  assert.equal(
    resolveCheckoutGateway(
      'upi',
      { upi_direct_enabled: false, wallet_enabled: true, razorpay_enabled: true },
      true
    ),
    'wallet'
  );

  // Guest user with Razorpay enabled: falls back from upi -> razorpay
  assert.equal(
    resolveCheckoutGateway(
      'upi',
      { upi_direct_enabled: false, wallet_enabled: true, razorpay_enabled: true },
      false
    ),
    'razorpay'
  );

  // Guest user with Razorpay disabled: falls back from upi -> wallet (shows sign-in prompt)
  assert.equal(
    resolveCheckoutGateway(
      'upi',
      { upi_direct_enabled: false, wallet_enabled: true, razorpay_enabled: false },
      false
    ),
    'wallet'
  );

  // Razorpay disabled + UPI disabled -> falls back to wallet, never to disabled upi
  assert.equal(
    resolveCheckoutGateway(
      'razorpay',
      { upi_direct_enabled: false, wallet_enabled: true, razorpay_enabled: false },
      true
    ),
    'wallet'
  );

  // All gateways disabled -> returns null
  assert.equal(
    resolveCheckoutGateway(
      'upi',
      { upi_direct_enabled: false, wallet_enabled: false, razorpay_enabled: false },
      true
    ),
    null
  );
});

test('extractEdgeFunctionError surfaces 503 JSON error message cleanly', async () => {
  const err = new Error('Edge Function returned a non-2xx status code');
  err.context = new Response(
    JSON.stringify({ error: 'UPI Direct gateway is temporarily unavailable' }),
    { status: 503, headers: { 'Content-Type': 'application/json' } }
  );

  const message = await extractEdgeFunctionError(err, 'Could not start UPI payment.');
  assert.equal(message, 'UPI Direct gateway is temporarily unavailable');
});
