-- 20261204000000_payment_gateway_settings_grants.sql
--
-- Complete, 100% idempotent setup and grants for public.payment_gateway_settings
-- and public.get_public_payment_gateways():
--   1. Create public.payment_gateway_settings if it does not exist yet
--   2. Upgrade any older partial table via ADD COLUMN IF NOT EXISTS
--   3. Seed singleton 'default' row idempotently (Razorpay disabled by default)
--   4. Enable RLS and recreate admins_manage_payment_settings policy
--   5. Lock down direct table grants (authenticated admins via RLS + service_role;
--      anon/PUBLIC read only via SECURITY DEFINER get_public_payment_gateways RPC)
--   6. Harden public.get_public_payment_gateways() with search_path and non-null fallback

-- 1. Create table if missing (safe to run standalone in Supabase SQL Editor)
create table if not exists public.payment_gateway_settings (
  id text primary key default 'default',
  razorpay_enabled boolean not null default false,
  razorpay_key_id text not null default '',
  razorpay_key_secret text not null default '',
  razorpay_webhook_secret text not null default '',
  upi_direct_enabled boolean not null default true,
  wallet_enabled boolean not null default true,
  updated_at timestamptz not null default now()
);

-- 2. Upgrade any older partial table cleanly
alter table public.payment_gateway_settings
  add column if not exists razorpay_enabled boolean not null default false,
  add column if not exists razorpay_key_id text not null default '',
  add column if not exists razorpay_key_secret text not null default '',
  add column if not exists razorpay_webhook_secret text not null default '',
  add column if not exists upi_direct_enabled boolean not null default true,
  add column if not exists wallet_enabled boolean not null default true,
  add column if not exists updated_at timestamptz not null default now();

-- 3. Ensure the singleton settings row exists (Razorpay disabled by default)
insert into public.payment_gateway_settings (
  id,
  razorpay_enabled,
  razorpay_key_id,
  razorpay_key_secret,
  razorpay_webhook_secret,
  upi_direct_enabled,
  wallet_enabled
) values (
  'default',
  false,
  'rzp_live_TQ77emdbsixP9W',
  '',
  '',
  true,
  true
)
on conflict (id) do nothing;

-- 4. Enable Row Level Security & recreate admin-only management policy
alter table public.payment_gateway_settings enable row level security;

drop policy if exists "admins_manage_payment_settings" on public.payment_gateway_settings;
create policy "admins_manage_payment_settings"
  on public.payment_gateway_settings
  for all
  to authenticated
  using (exists (select 1 from public.admins a where a.id = auth.uid()))
  with check (exists (select 1 from public.admins a where a.id = auth.uid()));

-- 5. Grant table privileges to authenticated (gated by admins RLS) and service_role;
-- revoke direct table access from PUBLIC and anon (anon reads via get_public_payment_gateways RPC).
revoke all on table public.payment_gateway_settings from public;
revoke all on table public.payment_gateway_settings from anon;
grant select, insert, update on table public.payment_gateway_settings to authenticated;
grant all on table public.payment_gateway_settings to service_role;

-- 6. Harden public gateway check RPC (no secrets exposed, non-null fallback)
create or replace function public.get_public_payment_gateways()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(
    (
      select jsonb_build_object(
        'upi_direct_enabled', coalesce(s.upi_direct_enabled, true),
        'wallet_enabled', coalesce(s.wallet_enabled, true),
        'razorpay_enabled', coalesce(s.razorpay_enabled, false),
        'razorpay_key_id', case when coalesce(s.razorpay_enabled, false) = true then coalesce(s.razorpay_key_id, '') else '' end
      )
      from public.payment_gateway_settings s
      where s.id = 'default'
      limit 1
    ),
    jsonb_build_object(
      'upi_direct_enabled', true,
      'wallet_enabled', true,
      'razorpay_enabled', false,
      'razorpay_key_id', ''
    )
  );
$$;

revoke all on function public.get_public_payment_gateways() from public;
grant execute on function public.get_public_payment_gateways() to anon, authenticated, service_role;
