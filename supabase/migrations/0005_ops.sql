-- Legiit Intelligence — operations: durable job queue, background agents, settings, audit, health

-- ---------------------------------------------------------------------------
-- durable jobs
-- ---------------------------------------------------------------------------
create table if not exists intel.jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed', 'dead', 'cancelled')),
  -- Lower runs first. User-initiated work = 10, follow-up/interactive = 20, background = 100.
  priority integer not null default 100,
  run_at timestamptz not null default now(),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  locked_by text,
  locked_until timestamptz,
  -- Only one live (queued or running) job may exist per dedupe key.
  dedupe_key text,
  run_id uuid,
  user_id uuid,
  lens text,
  -- 'paid' jobs call the AI provider; a global pause holds them back without losing them.
  paid boolean not null default true,
  background boolean not null default false,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists jobs_ready_idx on intel.jobs (priority, run_at) where status = 'queued';
create index if not exists jobs_running_idx on intel.jobs (locked_until) where status = 'running';
create index if not exists jobs_run_idx on intel.jobs (run_id);
create index if not exists jobs_kind_idx on intel.jobs (kind, created_at desc);
create unique index if not exists jobs_dedupe_uq on intel.jobs (dedupe_key)
  where dedupe_key is not null and status in ('queued', 'running');

