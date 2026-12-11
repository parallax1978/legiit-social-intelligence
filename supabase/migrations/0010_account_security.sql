-- Legiit Intelligence — account security (docs/build/reports/accounts-security-review.md)
--
-- 1. Customers write nothing in the intel schema with their own token. Every write goes through the
--    application server (service role) after its own checks, so the write grants of 0006 are revoked
--    (finding 5d). Read grants and row-level security stay exactly as they were.
-- 2. Length and shape rules on the profile text a customer can influence, as database constraints.
-- 3. profiles.closed_at: an account shared with the previous application that was "deleted" here.
--    Its data in this schema is removed and the account cannot use this product again until its
--    owner signs up anew (finding 6).
-- 4. Functions for the accounts layer, callable by the service role only:
--      account_by_email      read-only account lookup by address (finding 11)
--      account_state         operator role, profile and closure of one account, in one round trip
--      legacy_footprint      does the previous application hold rows for this account? (finding 6)
--      close_profile         empty and close the profile of a shared account
--      reopen_profile        reopen it after its owner proved the address again
--      record_referral_visit count one referral visit, limited per visitor (used by the proxy)
--      purge_rate_limits     delete rate-limit windows older than two days (finding 8)
--
-- Only the intel schema is changed. auth and public are read, never altered.
-- Idempotent and non-destructive: safe to run any number of times.

-- ---------------------------------------------------------------------------
-- 1. No direct writes by customers
-- ---------------------------------------------------------------------------
-- Revoking a table privilege also removes the column-level grants of the same kind
-- (for example `update (display_name, ...) on intel.profiles` from 0006).
revoke insert, update, delete, truncate, references, trigger on all tables in schema intel from authenticated, anon;

-- ---------------------------------------------------------------------------
-- 2. Profile text rules (a second line behind the application's own validation)
-- ---------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'intel.profiles'::regclass and conname = 'profiles_display_name_rule') then
    alter table intel.profiles add constraint profiles_display_name_rule
      check (display_name is null or (char_length(display_name) <= 80 and display_name !~ '[[:cntrl:]]')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'intel.profiles'::regclass and conname = 'profiles_business_context_rule') then
    alter table intel.profiles add constraint profiles_business_context_rule
      check (business_context is null or char_length(business_context) <= 8000) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'intel.profiles'::regclass and conname = 'profiles_timezone_rule') then
    alter table intel.profiles add constraint profiles_timezone_rule
      check (timezone is null or (char_length(timezone) <= 64 and timezone ~ '^[A-Za-z0-9_+:/-]+$')) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'intel.profiles'::regclass and conname = 'profiles_focus_rule') then
    alter table intel.profiles add constraint profiles_focus_rule
      check (jsonb_typeof(focus) = 'object' and octet_length(focus::text) <= 32768) not valid;
  end if;
end
$$;

-- Validate what already exists. Rows written before this migration that break a rule leave that
-- constraint NOT VALID (new writes are still checked) instead of failing the migration.
do $$
declare
  c text;
begin
  foreach c in array array['profiles_display_name_rule', 'profiles_business_context_rule', 'profiles_timezone_rule', 'profiles_focus_rule'] loop
    begin
      execute format('alter table intel.profiles validate constraint %I', c);
    exception when check_violation then
      raise notice 'intel.profiles: existing rows break %; it stays NOT VALID and applies to new writes only', c;
    end;
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 3. Closed accounts
-- ---------------------------------------------------------------------------
alter table intel.profiles add column if not exists closed_at timestamptz;
comment on column intel.profiles.closed_at is
  'Set when the owner deleted their account here but the account is shared with the previous application. '
  'All data of this product is removed; the account can use this product again only after signing up anew.';

-- ---------------------------------------------------------------------------
-- 4. Functions (service role only; see secure_new_objects at the end)
-- ---------------------------------------------------------------------------

-- Read-only lookup of an account by email address. Never changes anything: no link is generated,
-- no password touched, no email sent (finding 11). SECURITY DEFINER because only the owner of this
-- function (not the service role) may read auth.users.
create or replace function intel.account_by_email(p_email text)
returns table (
  user_id uuid,
  email_confirmed boolean,
  disabled boolean,
  choose_password boolean,
  created_here boolean,
  created_at timestamptz,
  has_profile boolean,
  closed_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select u.id,
         u.email_confirmed_at is not null,
         (u.deleted_at is not null or (u.banned_until is not null and u.banned_until > now())),
         coalesce(u.raw_app_meta_data ->> 'li_choose_password', '') = 'true',
         coalesce(u.raw_app_meta_data ->> 'li_origin', '') = 'intel',
         u.created_at,
         p.user_id is not null,
         p.closed_at
    from auth.users u
    left join intel.profiles p on p.user_id = u.id
   where u.email = lower(trim(p_email))
     and coalesce(u.is_sso_user, false) = false
   order by u.created_at
   limit 1
$$;

-- What the application needs to know about a signed-in account on every request.
create or replace function intel.account_state(p_user_id uuid)
returns table (is_admin_role boolean, has_profile boolean, closed_at timestamptz)
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from intel.user_roles r where r.user_id = p_user_id and r.role = 'admin'),
         p.user_id is not null,
         p.closed_at
    from (select 1) as one
    left join intel.profiles p on p.user_id = p_user_id
