import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INDIAN_MOBILE_ERROR,
  filterIndianMobileInput,
  mergePastedIndianMobile,
  normalizeIndianMobile,
  validateIndianMobile,
} from '../indianMobile.ts';
import { sanitizePhone } from '../security.ts';
import { sanitizePhoneNumber } from '../whatsapp.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../..');

test('normalizeIndianMobile strips formatting and optional +91 / 91 / 0 prefixes cleanly', () => {
  assert.equal(normalizeIndianMobile('9876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('+91 98765 43210'), '9876543210');
  assert.equal(normalizeIndianMobile('(+91) 98765-43210'), '9876543210');
  assert.equal(normalizeIndianMobile('91-9876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('919876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('09876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('00919876543210'), '9876543210');
  assert.equal(normalizeIndianMobile('+91 09876543210'), '9876543210');
  // 10-digit number starting with 91 must NOT have 91 stripped
  assert.equal(normalizeIndianMobile('9123456789'), '9123456789');
  // 11-digit number not starting with 0 must remain 11 digits so validation rejects it
  assert.equal(normalizeIndianMobile('98765432101'), '98765432101');
  assert.equal(normalizeIndianMobile('91987654321'), '91987654321');
});

test('validateIndianMobile accepts legitimate 6-9 Indian mobile numbers with zero false positives', () => {
  const validInputs = [
    '6200123456',
    '7011223344',
    '8826123456',
    '9811111111',
    '9123456789',
    '9876501234',
    '+91 98201 54321',
    '91-8123456789',
    '07987654321',
    '(+91) 60012-34567',
    '00918800112233',
  ];

  for (const input of validInputs) {
    const res = validateIndianMobile(input);
    assert.equal(res.isValid, true, `Expected valid for ${input}`);
    assert.match(res.normalized, /^[6-9]\d{9}$/);
    assert.equal(res.error, undefined);
  }
});

test('validateIndianMobile rejects invalid prefixes, wrong lengths, repeated digits, and sequential junk', () => {
  const invalidInputs = [
    '',
    '   ',
    '987654321',
    '98765432101',
    '91987654321',
    '0987654321',
    '1234567890',
    '2345678901',
    '3456789012',
    '4567890123',
    '5987654321',
    '+91 5876543210',
    '05876543210',
    '6666666666',
    '7777777777',
    '8888888888',
    '9999999999',
    '+91 9999999999',
    '08888888888',
    '9898989898',
    '9090909090',
    '6767676767',
    '919191919191',
    '0123456789',
    '9876543210',
    '+91 9876543210',
    '8765432109',
    '7654321098',
    '6543210987',
    '6789012345',
    '7890123456',
    '8901234567',
    '9012345678',
    'abcdefghij',
  ];

  for (const input of invalidInputs) {
    const res = validateIndianMobile(input);
    assert.equal(res.isValid, false, `Expected invalid for ${JSON.stringify(input)}`);
    assert.equal(res.error, INDIAN_MOBILE_ERROR);
  }
});

test('filterIndianMobileInput and mergePastedIndianMobile handle pasted +91/91/0 values smoothly', () => {
  assert.equal(filterIndianMobileInput('+91 98201 54321'), '9820154321');
  assert.equal(filterIndianMobileInput('09820154321'), '9820154321');
  assert.equal(filterIndianMobileInput('919820154321'), '9820154321');
  assert.equal(filterIndianMobileInput('98201abc54321'), '9820154321');
  assert.equal(mergePastedIndianMobile('', 0, 0, '+91 98201-54321'), '9820154321');
  assert.equal(mergePastedIndianMobile('12345', 0, 5, '09820154321'), '9820154321');
});

test('sanitizePhone and WhatsApp sanitizePhoneNumber use canonical normalization', () => {
  assert.equal(sanitizePhone('+91 98201-54321'), '9820154321');
  assert.equal(sanitizePhone('09820154321'), '9820154321');
  assert.equal(sanitizePhoneNumber('09820154321'), '919820154321');
  assert.equal(sanitizePhoneNumber('+91 98201 54321'), '919820154321');
});

test('SQL migration 20261204100000 defines helper, triggers, RPC updates, and NOT VALID constraint', () => {
  const migrationSql = fs.readFileSync(
    path.join(projectRoot, 'supabase/migrations/20261204100000_strict_indian_mobile_validation.sql'),
    'utf8'
  );

  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.normalize_and_validate_indian_mobile\s*\(\s*p_phone\s+text\s*\)/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.profiles_normalize_indian_mobile_trg\s*\(\s*\)/i);
  assert.match(migrationSql, /create\s+trigger\s+trg_profiles_normalize_indian_mobile\s+before\s+insert\s+or\s+update\s+on\s+public\.profiles/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.handle_new_user\s*\(\s*\)/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.admin_create_b2b_customer\s*\(/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.admin_update_b2b_customer\s*\(/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.admin_verify_customer\s*\(/i);
  assert.match(migrationSql, /create\s+or\s+replace\s+function\s+public\.admin_verify_customer_contacts\s*\(/i);
  assert.match(
    migrationSql,
    /alter\s+table\s+public\.profiles\s+drop\s+constraint\s+if\s+exists\s+profiles_phone_indian_mobile_chk/i
  );
  assert.match(
    migrationSql,
    /add\s+constraint\s+profiles_phone_indian_mobile_chk\s+check\s*\([\s\S]*\^\[\s*6-9\s*\]\[0-9\]\{9\}\$[\s\S]*\)\s+not\s+valid/i
  );
  assert.ok(migrationSql.includes(INDIAN_MOBILE_ERROR));
});

test('frontend forms and auth context enforce strict Indian mobile validation', () => {
  const filesToCheck = [
    'src/context/CustomerAuthContext.tsx',
    'src/components/Navbar.tsx',
    'src/pages/ProfilePage.tsx',
    'src/pages/BrandProductPage.tsx',
    'src/pages/CorporatePage.tsx',
    'src/pages/AdminB2bCustomersPage.tsx',
    'src/pages/AdminCustomersPage.tsx',
    'src/pages/CheckoutPage.tsx',
  ];

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
    assert.ok(
      content.includes('validateIndianMobile'),
      `${rel} must use validateIndianMobile`
    );
  }

  const inputForms = [
    'src/components/Navbar.tsx',
    'src/pages/ProfilePage.tsx',
    'src/pages/BrandProductPage.tsx',
    'src/pages/CorporatePage.tsx',
    'src/pages/AdminB2bCustomersPage.tsx',
  ];
  for (const rel of inputForms) {
    const content = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
    assert.ok(content.includes('inputMode="numeric"'), `${rel} missing inputMode="numeric"`);
    assert.ok(content.includes('maxLength={10}'), `${rel} missing maxLength={10}`);
    assert.ok(content.includes('filterIndianMobileInput'), `${rel} missing filterIndianMobileInput`);
    assert.ok(content.includes('mergePastedIndianMobile'), `${rel} missing mergePastedIndianMobile`);
  }
});
