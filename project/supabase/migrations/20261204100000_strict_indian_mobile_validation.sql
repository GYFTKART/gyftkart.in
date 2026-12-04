-- Migration: Strict Indian Mobile Number Validation & Normalization
-- Enforces 10-digit Indian mobile numbers starting with 6, 7, 8, or 9 (after stripping
-- formatting and optional +91 / 91 / 0 prefixes) across helper functions, triggers,
-- B2B/customer verification RPCs, and a NOT VALID check constraint on public.profiles.

-- 1. Reusable normalization & strict validation helper
create or replace function public.normalize_and_validate_indian_mobile(p_phone text)
returns text
language plpgsql
immutable
as $$
declare
  v_digits text;
begin
  v_digits := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');

  if length(v_digits) = 14 and left(v_digits, 4) = '0091' then
    v_digits := substr(v_digits, 5);
  elsif length(v_digits) = 13 and left(v_digits, 3) = '910' then
    v_digits := substr(v_digits, 4);
  elsif length(v_digits) = 12 and left(v_digits, 2) = '91' then
    v_digits := substr(v_digits, 3);
  elsif length(v_digits) = 11 and left(v_digits, 1) = '0' then
    v_digits := substr(v_digits, 2);
  end if;

  if v_digits !~ '^[6-9][0-9]{9}$'
     or v_digits ~ '^([0-9])\1{9}$'
     or v_digits ~ '^([0-9]{2})\1{4}$'
     or v_digits in (
       '0123456789',
       '1234567890',
       '6789012345',
       '7890123456',
       '8901234567',
       '9012345678',
       '9876543210',
       '8765432109',
       '7654321098',
       '6543210987'
     )
  then
    raise exception 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.';
  end if;

  return v_digits;
end;
$$;

grant execute on function public.normalize_and_validate_indian_mobile(text) to authenticated, service_role;

-- 2. BEFORE INSERT OR UPDATE trigger on public.profiles to normalize prefixes before CHECK runs
create or replace function public.profiles_normalize_indian_mobile_trg()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' or new.phone is distinct from old.phone then
    new.phone := public.normalize_and_validate_indian_mobile(new.phone);
  elsif nullif(btrim(coalesce(new.phone, '')), '') is not null then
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

-- 3. Update handle_new_user() trigger function to validate & normalize phones
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_customer_type text := coalesce(nullif(btrim(new.raw_user_meta_data->>'customer_type'), ''), 'B2C');
  v_raw_phone text := nullif(btrim(coalesce(new.raw_user_meta_data->>'phone', new.phone, '')), '');
  v_raw_contact_phone text := nullif(btrim(coalesce(new.raw_user_meta_data->>'contact_phone', '')), '');
  v_phone text := '';
  v_contact_phone text := null;
begin
  if v_raw_phone is null and v_raw_contact_phone is not null then
    v_raw_phone := v_raw_contact_phone;
  end if;

  if v_raw_phone is not null then
    v_phone := public.normalize_and_validate_indian_mobile(v_raw_phone);
  elsif v_customer_type = 'B2C' and coalesce(new.raw_app_meta_data->>'provider', 'email') = 'email' then
    raise exception 'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.';
  end if;

  if v_raw_contact_phone is not null then
    v_contact_phone := public.normalize_and_validate_indian_mobile(v_raw_contact_phone);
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
    set full_name = excluded.full_name,
        phone = excluded.phone,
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

