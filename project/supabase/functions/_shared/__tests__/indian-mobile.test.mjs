import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INDIAN_MOBILE_ERROR,
  normalizeIndianMobile as sharedNormalize,
  validateIndianMobile as sharedValidate,
  validateCheckoutPhones,
} from '../indian-mobile.js';
import {
  normalizeIndianMobile as clientNormalize,
  validateIndianMobile as clientValidate,
} from '../../../../src/lib/indianMobile.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const functionsRoot = path.resolve(__dirname, '../..');

test('shared edge function Indian mobile validator stays in exact parity with frontend validator', () => {
  const samples = [
    '9820154321',
    '+91 98201 54321',
    '91-8123456789',
    '07987654321',
    '00916200123456',
    '+91 09123456789',
    '9123456789',
    '5987654321',
    '9999999999',
    '9876543210',
    '9898989898',
    '6789012345',
    '12345',
    '',
  ];

  for (const s of samples) {
    assert.equal(sharedNormalize(s), clientNormalize(s), `normalize parity failed for ${s}`);
    assert.deepEqual(sharedValidate(s), clientValidate(s), `validate parity failed for ${s}`);
  }
});

test('validateCheckoutPhones allows omitted buyer.phone and empty recipient_phone, normalizes valid phones, rejects invalid', () => {
  const omitted = validateCheckoutPhones({
    buyer: { name: 'Buyer', email: 'buyer@example.com' },
    items: [{ brand_slug: 'amazon', amount: 500, quantity: 1, recipient_phone: '' }],
  });
  assert.equal(omitted.ok, true);

  const normalized = validateCheckoutPhones({
    buyer: { name: 'Buyer', email: 'buyer@example.com', phone: '+91 98201 54321' },
    items: [{ brand_slug: 'amazon', amount: 500, quantity: 1, recipient_phone: '08123456789' }],
  });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.buyer.phone, '9820154321');
  assert.equal(normalized.items[0].recipient_phone, '8123456789');

  const invalidBuyer = validateCheckoutPhones({
    buyer: { name: 'Buyer', email: 'buyer@example.com', phone: '9999999999' },
    items: [],
  });
  assert.equal(invalidBuyer.ok, false);
  assert.equal(invalidBuyer.error, INDIAN_MOBILE_ERROR);

  const emptyExplicitBuyerPhone = validateCheckoutPhones({
    buyer: { name: 'Buyer', email: 'buyer@example.com', phone: '' },
    items: [],
  });
  assert.equal(emptyExplicitBuyerPhone.ok, false);
  assert.equal(emptyExplicitBuyerPhone.error, INDIAN_MOBILE_ERROR);

  const invalidRecipient = validateCheckoutPhones({
    buyer: { name: 'Buyer', email: 'buyer@example.com' },
    items: [{ brand_slug: 'amazon', amount: 500, quantity: 1, recipient_phone: '5123456789' }],
  });
  assert.equal(invalidRecipient.ok, false);
  assert.equal(invalidRecipient.error, INDIAN_MOBILE_ERROR);
});

test('create-upi-intent-payment and wallet-checkout import and enforce validateCheckoutPhones', () => {
  const upiFn = fs.readFileSync(path.join(functionsRoot, 'create-upi-intent-payment/index.ts'), 'utf8');
  const walletFn = fs.readFileSync(path.join(functionsRoot, 'wallet-checkout/index.ts'), 'utf8');

  assert.ok(upiFn.includes('validateCheckoutPhones'));
  assert.ok(walletFn.includes('validateCheckoutPhones'));
});
