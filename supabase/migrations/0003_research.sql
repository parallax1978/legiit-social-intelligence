-- Legiit Intelligence — research (private by default)
-- A session is a conversation. Each question inside it may start a research run:
-- a durable, resumable investigation executed step by step by background jobs.

create table if not exists intel.research_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default 'New research',
  status text not null default 'active' check (status in ('active', 'archived')),
  origin text not null default 'app' check (origin in ('app', 'api', 'mcp', 'extension')),
  is_saved boolean not null default false,
  -- Rolling conversation memory: the current brief and a compact evidence summary.
  context jsonb not null default '{}'::jsonb,
  topic_ids uuid[] not null default '{}',
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists research_sessions_user_idx on intel.research_sessions (user_id, last_message_at desc);

drop trigger if exists research_sessions_touch on intel.research_sessions;
create trigger research_sessions_touch before update on intel.research_sessions
  for each row execute function intel.touch_updated_at();

create table if not exists intel.research_runs (
  id uuid primary key default gen_random_uuid(),
  session_id uuid references intel.research_sessions (id) on delete cascade,
  user_id uuid references auth.users (id) on delete cascade,   -- NULL for background research
  origin text not null check (origin in ('user', 'agent', 'api', 'mcp', 'extension', 'admin')),
  -- For background research: which topic and which lenses this sweep covers.
  -- { topic_id, lenses: string[], reason }
  mission jsonb,
  topic_id uuid references intel.topics (id) on delete set null,
  question text not null,
  depth text not null default 'standard' check (depth in ('quick', 'standard', 'deep')),
  -- The research brief the planner produced (intent, scope, relevance definition, constraints).
  brief jsonb,
  -- Snapshot of the policy values this run was started with (so admin changes don't alter it mid-flight).
  policy jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'complete', 'partial', 'failed', 'cancelled')),
  -- planning | searching | evaluating | refining | verifying | writing | done
  phase text not null default 'planning',
  round integer not null default 0,
  -- Customer-facing progress timeline: [{ key, label, status, detail, at }]
  progress jsonb not null default '[]'::jsonb,
  -- { searches, posts_seen, posts_new, relevant, qualified, outliers, high_performers, emerging, creators, baselines }
  stats jsonb not null default '{}'::jsonb,
  -- Strategy memory across rounds: what was tried and what it yielded.
  strategy jsonb not null default '{}'::jsonb,
  -- The final structured report.
  report jsonb,
  -- { sufficient: boolean, reasons: string[], limitations: string[] }
  quality jsonb,
  cost_usd numeric(14, 8) not null default 0,
  error jsonb,
  notify_on_complete boolean not null default false,
  notified_at timestamptz,
  viewed_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  heartbeat_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists research_runs_session_idx on intel.research_runs (session_id, created_at);
create index if not exists research_runs_user_idx on intel.research_runs (user_id, created_at desc);
create index if not exists research_runs_status_idx on intel.research_runs (status, created_at desc);
create index if not exists research_runs_topic_idx on intel.research_runs (topic_id, created_at desc);

drop trigger if exists research_runs_touch on intel.research_runs;
create trigger research_runs_touch before update on intel.research_runs
  for each row execute function intel.touch_updated_at();

create table if not exists intel.research_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references intel.research_sessions (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  -- question | report | answer | content | notice
  kind text not null,
  content text not null default '',
  -- Structured payload for assistant messages (report, answer with evidence, generated content).
  data jsonb,
  run_id uuid references intel.research_runs (id) on delete set null,
  status text not null default 'complete' check (status in ('pending', 'complete', 'failed')),
  created_at timestamptz not null default now()
);
create index if not exists research_messages_session_idx on intel.research_messages (session_id, created_at);

-- One row per search angle a run executed (the strategy trail).
create table if not exists intel.run_searches (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references intel.research_runs (id) on delete cascade,
  round integer not null default 1,
  lens text,                         -- background lens that asked for it, if any
  -- { key, purpose, instructions, from_date, to_date, exclude_handles, allow_handles, max_turns }
  angle jsonb not null,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'done', 'failed', 'reused', 'skipped')),
  provider_call_id uuid,
  fingerprint text,
  candidates integer,
  new_posts integer,
  relevant integer,
  qualified integer,
  notes text,                        -- what the model observed (leads, adjacent topics)
  leads jsonb,                       -- { next_queries: string[], related_topics: string[], creators: string[] }
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists run_searches_run_idx on intel.run_searches (run_id, round);

-- Evidence set of a run. Relevance here is to THIS question (stricter than topic relevance).
create table if not exists intel.run_posts (
  run_id uuid not null references intel.research_runs (id) on delete cascade,
  post_id uuid not null references intel.posts (id) on delete cascade,
  source text not null check (source in ('live', 'library')),
  round integer not null default 1,
  search_id uuid,
  relevance numeric check (relevance is null or (relevance >= 0 and relevance <= 1)),
  relevance_reason text,
  -- Classification at the time of this run (posts.classification may evolve later).
  classification text,
  -- example: proof of what works | discussion: audience voice | rejected
  role text check (role in ('example', 'discussion', 'rejected')),
  reject_reason text,
  rank integer,
  alias text,                        -- short id used in prompts/reports (P1, P2 …)
  created_at timestamptz not null default now(),
  primary key (run_id, post_id)
);
create index if not exists run_posts_post_idx on intel.run_posts (post_id);

create table if not exists intel.run_creators (
  run_id uuid not null references intel.research_runs (id) on delete cascade,
  creator_id uuid not null references intel.creators (id) on delete cascade,
  baseline_status text not null default 'pending'
    check (baseline_status in ('pending', 'running', 'done', 'failed', 'reused', 'skipped')),
  baseline_id uuid,
  created_at timestamptz not null default now(),
  primary key (run_id, creator_id)
);

-- ---------------------------------------------------------------------------
-- content generated for a customer from their research (always original)
-- ---------------------------------------------------------------------------
create table if not exists intel.content_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  session_id uuid references intel.research_sessions (id) on delete set null,
  -- post | thread | hooks | angles | video_concept | script | image_concept | calendar
  kind text not null,
  platform text,                    -- any social platform the customer wants to publish on
  title text not null default '',
  -- { items: [...], notes, based_on: { finding_ids, post_ids, opportunity } }
  content jsonb not null default '{}'::jsonb,
  source jsonb not null default '{}'::jsonb,
  status text not null default 'ready' check (status in ('pending', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists content_drafts_user_idx on intel.content_drafts (user_id, created_at desc);

drop trigger if exists content_drafts_touch on intel.content_drafts;
create trigger content_drafts_touch before update on intel.content_drafts
  for each row execute function intel.touch_updated_at();
