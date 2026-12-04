-- Migration: Fix HTTP 500 on auth login/update caused by handle_new_user() & profiles phone check
-- Root cause:
--   1. auth.users has both on_auth_user_created (INSERT) and on_auth_user_updated (UPDATE)
--      calling public.handle_new_user(). On every password login, token grant, recovery,
--      or admin user update, GoTrue updates auth.users (last_sign_in_at / updated_at /
--      encrypted_password / raw_user_meta_data.email_verified), firing handle_new_user().
--   2. 20261204100000_strict_indian_mobile_validation.sql added strict phone validation to
--      handle_new_user() without guarding TG_OP = 'UPDATE', causing logins for admins
--      (e.g. gyftkart@gmail.com with no phone) and legacy users to raise an exception and
--      fail with HTTP 500 on POST /auth/v1/token?grant_type=password.
--   3. profiles_phone_indian_mobile_chk (NOT VALID) also blocks non-phone UPDATEs on
--      existing admin/legacy rows in public.profiles even when phone is unchanged.
--      Enforcing strict validation in profiles_normalize_indian_mobile_trg() on INSERT
--      and whenever phone actually changes preserves strict validation while keeping
--      admin/OAuth/legacy accounts functional.

alter table public.profiles
  drop constraint if exists profiles_phone_indian_mobile_chk;

create or replace function public.profiles_normalize_indian_mobile_trg()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_has_phone boolean := nullif(btrim(coalesce(new.phone, '')), '') is not null;
  v_is_admin boolean := false;
  v_provider text := 'email';
begin
  if tg_op = 'INSERT' then
    if v_has_phone then
      new.phone := public.normalize_and_validate_indian_mobile(new.phone);
    else
      v_is_admin := exists (select 1 from public.admins a where a.id = new.id);
      select coalesce(u.raw_app_meta_data->>'provider', 'email')
      into v_provider
      from auth.users u
      where u.id = new.id;
      v_provider := coalesce(v_provider, 'email');

      if not v_is_admin and v_provider = 'email' and coalesce(new.customer_type, 'B2C') = 'B2C' then
        raise exception 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.';
      end if;
      new.phone := coalesce(new.phone, '');
    end if;
  elsif new.phone is distinct from old.phone then
    new.phone := public.normalize_and_validate_indian_mobile(new.phone);
  elsif v_has_phone then
    begin
      new.phone := public.normalize_and_validate_indian_mobile(new.phone);
    exception when others then
      null;
    end;
  end if;

  if nullif(btrim(coalesce(new.contact_phone, '')), '') is not null
     and (tg_op = 'INSERT' or new.contact_phone is distinct from old.contact_phone) then
    new.contact_phone := public.normalize_and_validate_indian_mobile(new.contact_phone);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_profiles_normalize_indian_mobile on public.profiles;
create trigger trg_profiles_normalize_indian_mobile
  before insert or update on public.profiles
  for each row
  execute function public.profiles_normalize_indian_mobile_trg();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_profile_exists boolean := false;
  v_customer_type text := coalesce(nullif(btrim(new.raw_user_meta_data->>'customer_type'), ''), 'B2C');
  v_raw_phone text := nullif(btrim(coalesce(new.raw_user_meta_data->>'phone', new.phone, '')), '');
  v_old_raw_phone text := case
    when tg_op = 'UPDATE' then nullif(btrim(coalesce(old.raw_user_meta_data->>'phone', old.phone, '')), '')
    else null
  end;
  v_raw_contact_phone text := nullif(btrim(coalesce(new.raw_user_meta_data->>'contact_phone', '')), '');
  v_old_raw_contact_phone text := case
    when tg_op = 'UPDATE' then nullif(btrim(coalesce(old.raw_user_meta_data->>'contact_phone', '')), '')
    else null
  end;
  v_phone text := '';
  v_contact_phone text := null;
  v_is_admin boolean := false;