create or replace function intel.enqueue_job(
  p_kind text,
  p_payload jsonb default '{}'::jsonb,
  p_priority integer default 100,
  p_run_at timestamptz default now(),
  p_dedupe_key text default null,
  p_run_id uuid default null,
  p_user_id uuid default null,
  p_lens text default null,
  p_paid boolean default true,
  p_background boolean default false,
  p_max_attempts integer default 3
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into intel.jobs (kind, payload, priority, run_at, dedupe_key, run_id, user_id, lens, paid, background, max_attempts)
  values (p_kind, coalesce(p_payload, '{}'::jsonb), p_priority, coalesce(p_run_at, now()), p_dedupe_key,
          p_run_id, p_user_id, p_lens, p_paid, p_background, p_max_attempts)
  on conflict (dedupe_key) where dedupe_key is not null and status in ('queued', 'running') do nothing
  returning id into v_id;

  if v_id is null and p_dedupe_key is not null then
    select j.id into v_id from intel.jobs j
     where j.dedupe_key = p_dedupe_key and j.status in ('queued', 'running')
     limit 1;
  end if;
  return v_id;
end
$$;

-- Lease up to p_limit ready jobs. Expired leases are recovered; exhausted jobs are parked as 'dead'.
-- p_hold_paid / p_hold_background let an operator pause paid work without dropping it.
create or replace function intel.claim_jobs(
  p_worker text,
  p_limit integer default 4,
  p_lease_seconds integer default 330,
  p_max_running integer default 12,
  p_hold_paid boolean default false,
  p_hold_background boolean default false,
  p_held_lenses text[] default '{}'
)
returns setof intel.jobs
language plpgsql
set search_path = ''
as $$
declare
  v_running integer;
  v_take integer;
begin
  -- park jobs whose lease expired and that have no attempts left
  update intel.jobs j
     set status = 'dead', finished_at = now(), updated_at = now(),
         error = coalesce(j.error, 'Lease expired after final attempt')
   where j.status = 'running' and j.locked_until < now() and j.attempts >= j.max_attempts;

  select count(*) into v_running from intel.jobs j where j.status = 'running' and j.locked_until >= now();
  v_take := least(p_limit, greatest(p_max_running - v_running, 0));
  if v_take <= 0 then
    return;
  end if;

  return query
  with candidates as (
    select j.id
      from intel.jobs j
     where ((j.status = 'queued' and j.run_at <= now())
         or (j.status = 'running' and j.locked_until < now()))
       and not (p_hold_paid and j.paid and j.background)
       and not (p_hold_background and j.background)
       and not (j.background and j.lens is not null and j.lens = any (p_held_lenses))
     order by j.priority asc, j.run_at asc
     limit v_take
     for update skip locked
  )
  update intel.jobs j
     set status = 'running',
         locked_by = p_worker,
         locked_until = now() + make_interval(secs => p_lease_seconds),
         attempts = j.attempts + 1,
         started_at = coalesce(j.started_at, now()),
         updated_at = now()
    from candidates c
   where j.id = c.id
  returning j.*;
end
$$;

create or replace function intel.complete_job(p_id uuid, p_worker text, p_result jsonb default null)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_ok boolean;
begin
  update intel.jobs j
     set status = 'done', result = p_result, finished_at = now(), updated_at = now(),
         locked_by = null, locked_until = null, error = null
   where j.id = p_id and j.status = 'running' and j.locked_by = p_worker
  returning true into v_ok;
  return coalesce(v_ok, false);
end
$$;

-- p_retry = false marks a non-recoverable failure (never retried).
create or replace function intel.fail_job(
  p_id uuid,
  p_worker text,
  p_error text,
  p_retry boolean default true,
  p_delay_seconds integer default 30
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_status text;
begin
  update intel.jobs j
     set status = case when p_retry and j.attempts < j.max_attempts then 'queued' else 'failed' end,
         run_at = case when p_retry and j.attempts < j.max_attempts
                       then now() + make_interval(secs => p_delay_seconds) else j.run_at end,
         finished_at = case when p_retry and j.attempts < j.max_attempts then null else now() end,
         error = left(p_error, 2000),
         locked_by = null, locked_until = null, updated_at = now()
   where j.id = p_id and j.status = 'running' and j.locked_by = p_worker
  returning j.status into v_status;
  return v_status;
end
$$;

-- Extend a lease while a long step is still working.
create or replace function intel.extend_job(p_id uuid, p_worker text, p_lease_seconds integer default 330)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_ok boolean;
begin
  update intel.jobs j
     set locked_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   where j.id = p_id and j.status = 'running' and j.locked_by = p_worker
  returning true into v_ok;
  return coalesce(v_ok, false);
end
$$;

-- ---------------------------------------------------------------------------
-- background agents ("lenses") and their run history
-- ---------------------------------------------------------------------------
create table if not exists intel.agents (
  key text primary key,
  name text not null,
  description text not null default '',
  -- research lenses run inside topic sweeps; system agents run on their own schedule
  category text not null default 'lens' check (category in ('lens', 'system')),
  paid boolean not null default true,
  enabled boolean not null default true,
  paused boolean not null default false,
  interval_minutes integer not null default 360,
  last_run_at timestamptz,
  next_run_at timestamptz,
  last_status text,
  last_error text,
  config jsonb not null default '{}'::jsonb,
  sort integer not null default 100,
  updated_at timestamptz not null default now()
);

create table if not exists intel.agent_runs (
  id uuid primary key default gen_random_uuid(),
  agent text not null,
  topic_id uuid,
  run_id uuid,                    -- research run it took part in, if any
  status text not null default 'running' check (status in ('running', 'ok', 'empty', 'error', 'skipped')),
  -- { searches, posts_new, creators_new, findings_new, findings_updated, note }
  summary jsonb not null default '{}'::jsonb,
  cost_usd numeric(14, 8) not null default 0,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists agent_runs_agent_idx on intel.agent_runs (agent, started_at desc);

-- ---------------------------------------------------------------------------
-- settings (operator-controlled policy), audit trail, system events
-- ---------------------------------------------------------------------------
create table if not exists intel.settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table if not exists intel.audit_log (
  id bigint generated always as identity primary key,
  actor_user_id uuid,
  action text not null,
  target text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_log_created_idx on intel.audit_log (created_at desc);

create table if not exists intel.system_events (
  id bigint generated always as identity primary key,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  source text not null,
  code text,
  message text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists system_events_created_idx on intel.system_events (created_at desc);
create index if not exists system_events_level_idx on intel.system_events (level, created_at desc);

-- ---------------------------------------------------------------------------
-- reporting helpers for the admin cost dashboard
-- ---------------------------------------------------------------------------
create or replace function intel.cost_breakdown(p_from timestamptz, p_to timestamptz, p_dimension text)
returns table (
  bucket text,
  calls bigint,
  failed_calls bigint,
  cost_usd numeric,
  measured_cost_usd numeric,
  estimated_cost_usd numeric,
  failed_cost_usd numeric,
  input_tokens bigint,
  cached_input_tokens bigint,
  output_tokens bigint,
  reasoning_tokens bigint,
  search_calls bigint,
  posts_fetched bigint,
  users_fetched bigint,
  new_posts bigint,
  duplicate_posts bigint,
  new_creators bigint
)
language sql
stable
set search_path = ''
as $$
  select
    case p_dimension
      when 'day' then to_char(date_trunc('day', c.created_at at time zone 'utc'), 'YYYY-MM-DD')
      when 'model' then c.model
      when 'operation' then c.operation
      when 'origin' then c.origin
      when 'lens' then coalesce(c.lens, case when c.origin = 'agent' then 'shared' else '(not background)' end)
      when 'user' then coalesce(c.user_id::text, '(background)')
      when 'run' then coalesce(c.run_id::text, '(no run)')
      else 'all'
    end as bucket,
    count(*) as calls,
    count(*) filter (where c.status <> 'ok') as failed_calls,
    coalesce(sum(c.cost_usd), 0) as cost_usd,
    coalesce(sum(c.cost_usd) filter (where c.cost_source = 'provider_reported'), 0) as measured_cost_usd,
    coalesce(sum(c.cost_usd) filter (where c.cost_source = 'estimated'), 0) as estimated_cost_usd,
    coalesce(sum(c.cost_usd) filter (where c.status <> 'ok'), 0) as failed_cost_usd,
    coalesce(sum(c.input_tokens), 0)::bigint,
    coalesce(sum(c.cached_input_tokens), 0)::bigint,
    coalesce(sum(c.output_tokens), 0)::bigint,
    coalesce(sum(c.reasoning_tokens), 0)::bigint,
    coalesce(sum(c.search_calls), 0)::bigint,
    coalesce(sum(c.posts_fetched), 0)::bigint,
    coalesce(sum(c.users_fetched), 0)::bigint,
    coalesce(sum(c.new_posts), 0)::bigint,
    coalesce(sum(c.duplicate_posts), 0)::bigint,
    coalesce(sum(c.new_creators), 0)::bigint
  from intel.provider_calls c
  where c.created_at >= p_from and c.created_at < p_to
  group by 1
  order by 4 desc
$$;

create or replace function intel.queue_overview()
returns table (kind text, status text, jobs bigint, oldest timestamptz)
language sql
stable
set search_path = ''
as $$
  select j.kind, j.status, count(*), min(j.created_at)
    from intel.jobs j
   where j.status in ('queued', 'running', 'failed', 'dead')
      or j.created_at >= now() - interval '24 hours'
   group by j.kind, j.status
   order by j.kind, j.status
$$;
