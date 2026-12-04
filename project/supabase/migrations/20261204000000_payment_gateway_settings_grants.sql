-- 20261204000000_payment_gateway_settings_grants.sql
--
-- Ensure authenticated admins can read & update public.payment_gateway_settings
-- via PostgREST (RLS policy admins_manage_payment_settings enforces admin-only
-- access), and harden public.get_public_payment_gateways() with search_path
-- and a non-null fallback object.

-- Ensure the singleton settings row exists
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

alter table public.payment_gateway_settings enable row level security;

drop policy if exists "admins_manage_payment_settings" on public.payment_gateway_settings;
create policy "admins_manage_payment_settings"
  on public.payment_gateway_settings
  for all
  to authenticated
  using (exists (select 1 from public.admins a where a.id = auth.uid()))
  with check (exists (select 1 from public.admins a where a.id = auth.uid()));

-- Grant table privileges to authenticated (gated by admins RLS) and service_role;
-- revoke direct table access from anon (anon reads via get_public_payment_gateways RPC).
revoke all on table public.payment_gateway_settings from anon;
grant select, insert, update on table public.payment_gateway_settings to authenticated;
grant all on table public.payment_gateway_settings to service_role;

-- Harden public gateway check RPC (no secrets exposed, non-null fallback)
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

grant execute on function public.get_public_payment_gateways() to anon, authenticated, service_role;