$$;

-- Does the previous application hold anything for this account? Reads the legacy tables that exist,
-- tolerates missing tables and columns, and answers true when it cannot tell: an account is only
-- ever deleted outright when it is known to be used by this product alone.
create or replace function intel.legacy_footprint(p_user_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  t record;
  hit boolean;
begin
  for t in
    select v.table_name, v.column_name
      from (values
        ('connected_accounts', 'user_id'),
        ('private_account_metrics', 'user_id'),
        ('saved_searches', 'user_id'),
        ('bookmarks', 'user_id'),
        ('watchlists', 'user_id'),
        ('alerts', 'user_id'),
        ('api_tokens', 'user_id'),
        ('user_business_profiles', 'user_id'),
        ('intelligence_briefings', 'user_id'),
        ('research_sessions', 'user_id'),
        ('provider_usage', 'user_id'),
        ('referrals', 'referrer_user_id'),
        ('referrals', 'referred_user_id'),
        ('creator_requests', 'requested_by_user_id'),
        ('deletion_requests', 'requested_by')
      ) as v(table_name, column_name)
  loop
    if exists (
      select 1 from pg_attribute a
       where a.attrelid = to_regclass(format('public.%I', t.table_name))
         and a.attname = t.column_name
         and not a.attisdropped
    ) then
      execute format('select exists (select 1 from public.%I where %I = $1)', t.table_name, t.column_name) into hit using p_user_id;
      if hit then
        return true;
      end if;
    end if;
  end loop;

  -- An operator of the previous application. (Every account gets a plain `user` row there through
  -- the previous application's sign-up trigger, so the row alone proves nothing.)
  if exists (
    select 1 from pg_attribute a
     where a.attrelid = to_regclass('public.user_profiles') and a.attname = 'role' and not a.attisdropped
  ) then
    execute 'select exists (select 1 from public.user_profiles where id = $1 and role::text is distinct from ''user'')' into hit using p_user_id;
    if hit then
      return true;
    end if;
  end if;

  return false;
exception when others then
  return true;
end
$$;

-- Empty the profile of a shared account and mark it closed. Creates the row when it is missing.
create or replace function intel.close_profile(p_user_id uuid)
returns void
language sql
volatile
set search_path = ''
as $$
  insert into intel.profiles as p (user_id, closed_at)
  values (p_user_id, now())
  on conflict (user_id) do update
     set closed_at = coalesce(p.closed_at, now()),
         display_name = null,
         business_context = null,
         focus = '{}'::jsonb,
         x_handle = null,
         timezone = null,
         theme = 'system',
         onboarding_status = 'pending',
         referred_by = null,
         last_seen_at = null,
         referral_code = intel.new_referral_code()
$$;

-- Reopen a closed profile. Returns whether it was closed.
create or replace function intel.reopen_profile(p_user_id uuid)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
declare
  n integer;
begin
  update intel.profiles
     set closed_at = null, onboarding_status = 'pending'
   where user_id = p_user_id and closed_at is not null;
  get diagnostics n = row_count;
  return n > 0;
end
$$;

-- Count one visit to a referral link: limited per visitor (p_bucket names the visitor's hashed
-- address), unknown or closed codes ignored. Returns whether the visit was counted.
create or replace function intel.record_referral_visit(p_code text, p_bucket text, p_limit integer, p_window_seconds integer)
returns boolean
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_allowed boolean;
begin
  if p_code is null or p_code !~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$' then
    return false;
  end if;
  select r.allowed into v_allowed from intel.take_rate_limit(p_bucket, p_window_seconds, p_limit, 1) r;
  if not coalesce(v_allowed, false) then
    return false;
  end if;
  if not exists (select 1 from intel.profiles p where p.referral_code = p_code and p.closed_at is null) then
    return false;
  end if;
  insert into intel.referral_visits as v (code, day, visits)
  values (p_code, (now() at time zone 'utc')::date, 1)
  on conflict (code, day) do update set visits = v.visits + 1;
  return true;
end
$$;

-- Housekeeping: delete rate-limit windows that started more than two days ago (the longest window
-- in use is one day). Batched; returns the number of rows deleted.
create or replace function intel.purge_rate_limits(p_max_rows integer default 200000)
returns integer
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_total integer := 0;
  v_batch integer;
begin
  loop
    delete from intel.rate_limits r
     where (r.bucket, r.window_start) in (
       select o.bucket, o.window_start
         from intel.rate_limits o
        where o.window_start < now() - interval '2 days'
        limit 10000
     );
    get diagnostics v_batch = row_count;
    v_total := v_total + v_batch;
    exit when v_batch < 10000 or v_total >= p_max_rows;
  end loop;
  return v_total;
end
$$;

select intel.secure_new_objects();
