-- Legiit Intelligence — atomic helpers
--
-- Several jobs of one research run finish at the same moment (searches of the same round,
-- baseline checks). Each of them needs to add its cost, its counts and its progress line without
-- overwriting what a sibling just wrote. These helpers do that in ONE statement per call, so
-- nothing is lost to a race. Service-role only (see intel.secure_new_objects()).

-- Add every numeric field of p_delta onto p_base. Non-numeric fields of p_delta are ignored.
create or replace function intel.jsonb_add_numbers(p_base jsonb, p_delta jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_base, '{}'::jsonb) || coalesce((
    select jsonb_object_agg(
             d.key,
             to_jsonb(
               (case when jsonb_typeof(coalesce(p_base, '{}'::jsonb) -> d.key) = 'number'
                     then (p_base ->> d.key)::numeric else 0 end)
               + (d.value #>> '{}')::numeric
             )
           )
      from jsonb_each(coalesce(p_delta, '{}'::jsonb)) as d
     where jsonb_typeof(d.value) = 'number'
  ), '{}'::jsonb);
$$;

-- Insert or update one line of a progress timeline ([{ key, label, status, detail, at }]).
-- A line with the same key is updated in place (its original position is kept); a new key is appended.
create or replace function intel.progress_upsert(p_progress jsonb, p_step jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select case
    when p_step is null or (p_step ->> 'key') is null
      then coalesce(p_progress, '[]'::jsonb)
    when exists (
      select 1 from jsonb_array_elements(coalesce(p_progress, '[]'::jsonb)) as e
       where e ->> 'key' = p_step ->> 'key'
    )
      then (
        select jsonb_agg(case when t.e ->> 'key' = p_step ->> 'key' then t.e || p_step else t.e end order by t.ord)
          from jsonb_array_elements(coalesce(p_progress, '[]'::jsonb)) with ordinality as t(e, ord)
      )
    else coalesce(p_progress, '[]'::jsonb) || jsonb_build_array(p_step)
  end;
$$;

-- One atomic update of a research run's running totals:
--   p_cost       USD to add to cost_usd
--   p_stats_add  counters to add   (e.g. {"searches": 1, "posts_seen": 14})
--   p_stats_set  values to set     (e.g. {"breakouts": 3, "proven": 7})
--   p_step       one progress line to insert or update
-- Always refreshes the heartbeat. Returns false when the run does not exist.
create or replace function intel.run_update(
  p_run uuid,
  p_cost numeric default 0,
  p_stats_add jsonb default null,
  p_stats_set jsonb default null,
  p_step jsonb default null
)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_found boolean;
begin
  update intel.research_runs r
     set cost_usd = r.cost_usd + coalesce(p_cost, 0),
         stats = (case when p_stats_add is null then r.stats
                       else intel.jsonb_add_numbers(r.stats, p_stats_add) end)
                 || coalesce(p_stats_set, '{}'::jsonb),
         progress = case when p_step is null then r.progress
                         else intel.progress_upsert(r.progress, p_step) end,
         heartbeat_at = now()
   where r.id = p_run;
  get diagnostics v_found = row_count;
  return v_found;
end;
$$;

-- Count one view of a shared snapshot (ignored once the link is revoked).
create or replace function intel.share_viewed(p_token text)
returns void
language sql
set search_path = ''
as $$
  update intel.shares set view_count = view_count + 1
   where token = p_token and revoked_at is null;
$$;

-- Add measured cost to a creator report.
create or replace function intel.creator_report_add_cost(p_id uuid, p_cost numeric)
returns void
language sql
set search_path = ''
as $$
  update intel.creator_reports set cost_usd = cost_usd + coalesce(p_cost, 0) where id = p_id;
$$;

-- Adjust a topic's demand counters atomically.
--   p_demand     amount to add to demand_score (may be negative for decay; never drops below 0)
--   p_research   research runs to add to research_count
create or replace function intel.topic_bump(p_topic uuid, p_demand numeric default 0, p_research integer default 0)
returns void
language sql
set search_path = ''
as $$
  update intel.topics
     set demand_score = greatest(demand_score + coalesce(p_demand, 0), 0),
         research_count = research_count + coalesce(p_research, 0),
         last_demand_at = case when coalesce(p_demand, 0) > 0 or coalesce(p_research, 0) > 0 then now() else last_demand_at end
   where id = p_topic;
$$;

select intel.secure_new_objects();
