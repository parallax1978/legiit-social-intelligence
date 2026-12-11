-- Legiit Intelligence — core schema
-- Everything the new application owns lives in the isolated `intel` schema.
-- Nothing in `public` (the previous application's tables) or `auth` is modified.
-- All statements are idempotent and non-destructive.

create schema if not exists intel;
comment on schema intel is 'Legiit Intelligence application schema (isolated from the legacy public tables).';

create extension if not exists pg_trgm with schema extensions;

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------
create or replace function intel.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end
$$;

create or replace function intel.new_referral_code()
returns text
language sql
volatile
set search_path = ''
as $$
  -- 8 chars, unambiguous alphabet (no 0/O/1/I/L)
  select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
  from generate_series(1, 8)
$$;

-- ---------------------------------------------------------------------------
-- accounts
-- ---------------------------------------------------------------------------
create table if not exists intel.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  -- Private. Free text the customer wrote during onboarding about their business.
  business_context text,
  -- Private. Structured personalisation derived from business_context:
  -- { industries: string[], audience: string, goals: string[], formats: string[], summary: string }
  focus jsonb not null default '{}'::jsonb,
  onboarding_status text not null default 'pending'
    check (onboarding_status in ('pending', 'completed', 'skipped')),
  -- A public X handle the customer says is theirs. Never treated as verified ownership.
  x_handle text check (x_handle is null or x_handle ~ '^[A-Za-z0-9_]{1,15}$'),
  timezone text,
  theme text not null default 'system' check (theme in ('system', 'light', 'dark')),
  referral_code text not null unique default intel.new_referral_code(),
  referred_by uuid references auth.users (id) on delete set null,
  welcome_email_sent_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists profiles_touch on intel.profiles;
create trigger profiles_touch before update on intel.profiles
  for each row execute function intel.touch_updated_at();

create table if not exists intel.user_roles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('admin')),
  granted_at timestamptz not null default now(),
  granted_by uuid
);

create table if not exists intel.email_preferences (
  user_id uuid primary key references auth.users (id) on delete cascade,
  research_complete boolean not null default true,
  digest text not null default 'off' check (digest in ('off', 'daily', 'weekly')),
  content_alerts boolean not null default false,
  product_updates boolean not null default false,
  unsubscribed_all boolean not null default false,
  last_digest_at timestamptz,
  last_alert_at timestamptz,
  updated_at timestamptz not null default now()
);

drop trigger if exists email_preferences_touch on intel.email_preferences;
create trigger email_preferences_touch before update on intel.email_preferences
  for each row execute function intel.touch_updated_at();

create table if not exists intel.email_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  to_email text not null,
  kind text not null,
  subject text,
  provider_message_id text,
  status text not null default 'sent' check (status in ('sent', 'failed', 'skipped')),
  error text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists email_log_user_idx on intel.email_log (user_id, created_at desc);
create index if not exists email_log_kind_idx on intel.email_log (kind, created_at desc);

create table if not exists intel.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  -- Visible, non-secret start of the key so customers can tell keys apart ("li_live_AB12…").
  prefix text not null,
  -- sha256 hex of the full key. The key itself is shown once and never stored.
  key_hash text not null unique,
  scopes text[] not null default '{}',
  created_via text not null default 'app' check (created_via in ('app', 'extension')),
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists api_keys_user_idx on intel.api_keys (user_id, created_at desc);

create table if not exists intel.referrals (
  id uuid primary key default gen_random_uuid(),
  referrer_user_id uuid not null references auth.users (id) on delete cascade,
  referred_user_id uuid not null unique references auth.users (id) on delete cascade,
  code text not null,
  status text not null default 'signed_up' check (status in ('signed_up', 'verified', 'active')),
  created_at timestamptz not null default now(),
  verified_at timestamptz,
  activated_at timestamptz,
  check (referrer_user_id <> referred_user_id)
);
create index if not exists referrals_referrer_idx on intel.referrals (referrer_user_id, created_at desc);

create table if not exists intel.referral_visits (
  code text not null,
  day date not null default (now() at time zone 'utc')::date,
  visits integer not null default 0,
  primary key (code, day)
);

-- Fixed-window counters used for abuse prevention and daily usage allowances.
create table if not exists intel.rate_limits (
  bucket text not null,
  window_start timestamptz not null,
  count integer not null default 0,
  primary key (bucket, window_start)
);
create index if not exists rate_limits_window_idx on intel.rate_limits (window_start);

-- Atomically consume `p_cost` units from a fixed window. Returns whether the request is allowed.
create or replace function intel.take_rate_limit(
  p_bucket text,
  p_window_seconds integer,
  p_limit integer,
  p_cost integer default 1
)
returns table (allowed boolean, used integer, remaining integer, reset_at timestamptz)
language plpgsql
set search_path = ''
as $$
declare
  v_start timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_count integer;
begin
  insert into intel.rate_limits as r (bucket, window_start, count)
  values (p_bucket, v_start, 0)
  on conflict (bucket, window_start) do nothing;

  update intel.rate_limits r
     set count = r.count + p_cost
   where r.bucket = p_bucket
     and r.window_start = v_start
     and r.count + p_cost <= p_limit
  returning r.count into v_count;

  if v_count is null then
    select r.count into v_count from intel.rate_limits r
     where r.bucket = p_bucket and r.window_start = v_start;
    return query select false, coalesce(v_count, 0), greatest(p_limit - coalesce(v_count, 0), 0),
                        v_start + make_interval(secs => p_window_seconds);
  else
    return query select true, v_count, greatest(p_limit - v_count, 0),
                        v_start + make_interval(secs => p_window_seconds);
  end if;
end
$$;

-- Read a counter without consuming it (used to show customers what they have left today).
create or replace function intel.peek_rate_limit(p_bucket text, p_window_seconds integer)
returns integer
language sql
stable
set search_path = ''
as $$
  select coalesce((
    select r.count from intel.rate_limits r
     where r.bucket = p_bucket
       and r.window_start = to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds)
  ), 0)
$$;