begin
  if tg_op = 'UPDATE' then
    v_profile_exists := exists (select 1 from public.profiles where id = new.id);
    if v_profile_exists
       and new.email is not distinct from old.email
       and new.phone is not distinct from old.phone
       and new.raw_user_meta_data is not distinct from old.raw_user_meta_data then
      -- Auth-only updates (last_sign_in_at, encrypted_password, recovery_token,
      -- email_confirmed_at, updated_at) must never mutate or reject profiles.
      return new;
    end if;
  end if;

  v_is_admin := exists (select 1 from public.admins where id = new.id);

  if v_raw_phone is null and v_raw_contact_phone is not null then
    v_raw_phone := v_raw_contact_phone;
  end if;

  if tg_op = 'INSERT' or not v_profile_exists then
    if v_raw_phone is not null then
      v_phone := public.normalize_and_validate_indian_mobile(v_raw_phone);
    elsif tg_op = 'INSERT'
          and not v_is_admin
          and v_customer_type = 'B2C'
          and coalesce(new.raw_app_meta_data->>'provider', 'email') = 'email' then
      raise exception 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.';
    end if;
  else
    if v_raw_phone is not null then
      if v_raw_phone is distinct from v_old_raw_phone then
        v_phone := public.normalize_and_validate_indian_mobile(v_raw_phone);
      else
        begin
          v_phone := public.normalize_and_validate_indian_mobile(v_raw_phone);
        exception when others then
          v_phone := v_raw_phone;
        end;
      end if;
    end if;
  end if;

  if v_raw_contact_phone is not null then
    if tg_op = 'INSERT' or not v_profile_exists or v_raw_contact_phone is distinct from v_old_raw_contact_phone then
      v_contact_phone := public.normalize_and_validate_indian_mobile(v_raw_contact_phone);
    else
      begin
        v_contact_phone := public.normalize_and_validate_indian_mobile(v_raw_contact_phone);
      exception when others then
        v_contact_phone := v_raw_contact_phone;
      end;
    end if;
  end if;

  insert into public.profiles (
    id,
    full_name,
    phone,
    email,
    customer_type,
    company_name,
    brand_trade_name,
    gstin,
    pan,
    billing_address,
    billing_state,
    billing_city,
    billing_pincode,
    contact_person_name,
    contact_email,
    contact_phone,
    credit_limit,
    status
  )
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', ''),
    v_phone,
    coalesce(new.email, ''),
    v_customer_type,
    new.raw_user_meta_data->>'company_name',
    new.raw_user_meta_data->>'brand_trade_name',
    new.raw_user_meta_data->>'gstin',
    new.raw_user_meta_data->>'pan',
    new.raw_user_meta_data->>'billing_address',
    new.raw_user_meta_data->>'billing_state',
    new.raw_user_meta_data->>'billing_city',
    new.raw_user_meta_data->>'billing_pincode',
    new.raw_user_meta_data->>'contact_person_name',
    new.raw_user_meta_data->>'contact_email',
    v_contact_phone,
    coalesce((new.raw_user_meta_data->>'credit_limit')::numeric, 0),
    coalesce(new.raw_user_meta_data->>'status', 'active')
  )
  on conflict (id) do update
    set full_name = case
          when new.raw_user_meta_data ? 'full_name' or new.raw_user_meta_data ? 'name'
            then excluded.full_name
          else profiles.full_name
        end,
        phone = case
          when nullif(btrim(excluded.phone), '') is not null then excluded.phone
          else profiles.phone
        end,
        email = excluded.email,
        customer_type = coalesce(excluded.customer_type, profiles.customer_type),
        company_name = coalesce(excluded.company_name, profiles.company_name),
        brand_trade_name = coalesce(excluded.brand_trade_name, profiles.brand_trade_name),
        gstin = coalesce(excluded.gstin, profiles.gstin),
        pan = coalesce(excluded.pan, profiles.pan),
        billing_address = coalesce(excluded.billing_address, profiles.billing_address),
        billing_state = coalesce(excluded.billing_state, profiles.billing_state),
        billing_city = coalesce(excluded.billing_city, profiles.billing_city),
        billing_pincode = coalesce(excluded.billing_pincode, profiles.billing_pincode),
        contact_person_name = coalesce(excluded.contact_person_name, profiles.contact_person_name),
        contact_email = coalesce(excluded.contact_email, profiles.contact_email),
        contact_phone = coalesce(excluded.contact_phone, profiles.contact_phone),
        credit_limit = coalesce(excluded.credit_limit, profiles.credit_limit),
        status = coalesce(excluded.status, profiles.status);
  return new;
end;
$$;
