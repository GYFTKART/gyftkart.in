import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../..');

const migrationSql = fs.readFileSync(
  path.join(projectRoot, 'supabase/migrations/20261204000000_payment_gateway_settings_grants.sql'),
  'utf8'
);
const priorMigrationSql = fs.readFileSync(
  path.join(projectRoot, 'supabase/migrations/20261018240000_purge_youpi_and_add_gateway_settings.sql'),
  'utf8'
);
const paymentSettingsTs = fs.readFileSync(
  path.join(projectRoot, 'src/lib/paymentSettings.ts'),
  'utf8'
);
const upiEdgeFnTs = fs.readFileSync(
  path.join(projectRoot, 'supabase/functions/create-upi-intent-payment/index.ts'),
  'utf8'
);

const EXPECTED_COLUMNS = [
  { name: 'id', def: /id\s+text\s+primary\s+key\s+default\s+'default'/i, pk: true },
  { name: 'razorpay_enabled', def: /razorpay_enabled\s+boolean\s+not\s+null\s+default\s+false/i },
  { name: 'razorpay_key_id', def: /razorpay_key_id\s+text\s+not\s+null\s+default\s+''/i },
  { name: 'razorpay_key_secret', def: /razorpay_key_secret\s+text\s+not\s+null\s+default\s+''/i },
  { name: 'razorpay_webhook_secret', def: /razorpay_webhook_secret\s+text\s+not\s+null\s+default\s+''/i },
  { name: 'upi_direct_enabled', def: /upi_direct_enabled\s+boolean\s+not\s+null\s+default\s+true/i },
  { name: 'wallet_enabled', def: /wallet_enabled\s+boolean\s+not\s+null\s+default\s+true/i },
  { name: 'updated_at', def: /updated_at\s+timestamptz\s+not\s+null\s+default\s+now\(\)/i },
];

test('20261204000000 migration defines idempotent CREATE TABLE and ADD COLUMN IF NOT EXISTS for all columns', () => {
  assert.match(migrationSql, /create\s+table\s+if\s+not\s+exists\s+public\.payment_gateway_settings\s*\(/i);
  assert.match(migrationSql, /alter\s+table\s+public\.payment_gateway_settings\b/i);

  for (const col of EXPECTED_COLUMNS) {
    assert.match(migrationSql, col.def, `CREATE TABLE definition missing/mismatched for ${col.name}`);
    assert.match(priorMigrationSql, col.def, `Prior migration mismatch for ${col.name}`);

    if (!col.pk) {
      const addColRx = new RegExp(`add\\s+column\\s+if\\s+not\\s+exists\\s+${col.def.source}`, 'i');
      assert.match(migrationSql, addColRx, `Missing ADD COLUMN IF NOT EXISTS for ${col.name}`);
    }
  }
});

test('20261204000000 migration enforces idempotent seed, RLS, grants, and hardened RPC', () => {
  assert.match(migrationSql, /insert\s+into\s+public\.payment_gateway_settings\b[\s\S]*on\s+conflict\s*\(id\)\s*do\s+nothing/i);
  assert.match(migrationSql, /alter\s+table\s+public\.payment_gateway_settings\s+enable\s+row\s+level\s+security/i);
  assert.match(migrationSql, /drop\s+policy\s+if\s+exists\s+"admins_manage_payment_settings"\s+on\s+public\.payment_gateway_settings/i);
  assert.match(
    migrationSql,
    /create\s+policy\s+"admins_manage_payment_settings"[\s\S]*from\s+public\.admins\s+a\s+where\s+a\.id\s*=\s*auth\.uid\(\)/i
  );

  assert.match(migrationSql, /revoke\s+all\s+on\s+table\s+public\.payment_gateway_settings\s+from\s+public/i);
  assert.match(migrationSql, /revoke\s+all\s+on\s+table\s+public\.payment_gateway_settings\s+from\s+anon/i);
  assert.match(
    migrationSql,
    /grant\s+select,\s*insert,\s*update\s+on\s+table\s+public\.payment_gateway_settings\s+to\s+authenticated/i
  );
  assert.match(
    migrationSql,
    /grant\s+all\s+on\s+table\s+public\.payment_gateway_settings\s+to\s+service_role/i
  );

  assert.match(
    migrationSql,
    /create\s+or\s+replace\s+function\s+public\.get_public_payment_gateways\(\)[\s\S]*security\s+definer[\s\S]*set\s+search_path\s*=\s*public/i
  );
  assert.match(
    migrationSql,
    /revoke\s+all\s+on\s+function\s+public\.get_public_payment_gateways\(\)\s+from\s+public/i
  );
  assert.match(
    migrationSql,
    /grant\s+execute\s+on\s+function\s+public\.get_public_payment_gateways\(\)\s+to\s+anon,\s*authenticated,\s*service_role/i
  );
});

test('migration schema stays consistent with frontend paymentSettings.ts and edge function queries', () => {
  for (const col of EXPECTED_COLUMNS) {
    assert.ok(paymentSettingsTs.includes(col.name), `paymentSettings.ts missing reference to ${col.name}`);
  }
  assert.ok(upiEdgeFnTs.includes("'payment_gateway_settings'"));
  assert.ok(upiEdgeFnTs.includes("'upi_direct_enabled'"));
});
