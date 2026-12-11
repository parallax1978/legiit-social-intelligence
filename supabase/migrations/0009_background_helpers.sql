-- Legiit Intelligence — helpers for background research scheduling.
-- Additive and idempotent. Service-role only (see intel.secure_new_objects()).

-- ---------------------------------------------------------------------------
-- Which topics are due for background research, and for which lenses.
-- A topic is due for a lens when that lens agent is switched on and either has never covered
-- the topic or its next pass is due. Topics with a sweep already in progress are left out.
-- Order: topics never covered first (new demand is served quickly), then highest demand,
-- then the longest overdue.
-- ---------------------------------------------------------------------------
create or replace function intel.due_topic_lenses(
  p_now timestamptz default now(),
  p_min_demand numeric default 0,
  p_limit integer default 10
)
returns table (topic_id uuid, lenses text[], demand_score numeric, never_swept boolean)
language sql
stable
set search_path = ''
as $$
  with lens_agents as (
    select a.key
      from intel.agents a
     where a.category = 'lens' and a.enabled and not a.paused
  ),
  due as (
    select t.id as topic_id, t.demand_score, l.key as lens, s.last_run_at, s.next_due_at
      from intel.topics t
      cross join lens_agents l
      left join intel.topic_lens_state s on s.topic_id = t.id and s.lens = l.key
     where t.status = 'active'
       and t.demand_score >= p_min_demand
       and (s.next_due_at is null or s.next_due_at <= p_now)
       and not exists (
         select 1
           from intel.research_runs r
          where r.topic_id = t.id and r.origin = 'agent' and r.status in ('queued', 'running')
       )
  )
  select d.topic_id,
         array_agg(d.lens order by d.lens) as lenses,
         max(d.demand_score) as demand_score,
         bool_and(d.last_run_at is null) as never_swept
    from due d
   group by d.topic_id
   order by bool_and(d.last_run_at is null) desc,
            max(d.demand_score) desc,
            min(coalesce(d.next_due_at, '-infinity'::timestamptz)) asc,
            d.topic_id asc
   limit greatest(p_limit, 0);
$$;

-- ---------------------------------------------------------------------------
-- Record that a lens covered a topic. A pass that produced nothing pushes the next pass
-- further out (interval x 2, x 4, x 8 at most); a pass that produced something resets it.
-- Quiet subjects therefore cost less and less, without anyone maintaining a list.
-- ---------------------------------------------------------------------------
create or replace function intel.record_lens_pass(
  p_topic uuid,
  p_lens text,
  p_run uuid,
  p_yield integer,
  p_interval_minutes integer,
  p_now timestamptz default now()
)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  v_empty integer;
  v_next timestamptz;
  v_interval integer := greatest(coalesce(p_interval_minutes, 360), 5);
begin
  select s.consecutive_empty into v_empty
    from intel.topic_lens_state s
   where s.topic_id = p_topic and s.lens = p_lens
     for update;

  v_empty := case when coalesce(p_yield, 0) > 0 then 0 else coalesce(v_empty, 0) + 1 end;
  v_next := p_now + make_interval(mins => v_interval * least(power(2, least(v_empty, 3))::integer, 8));

  insert into intel.topic_lens_state (topic_id, lens, last_run_at, last_run_id, last_yield, consecutive_empty, next_due_at)
  values (p_topic, p_lens, p_now, p_run, coalesce(p_yield, 0), v_empty, v_next)
  on conflict (topic_id, lens) do update
     set last_run_at = excluded.last_run_at,
         last_run_id = excluded.last_run_id,
         last_yield = excluded.last_yield,
         consecutive_empty = excluded.consecutive_empty,
         next_due_at = excluded.next_due_at;
  return v_next;
end
$$;

-- ---------------------------------------------------------------------------
-- Demand fades unless customers keep it alive. A topic customers follow never drops below
-- (followers x weight), so followed subjects stay on the background schedule.
-- Returns the number of topics whose score changed.
-- ---------------------------------------------------------------------------
create or replace function intel.decay_topic_demand(
  p_factor numeric default 0.9,
  p_follower_weight numeric default 2
)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  update intel.topics t
     set demand_score = greatest(t.follower_count * p_follower_weight, round(t.demand_score * least(greatest(p_factor, 0), 1), 4))
   where t.status in ('active', 'candidate')
     and t.demand_score > 0
     and t.demand_score is distinct from
         greatest(t.follower_count * p_follower_weight, round(t.demand_score * least(greatest(p_factor, 0), 1), 4));
  get diagnostics v_count = row_count;
  return v_count;
end
$$;

select intel.secure_new_objects();