-- 4. Update admin_create_b2b_customer to normalize & strictly validate p_contact_phone
create or replace function public.admin_create_b2b_customer(
  p_email text,
  p_password text,
  p_company_name text,
  p_brand_trade_name text default null,
  p_gstin text default null,
  p_pan text default null,
  p_contact_person_name text default null,
  p_contact_phone text default null,
  p_billing_address text default null,
  p_billing_state text default null,
  p_billing_city text default null,
  p_billing_pincode text default null,
  p_credit_limit numeric default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth, extensions
as $$
declare
  v_user_id uuid;
  v_encrypted_pw text;
  v_phone text;
begin
  if not exists (select 1 from public.admins where id = auth.uid()) then
    raise exception 'Admins only';
  end if;

  if exists (select 1 from auth.users where email = p_email) then
    raise exception 'User with this email already exists';
  end if;

  v_phone := public.normalize_and_validate_indian_mobile(p_contact_phone);

  v_user_id := gen_random_uuid();
  v_encrypted_pw := extensions.crypt(p_password, extensions.gen_salt('bf'));

  insert into auth.users (
    instance_id,
    id,
    aud,
    role,
    email,
    encrypted_password,
    email_confirmed_at,
    raw_app_meta_data,
    raw_user_meta_data,
    created_at,
    updated_at,
    phone,
    is_sso_user,
    is_anonymous
  )
  values (
    '00000000-0000-0000-0000-000000000000',
    v_user_id,
    'authenticated',
    'authenticated',
    p_email,
    v_encrypted_pw,
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object(
      'full_name', coalesce(p_company_name, p_contact_person_name, 'B2B Client'),
      'name', coalesce(p_company_name, p_contact_person_name, 'B2B Client'),
      'customer_type', 'B2B',
      'company_name', p_company_name,
      'brand_trade_name', p_brand_trade_name,
      'gstin', p_gstin,
      'pan', p_pan,
      'contact_person_name', p_contact_person_name,
      'contact_email', p_email,
      'contact_phone', v_phone,
      'phone', v_phone,
      'billing_address', p_billing_address,
      'billing_state', p_billing_state,
      'billing_city', p_billing_city,
      'billing_pincode', p_billing_pincode,
      'credit_limit', coalesce(p_credit_limit, 0),
      'status', 'active'
    ),
    now(),
    now(),
    v_phone,
    false,
    false
  );

  insert into auth.identities (
    id,
    provider_id,
    user_id,
    identity_data,
    provider,
    last_sign_in_at,
    created_at,
    updated_at
  )
  values (
    gen_random_uuid(),
    v_user_id::text,
    v_user_id,
    jsonb_build_object('sub', v_user_id::text, 'email', p_email),
    'email',
    now(),
    now(),
    now()
  );

  insert into public.profiles (
    id,
    full_name,
    email,
    phone,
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
    v_user_id,
    coalesce(p_company_name, p_contact_person_name, 'B2B Client'),
    p_email,
    v_phone,
    'B2B',
    p_company_name,
    p_brand_trade_name,
    p_gstin,
    p_pan,
    p_billing_address,
    p_billing_state,
    p_billing_city,
    p_billing_pincode,
    p_contact_person_name,
    p_email,
    v_phone,
    coalesce(p_credit_limit, 0),
    'active'
  )
  on conflict (id) do update set
    customer_type = 'B2B',
    phone = excluded.phone,
    company_name = excluded.company_name,
    brand_trade_name = excluded.brand_trade_name,
    gstin = excluded.gstin,
    pan = excluded.pan,
    billing_address = excluded.billing_address,
    billing_state = excluded.billing_state,
    billing_city = excluded.billing_city,
    billing_pincode = excluded.billing_pincode,
    contact_person_name = excluded.contact_person_name,
    contact_email = excluded.contact_email,
    contact_phone = excluded.contact_phone,
    credit_limit = excluded.credit_limit,
    status = excluded.status;

  insert into public.wallets (user_id, balance, monthly_added_amount)
  values (v_user_id, 0, 0)
  on conflict (user_id) do nothing;

  return jsonb_build_object(
    'ok', true,
    'user_id', v_user_id,
    'email', p_email,
    'company_name', p_company_name,
    'phone', v_phone
  );
end;
$$;

grant execute on function public.admin_create_b2b_customer(text, text, text, text, text, text, text, text, text, text, text, text, numeric) to authenticated, service_role;

-- 5. Update admin_update_b2b_customer to normalize & validate phone + contact_phone
create or replace function public.admin_update_b2b_customer(
  p_customer_id uuid,
  p_company_name text,
  p_brand_trade_name text default null,
  p_gstin text default null,
  p_pan text default null,
  p_contact_person_name text default null,
  p_contact_phone text default null,
  p_billing_address text default null,
  p_billing_state text default null,
  p_billing_city text default null,
  p_billing_pincode text default null,
  p_credit_limit numeric default 0,
  p_status text default 'active'
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_existing_phone text;
  v_phone text;
begin
  if not exists (select 1 from public.admins where id = auth.uid()) then
    raise exception 'Admins only';
  end if;

  select coalesce(nullif(btrim(phone), ''), nullif(btrim(contact_phone), ''))
  into v_existing_phone
  from public.profiles
  where id = p_customer_id;

  v_phone := public.normalize_and_validate_indian_mobile(
    coalesce(nullif(btrim(coalesce(p_contact_phone, '')), ''), v_existing_phone)
  );

  update public.profiles
  set
    company_name = p_company_name,
    brand_trade_name = p_brand_trade_name,
    gstin = p_gstin,
    pan = p_pan,
    contact_person_name = p_contact_person_name,
    phone = v_phone,
    contact_phone = v_phone,
    billing_address = p_billing_address,
    billing_state = p_billing_state,
    billing_city = p_billing_city,
    billing_pincode = p_billing_pincode,
    credit_limit = coalesce(p_credit_limit, 0),
    status = coalesce(p_status, 'active'),
    updated_at = now()
  where id = p_customer_id;

  update auth.users
  set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || jsonb_build_object(
    'company_name', p_company_name,
    'brand_trade_name', p_brand_trade_name,
    'gstin', p_gstin,
    'pan', p_pan,
    'contact_person_name', p_contact_person_name,
    'contact_phone', v_phone,
    'phone', v_phone,
    'billing_address', p_billing_address,
    'billing_state', p_billing_state,
    'billing_city', p_billing_city,
    'billing_pincode', p_billing_pincode,
    'credit_limit', coalesce(p_credit_limit, 0),
    'status', coalesce(p_status, 'active')
  )
  where id = p_customer_id;

  return jsonb_build_object('ok', true, 'phone', v_phone);
end;
$$;

grant execute on function public.admin_update_b2b_customer(uuid, text, text, text, text, text, text, text, text, text, text, numeric, text) to authenticated, service_role;

-- 6. Update admin verification RPCs to validate & normalize phone before marking phone_verified = true
create or replace function public.admin_verify_customer(
  target_user_id uuid,
  verify_type text, -- 'email' or 'phone'
  is_verified boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_raw_phone text;
  v_phone text;
begin
  if verify_type = 'email' then
    update public.profiles
    set
      email_verified = is_verified,
      email_verified_at = case when is_verified then now() else null end,
      email_confirmed_at = case when is_verified then coalesce(email_confirmed_at, now()) else null end,
      updated_at = now()
    where id = target_user_id;

    if not is_verified then
      begin
        update auth.users
        set email_confirmed_at = null
        where id = target_user_id;
      exception when others then
        null;
      end;
    else
      begin
        update auth.users
        set email_confirmed_at = coalesce(email_confirmed_at, now())
        where id = target_user_id;
      exception when others then
        null;
      end;
    end if;

  elsif verify_type = 'phone' then
    if is_verified then
      select coalesce(nullif(btrim(phone), ''), nullif(btrim(contact_phone), ''))
      into v_raw_phone
      from public.profiles
      where id = target_user_id;

      v_phone := public.normalize_and_validate_indian_mobile(v_raw_phone);

      update public.profiles
      set
        phone = v_phone,
        phone_verified = true,
        phone_verified_at = now(),
        phone_confirmed_at = coalesce(phone_confirmed_at, now()),
        updated_at = now()
      where id = target_user_id;
    else
      update public.profiles
      set
        phone_verified = false,
        phone_verified_at = null,
        phone_confirmed_at = null,
        updated_at = now()
      where id = target_user_id;
    end if;

    if not is_verified then
      begin
        update auth.users
        set phone_confirmed_at = null
        where id = target_user_id;
      exception when others then
        null;
      end;
    else
      begin
        update auth.users
        set phone_confirmed_at = coalesce(phone_confirmed_at, now())
        where id = target_user_id;
      exception when others then
        null;
      end;
    end if;
  else
    raise exception 'Invalid verify_type: %. Must be "email" or "phone"', verify_type;
  end if;

  return jsonb_build_object(
    'success', true,
    'user_id', target_user_id,
    'type', verify_type,
    'verified', is_verified
  );
end;
$$;

grant execute on function public.admin_verify_customer(uuid, text, boolean) to authenticated, anon, service_role;

create or replace function public.admin_verify_customer_contacts(
  target_user_ids uuid[],
  verify_email boolean default false,
  verify_phone boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_now timestamptz := now();
  v_count integer;
  v_rec record;
  v_phone text;
begin
  if verify_phone then
    for v_rec in
      select id, coalesce(nullif(btrim(phone), ''), nullif(btrim(contact_phone), '')) as raw_phone
      from public.profiles
      where id = any(target_user_ids)
    loop
      v_phone := public.normalize_and_validate_indian_mobile(v_rec.raw_phone);
      update public.profiles
      set phone = v_phone
      where id = v_rec.id and phone is distinct from v_phone;
    end loop;
  end if;

  if verify_email and verify_phone then
    update public.profiles
    set email_verified = true,
        email_verified_at = coalesce(email_verified_at, v_now),
        email_confirmed_at = coalesce(email_confirmed_at, v_now),
        phone_verified = true,
        phone_verified_at = coalesce(phone_verified_at, v_now),
        phone_confirmed_at = coalesce(phone_confirmed_at, v_now),
        updated_at = v_now
    where id = any(target_user_ids);
  elsif verify_email then
    update public.profiles
    set email_verified = true,
        email_verified_at = coalesce(email_verified_at, v_now),
        email_confirmed_at = coalesce(email_confirmed_at, v_now),
        updated_at = v_now
    where id = any(target_user_ids);
  elsif verify_phone then
    update public.profiles
    set phone_verified = true,
        phone_verified_at = coalesce(phone_verified_at, v_now),
        phone_confirmed_at = coalesce(phone_confirmed_at, v_now),
        updated_at = v_now
    where id = any(target_user_ids);
  end if;

  get diagnostics v_count = row_count;

  begin
    if verify_email then
      update auth.users
      set email_confirmed_at = coalesce(email_confirmed_at, v_now)
      where id = any(target_user_ids) and email_confirmed_at is null;
    end if;
    if verify_phone then
      update auth.users
      set phone_confirmed_at = coalesce(phone_confirmed_at, v_now)
      where id = any(target_user_ids) and phone_confirmed_at is null;
    end if;
  exception when others then
    null;
  end;

  return jsonb_build_object(
    'success', true,
    'updated_count', coalesce(v_count, array_length(target_user_ids, 1))
  );
end;
$$;

grant execute on function public.admin_verify_customer_contacts(uuid[], boolean, boolean) to authenticated, anon, service_role;

-- 7. Database-level NOT VALID check constraint on public.profiles
-- Existing legacy rows remain untouched on migration; all new inserts/updates
-- must satisfy strict 10-digit Indian mobile validation.
alter table public.profiles
  drop constraint if exists profiles_phone_indian_mobile_chk;

alter table public.profiles
  add constraint profiles_phone_indian_mobile_chk
  check (
    phone ~ '^[6-9][0-9]{9}$'
    and phone !~ '^([0-9])\1{9}$'
    and phone !~ '^([0-9]{2})\1{4}$'
    and phone not in (
      '0123456789',
      '1234567890',
      '6789012345',
      '7890123456',
      '8901234567',
      '9012345678',
      '9876543210',
      '8765432109',
      '7654321098',
      '6543210987'
    )
  ) not valid;
