-- Legiit Intelligence — public-content corpus
-- Posts, creators, timestamped metric observations, topics and the provider-call ledger.
-- Rules that this schema encodes:
--   * A metric that was not observed is NULL. It is never stored as zero.
--   * posted_at is derived deterministically from the post id; it is never a retrieval time.
--   * Every observation records when it was observed and which provider call produced it.
--   * Records that fail integrity checks are quarantined, not deleted and not shown.

-- ---------------------------------------------------------------------------
-- topics (discovered from research demand and findings; never a hand-maintained list)
-- ---------------------------------------------------------------------------
create table if not exists intel.topics (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null,
  description text,
  parent_id uuid references intel.topics (id) on delete set null,
  status text not null default 'candidate'
    check (status in ('active', 'candidate', 'paused', 'merged')),
  merged_into uuid references intel.topics (id) on delete set null,
  origin text not null default 'user_demand'
    check (origin in ('user_demand', 'onboarding', 'discovered', 'admin')),
  aliases text[] not null default '{}',
  -- What counts as on-topic / off-topic, and search phrasing that has worked:
  -- { scope: string, include: string[], exclude: string[], queries: string[] }
  guidance jsonb not null default '{}'::jsonb,
  -- Demand: how much customers care (followers of the topic, recent research on it).
  demand_score numeric not null default 0,
  follower_count integer not null default 0,
  research_count integer not null default 0,
  last_demand_at timestamptz,
  -- Supply: what we hold.
  post_count integer not null default 0,
  qualified_post_count integer not null default 0,
  -- Reach distribution of on-topic posts, used for niche-adaptive qualification.
  -- { n, window_days, views: {p25,p50,p75,p90}, velocity: {p50,p75,p90}, computed_at }
  cohort jsonb,
  cohort_computed_at timestamptz,
  is_public boolean not null default false, -- shown on public topic pages only when substantial
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists topics_status_idx on intel.topics (status, demand_score desc);
create index if not exists topics_name_trgm_idx on intel.topics using gin (name extensions.gin_trgm_ops);

drop trigger if exists topics_touch on intel.topics;
create trigger topics_touch before update on intel.topics
  for each row execute function intel.touch_updated_at();

create table if not exists intel.topic_relations (
  topic_id uuid not null references intel.topics (id) on delete cascade,
  related_topic_id uuid not null references intel.topics (id) on delete cascade,
  kind text not null default 'related' check (kind in ('related', 'subtopic', 'adjacent')),
  weight numeric not null default 1,
  evidence_count integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (topic_id, related_topic_id),
  check (topic_id <> related_topic_id)
);

-- Which background lens last covered which topic (coordination: no overlapping work).
create table if not exists intel.topic_lens_state (
  topic_id uuid not null references intel.topics (id) on delete cascade,
  lens text not null,
  last_run_at timestamptz,
  last_run_id uuid,
  last_yield integer,          -- qualified items the last pass produced
  consecutive_empty integer not null default 0,
  next_due_at timestamptz,
  primary key (topic_id, lens)
);
create index if not exists topic_lens_due_idx on intel.topic_lens_state (lens, next_due_at);

-- Private: which topics a customer cares about.
create table if not exists intel.user_topics (
  user_id uuid not null references auth.users (id) on delete cascade,
  topic_id uuid not null references intel.topics (id) on delete cascade,
  weight numeric not null default 1,
  source text not null default 'onboarding'
    check (source in ('onboarding', 'research', 'manual', 'inferred')),
  created_at timestamptz not null default now(),
  primary key (user_id, topic_id)
);
create index if not exists user_topics_topic_idx on intel.user_topics (topic_id);

-- ---------------------------------------------------------------------------
-- creators
-- ---------------------------------------------------------------------------
create table if not exists intel.creators (
  id uuid primary key default gen_random_uuid(),
  platform text not null default 'x' check (platform in ('x')),
  handle text not null check (handle ~ '^[A-Za-z0-9_]{1,15}$'),
  handle_lower text generated always as (lower(handle)) stored,
  platform_user_id text,
  display_name text,
  bio text,
  followers integer check (followers is null or followers >= 0),
  following integer check (following is null or following >= 0),
  verified_type text,
  followers_observed_at timestamptz,
  profile_observed_at timestamptz,
  status text not null default 'active'
    check (status in ('active', 'unavailable', 'removed', 'quarantined')),
  status_reason text,
  discovered_via text not null default 'research',
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  post_count integer not null default 0,
  qualified_post_count integer not null default 0,
  outlier_post_count integer not null default 0,
  latest_baseline_id uuid,
  baseline_checked_at timestamptz,
  -- Latest public grade summary (full report lives in creator_reports).
  grade jsonb,
  grade_updated_at timestamptz,
  is_public boolean not null default false, -- public creator page enabled (enough substance)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (platform, handle_lower)
);
create index if not exists creators_followers_idx on intel.creators (followers);
create index if not exists creators_last_seen_idx on intel.creators (last_seen_at desc);
create index if not exists creators_handle_trgm_idx on intel.creators using gin (handle_lower extensions.gin_trgm_ops);

drop trigger if exists creators_touch on intel.creators;
create trigger creators_touch before update on intel.creators
  for each row execute function intel.touch_updated_at();

-- Timestamped follower observations (creator growth is only reported from real snapshots).
create table if not exists intel.creator_snapshots (
  id bigint generated always as identity primary key,
  creator_id uuid not null references intel.creators (id) on delete cascade,
  observed_at timestamptz not null default now(),
  followers integer,
  following integer,
  source text not null default 'search',
  provider_call_id uuid
);
create index if not exists creator_snapshots_creator_idx on intel.creator_snapshots (creator_id, observed_at desc);

-- An account's own typical performance, computed from its recent comparable posts.
create table if not exists intel.creator_baselines (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid not null references intel.creators (id) on delete cascade,
  computed_at timestamptz not null default now(),
  window_days integer not null,
  sample_size integer not null,
  -- 'reliable' (enough comparable, matured posts), 'limited', 'insufficient'
  reliability text not null check (reliability in ('reliable', 'limited', 'insufficient')),
  median_views numeric,
  p25_views numeric,
  p75_views numeric,
  mad_log_views numeric,     -- robust spread of log10(views)
  median_likes numeric,
  median_engagement numeric,
  median_engagement_rate numeric,
  posts_per_week numeric,
  sample_post_ids text[] not null default '{}',   -- platform post ids in the sample
  method jsonb not null default '{}'::jsonb,       -- filters used: post types, min age hours, etc.
  provider_call_id uuid
);
create index if not exists creator_baselines_creator_idx on intel.creator_baselines (creator_id, computed_at desc);

-- ---------------------------------------------------------------------------
-- posts
-- ---------------------------------------------------------------------------
create table if not exists intel.posts (
  id uuid primary key default gen_random_uuid(),
  platform text not null default 'x' check (platform in ('x')),
  platform_post_id text not null check (platform_post_id ~ '^[0-9]{5,25}$'),
  creator_id uuid not null references intel.creators (id) on delete cascade,
  url text not null,
  text text,
  lang text,
  -- Derived from the post id (X snowflake). Never a retrieval time.
  posted_at timestamptz not null,
  post_type text not null default 'unknown'
    check (post_type in ('original', 'reply', 'quote', 'repost', 'unknown')),
  media_type text not null default 'unknown'
    check (media_type in ('none', 'image', 'video', 'link', 'poll', 'unknown')),
  -- Latest observed value of each metric (NULL = never observed).
  views bigint check (views is null or views >= 0),
  likes integer check (likes is null or likes >= 0),
  replies integer check (replies is null or replies >= 0),
  reposts integer check (reposts is null or reposts >= 0),
  quotes integer check (quotes is null or quotes >= 0),
  bookmarks integer check (bookmarks is null or bookmarks >= 0),
  author_followers integer,          -- follower count at the latest observation that had one
  metrics_observed_at timestamptz,
  observation_count integer not null default 0,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  status text not null default 'active'
    check (status in ('active', 'unavailable', 'removed', 'quarantined')),
  status_reason text,
  -- 'provider_reported': returned by the provider and present in its citations.
  -- 'corroborated': seen again by an independent later retrieval with consistent metrics.
  evidence text not null default 'provider_reported'
    check (evidence in ('provider_reported', 'corroborated')),
  discovered_via text not null default 'research',
  -- Qualification snapshot produced by the single shared qualification engine.
  classification text
    check (classification in ('verified_outlier', 'high_performer', 'emerging', 'discussion', 'unqualified')),
  assessment jsonb,
  assessed_at timestamptz,
  performance_score numeric,
  tsv tsvector generated always as (to_tsvector('english', coalesce(text, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (platform, platform_post_id)
);
create index if not exists posts_creator_idx on intel.posts (creator_id, posted_at desc);
create index if not exists posts_posted_idx on intel.posts (posted_at desc);
create index if not exists posts_class_idx on intel.posts (classification, posted_at desc) where status = 'active';
create index if not exists posts_score_idx on intel.posts (performance_score desc nulls last) where status = 'active';
create index if not exists posts_tsv_idx on intel.posts using gin (tsv);
create index if not exists posts_refresh_idx on intel.posts (metrics_observed_at) where status = 'active';

drop trigger if exists posts_touch on intel.posts;
create trigger posts_touch before update on intel.posts
  for each row execute function intel.touch_updated_at();

-- Every time a post's metrics were seen. Velocity and acceleration come only from these rows.
create table if not exists intel.post_observations (
  id bigint generated always as identity primary key,
  post_id uuid not null references intel.posts (id) on delete cascade,
  observed_at timestamptz not null default now(),
  views bigint,
  likes integer,
  replies integer,
  reposts integer,
  quotes integer,
  bookmarks integer,
  author_followers integer,
  source text not null check (source in ('search', 'timeline', 'thread', 'profile', 'legacy_import')),
  provider_call_id uuid,
  cited boolean not null default false,   -- post id was in the provider's own citation list for that call
  flags text[] not null default '{}'      -- integrity flags, e.g. 'views_regressed', 'likes_exceed_views'
);
create index if not exists post_observations_post_idx on intel.post_observations (post_id, observed_at desc);
create index if not exists post_observations_call_idx on intel.post_observations (provider_call_id);

-- Topic relevance judged on the post's actual content (not on hashtags or bios).
create table if not exists intel.post_topics (
  post_id uuid not null references intel.posts (id) on delete cascade,
  topic_id uuid not null references intel.topics (id) on delete cascade,
  relevance numeric not null check (relevance >= 0 and relevance <= 1),
  reason text,
  assessed_at timestamptz not null default now(),
  primary key (post_id, topic_id)
);
create index if not exists post_topics_topic_idx on intel.post_topics (topic_id, relevance desc);

-- AI interpretation of a post (always labelled as interpretation in the product).
create table if not exists intel.post_analysis (
  post_id uuid primary key references intel.posts (id) on delete cascade,
  hook text,              -- the opening line / device, described
  hook_type text,
  format text,
  angle text,
  emotion text,
  narrative text,
  content_type text,      -- insight, tutorial, opinion, story, news, promo, question, complaint, meme...
  audience_signal text,   -- complaint | question | desire | objection | none
  controversy numeric,    -- 0..1
  is_promotional boolean,
  summary text,
  model text,
  analyzed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- provider-call ledger (every Grok request; measured cost straight from the provider)
-- ---------------------------------------------------------------------------
create table if not exists intel.provider_calls (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  provider text not null default 'xai',
  model text not null,
  -- plan | search | baseline | profile | refresh | relevance | synthesis | route | answer | content | grade | topics | brief | digest | probe
  operation text not null,
  -- who caused it
  origin text not null check (origin in ('user', 'agent', 'system', 'api', 'mcp', 'extension', 'admin')),
  lens text,                         -- background lens / agent key when origin = 'agent'
  user_id uuid references auth.users (id) on delete set null,
  run_id uuid,
  job_id uuid,
  status text not null check (status in ('ok', 'error', 'rejected')),
  http_status integer,
  error_code text,
  error_message text,
  duration_ms integer,
  input_tokens integer,
  cached_input_tokens integer,
  output_tokens integer,
  reasoning_tokens integer,
  search_calls integer,
  posts_fetched integer,
  users_fetched integer,
  tool_calls jsonb,                  -- the searches the model actually ran
  cost_usd numeric(14, 8),
  cost_ticks bigint,                 -- provider-reported, 1 USD = 1e10 ticks
  cost_source text not null default 'provider_reported'
    check (cost_source in ('provider_reported', 'estimated', 'unknown')),
  fingerprint text,                  -- normalised request identity for reuse/duplicate accounting
  response_id text,
  -- outcome accounting (filled in after ingestion)
  candidates integer,
  new_posts integer,
  duplicate_posts integer,
  new_creators integer,
  rejected_items integer
);
create index if not exists provider_calls_created_idx on intel.provider_calls (created_at desc);
create index if not exists provider_calls_run_idx on intel.provider_calls (run_id);
create index if not exists provider_calls_user_idx on intel.provider_calls (user_id, created_at desc);
create index if not exists provider_calls_op_idx on intel.provider_calls (operation, created_at desc);
create index if not exists provider_calls_lens_idx on intel.provider_calls (lens, created_at desc);

-- What has already been searched, so equivalent searches are reused instead of repeated.
create table if not exists intel.search_ledger (
  fingerprint text primary key,
  kind text not null,                  -- discovery | baseline | profile | refresh
  topic_id uuid references intel.topics (id) on delete set null,
  params jsonb not null default '{}'::jsonb,
  last_run_at timestamptz not null default now(),
  run_count integer not null default 1,
  reuse_count integer not null default 0,
  last_candidates integer,
  last_new_posts integer,
  last_qualified integer,
  post_ids uuid[] not null default '{}',
  provider_call_id uuid
);
create index if not exists search_ledger_topic_idx on intel.search_ledger (topic_id, last_run_at desc);

-- ---------------------------------------------------------------------------
-- set-based ingestion helpers (coalescing upserts: new NULLs never erase known values)
-- ---------------------------------------------------------------------------
create or replace function intel.upsert_creators(p_items jsonb)
returns table (handle_lower text, id uuid, is_new boolean)
language sql
set search_path = ''
as $$
  with src as (
    select distinct on (lower(x.handle))
           x.handle, x.display_name, x.bio, x.followers, x.following, x.verified_type,
           x.platform_user_id, x.observed_at, x.discovered_via, x.profile_observed
      from jsonb_to_recordset(p_items) as x(
             handle text, display_name text, bio text, followers integer, following integer,
             verified_type text, platform_user_id text, observed_at timestamptz,
             discovered_via text, profile_observed boolean)
     where x.handle ~ '^[A-Za-z0-9_]{1,15}$'
     order by lower(x.handle), x.followers desc nulls last
  )
  insert into intel.creators as c (
    platform, handle, display_name, bio, followers, following, verified_type, platform_user_id,
    followers_observed_at, profile_observed_at, discovered_via)
  select 'x', s.handle, s.display_name, s.bio, s.followers, s.following, s.verified_type, s.platform_user_id,
         case when s.followers is not null then coalesce(s.observed_at, now()) end,
         case when s.profile_observed then coalesce(s.observed_at, now()) end,
         coalesce(s.discovered_via, 'research')
    from src s
  on conflict (platform, handle_lower) do update set
    handle = excluded.handle,
    display_name = coalesce(excluded.display_name, c.display_name),
    bio = coalesce(excluded.bio, c.bio),
    followers = coalesce(excluded.followers, c.followers),
    following = coalesce(excluded.following, c.following),
    verified_type = coalesce(excluded.verified_type, c.verified_type),
    platform_user_id = coalesce(excluded.platform_user_id, c.platform_user_id),
    followers_observed_at = coalesce(excluded.followers_observed_at, c.followers_observed_at),
    profile_observed_at = coalesce(excluded.profile_observed_at, c.profile_observed_at),
    last_seen_at = now()
  returning c.handle_lower, c.id, (c.xmax = 0) as is_new
$$;

create or replace function intel.upsert_posts(p_items jsonb)
returns table (platform_post_id text, id uuid, is_new boolean)
language sql
set search_path = ''
as $$
  with src as (
    select distinct on (x.platform_post_id)
           x.platform_post_id, x.creator_id, x.url, x.text, x.lang, x.posted_at,
           x.post_type, x.media_type, x.discovered_via
      from jsonb_to_recordset(p_items) as x(
             platform_post_id text, creator_id uuid, url text, text text, lang text,
             posted_at timestamptz, post_type text, media_type text, discovered_via text)
     where x.platform_post_id ~ '^[0-9]{5,25}$' and x.creator_id is not null and x.posted_at is not null
     order by x.platform_post_id, length(coalesce(x.text, '')) desc
  )
  insert into intel.posts as p (
    platform, platform_post_id, creator_id, url, text, lang, posted_at, post_type, media_type, discovered_via)
  select 'x', s.platform_post_id, s.creator_id, s.url, s.text, s.lang, s.posted_at,
         coalesce(s.post_type, 'unknown'), coalesce(s.media_type, 'unknown'), coalesce(s.discovered_via, 'research')
    from src s
  on conflict (platform, platform_post_id) do update set
    text = case when length(coalesce(excluded.text, '')) > length(coalesce(p.text, '')) then excluded.text else p.text end,
    lang = coalesce(p.lang, excluded.lang),
    post_type = case when p.post_type = 'unknown' then excluded.post_type else p.post_type end,
    media_type = case when p.media_type = 'unknown' then excluded.media_type else p.media_type end,
    last_seen_at = now()
  returning p.platform_post_id, p.id, (p.xmax = 0) as is_new
$$;

-- Recompute the denormalised "latest metrics" on posts from their observations.
create or replace function intel.refresh_post_metrics(p_post_ids uuid[])
returns void
language sql
set search_path = ''
as $$
  update intel.posts p set
    views = coalesce((select o.views from intel.post_observations o
                       where o.post_id = p.id and o.views is not null and not ('rejected' = any (o.flags))
                       order by o.observed_at desc limit 1), p.views),
    likes = coalesce((select o.likes from intel.post_observations o
                       where o.post_id = p.id and o.likes is not null and not ('rejected' = any (o.flags))
                       order by o.observed_at desc limit 1), p.likes),
    replies = coalesce((select o.replies from intel.post_observations o
                         where o.post_id = p.id and o.replies is not null and not ('rejected' = any (o.flags))
                         order by o.observed_at desc limit 1), p.replies),
    reposts = coalesce((select o.reposts from intel.post_observations o
                         where o.post_id = p.id and o.reposts is not null and not ('rejected' = any (o.flags))
                         order by o.observed_at desc limit 1), p.reposts),
    quotes = coalesce((select o.quotes from intel.post_observations o
                        where o.post_id = p.id and o.quotes is not null and not ('rejected' = any (o.flags))
                        order by o.observed_at desc limit 1), p.quotes),
    bookmarks = coalesce((select o.bookmarks from intel.post_observations o
                           where o.post_id = p.id and o.bookmarks is not null and not ('rejected' = any (o.flags))
                           order by o.observed_at desc limit 1), p.bookmarks),
    author_followers = coalesce((select o.author_followers from intel.post_observations o
                                  where o.post_id = p.id and o.author_followers is not null
                                  order by o.observed_at desc limit 1), p.author_followers),
    metrics_observed_at = (select max(o.observed_at) from intel.post_observations o
                            where o.post_id = p.id and (o.views is not null or o.likes is not null)
                              and not ('rejected' = any (o.flags))),
    observation_count = (select count(*) from intel.post_observations o where o.post_id = p.id),
    last_seen_at = now()
  where p.id = any (p_post_ids)
$$;

create or replace function intel.record_observations(p_items jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_count integer;
begin
  insert into intel.post_observations (
    post_id, observed_at, views, likes, replies, reposts, quotes, bookmarks,
    author_followers, source, provider_call_id, cited, flags)
  select x.post_id, coalesce(x.observed_at, now()), x.views, x.likes, x.replies, x.reposts, x.quotes, x.bookmarks,
         x.author_followers, x.source, x.provider_call_id, coalesce(x.cited, false), coalesce(x.flags, '{}')
    from jsonb_to_recordset(p_items) as x(
           post_id uuid, observed_at timestamptz, views bigint, likes integer, replies integer,
           reposts integer, quotes integer, bookmarks integer, author_followers integer,
           source text, provider_call_id uuid, cited boolean, flags text[])
   where x.post_id is not null;
  get diagnostics v_count = row_count;

  perform intel.refresh_post_metrics(array(
    select distinct (e ->> 'post_id')::uuid from jsonb_array_elements(p_items) e where e ->> 'post_id' is not null));

  return v_count;
end
$$;

-- Niche reach distribution for a topic (on-topic, active posts in the window with observed views).
create or replace function intel.compute_topic_cohort(p_topic_id uuid, p_window_days integer default 30, p_min_relevance numeric default 0.6)
returns jsonb
language sql
stable
set search_path = ''
as $$
  with base as (
    select p.views::numeric as views,
           greatest(extract(epoch from (coalesce(p.metrics_observed_at, now()) - p.posted_at)) / 3600.0, 1.0) as age_hours
      from intel.post_topics pt
      join intel.posts p on p.id = pt.post_id
     where pt.topic_id = p_topic_id
       and pt.relevance >= p_min_relevance
       and p.status = 'active'
       and p.views is not null
       and p.post_type in ('original', 'quote', 'unknown')
       and p.posted_at >= now() - make_interval(days => p_window_days)
  )
  select jsonb_build_object(
    'n', count(*),
    'window_days', p_window_days,
    'views', jsonb_build_object(
      'p25', percentile_cont(0.25) within group (order by views),
      'p50', percentile_cont(0.50) within group (order by views),
      'p75', percentile_cont(0.75) within group (order by views),
      'p90', percentile_cont(0.90) within group (order by views)),
    'velocity', jsonb_build_object(
      'p50', percentile_cont(0.50) within group (order by views / age_hours),
      'p75', percentile_cont(0.75) within group (order by views / age_hours),
      'p90', percentile_cont(0.90) within group (order by views / age_hours)),
    'computed_at', now())
  from base
$$;

-- The comparable posts a baseline was computed from, so an evaluated post can be
-- excluded from its own baseline exactly: [{ id, views, likes, engagement, posted_at, post_type }]
alter table intel.creator_baselines add column if not exists sample jsonb not null default '[]'::jsonb;
