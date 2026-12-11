-- Legiit Intelligence — proactive intelligence, collections, sharing and creator reports

-- ---------------------------------------------------------------------------
-- findings: what background research (and user research) has established.
-- The dashboard is a personalised view over these rows.
-- ---------------------------------------------------------------------------
create table if not exists intel.findings (
  id uuid primary key default gen_random_uuid(),
  -- standout_post | emerging_topic | trend | pattern | audience_voice | debate | opportunity | creator_to_watch
  kind text not null,
  topic_id uuid references intel.topics (id) on delete cascade,
  title text not null,
  summary text not null default '',
  -- Structured payload per kind (see docs/ARCHITECTURE.md → Findings).
  body jsonb not null default '{}'::jsonb,
  -- How strong the evidence is. 'signal' = early/emerging; 'demonstrated' = supported by repeated, independent evidence.
  evidence_level text not null default 'signal' check (evidence_level in ('signal', 'demonstrated')),
  independent_creators integer not null default 0,
  evidence_count integer not null default 0,
  score numeric not null default 0,
  lens text,                          -- which background lens produced it
  source_run_id uuid references intel.research_runs (id) on delete set null,
  -- Stable identity of the idea, used to update instead of repeating it.
  novelty_key text not null,
  status text not null default 'active' check (status in ('active', 'superseded', 'expired', 'hidden')),
  first_seen_at timestamptz not null default now(),
  last_confirmed_at timestamptz not null default now(),
  valid_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (kind, topic_id, novelty_key)
);
create index if not exists findings_topic_idx on intel.findings (topic_id, kind, score desc) where status = 'active';
create index if not exists findings_recent_idx on intel.findings (last_confirmed_at desc) where status = 'active';

drop trigger if exists findings_touch on intel.findings;
create trigger findings_touch before update on intel.findings
  for each row execute function intel.touch_updated_at();

create table if not exists intel.finding_posts (
  finding_id uuid not null references intel.findings (id) on delete cascade,
  post_id uuid not null references intel.posts (id) on delete cascade,
  role text not null default 'evidence' check (role in ('evidence', 'example')),
  primary key (finding_id, post_id)
);
create index if not exists finding_posts_post_idx on intel.finding_posts (post_id);

-- The personalised "what should I know and create today?" briefing (private).
create table if not exists intel.daily_briefs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  brief_date date not null,
  status text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  -- { headline, know: [...], create: [...], finding_ids: [...] }
  content jsonb not null default '{}'::jsonb,
  finding_ids uuid[] not null default '{}',
  generated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, brief_date)
);

-- Per-customer state on findings (seen / dismissed).
create table if not exists intel.user_finding_state (
  user_id uuid not null references auth.users (id) on delete cascade,
  finding_id uuid not null references intel.findings (id) on delete cascade,
  seen_at timestamptz,
  dismissed_at timestamptz,
  primary key (user_id, finding_id)
);

-- ---------------------------------------------------------------------------
-- collections (private)
-- ---------------------------------------------------------------------------
create table if not exists intel.saved_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('post', 'finding', 'research', 'draft')),
  post_id uuid references intel.posts (id) on delete cascade,
  finding_id uuid references intel.findings (id) on delete cascade,
  session_id uuid references intel.research_sessions (id) on delete cascade,
  draft_id uuid references intel.content_drafts (id) on delete cascade,
  note text,
  tags text[] not null default '{}',
  source text not null default 'app' check (source in ('app', 'extension', 'api', 'mcp')),
  created_at timestamptz not null default now(),
  check (
    (kind = 'post' and post_id is not null) or
    (kind = 'finding' and finding_id is not null) or
    (kind = 'research' and session_id is not null) or
    (kind = 'draft' and draft_id is not null)
  )
);
create unique index if not exists saved_items_post_uq on intel.saved_items (user_id, post_id) where kind = 'post';
create unique index if not exists saved_items_finding_uq on intel.saved_items (user_id, finding_id) where kind = 'finding';
create unique index if not exists saved_items_research_uq on intel.saved_items (user_id, session_id) where kind = 'research';
create unique index if not exists saved_items_draft_uq on intel.saved_items (user_id, draft_id) where kind = 'draft';
create index if not exists saved_items_user_idx on intel.saved_items (user_id, created_at desc);

create table if not exists intel.watchlists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists watchlists_user_idx on intel.watchlists (user_id, created_at);

create table if not exists intel.watchlist_items (
  id uuid primary key default gen_random_uuid(),
  watchlist_id uuid not null references intel.watchlists (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('creator', 'topic')),
  creator_id uuid references intel.creators (id) on delete cascade,
  topic_id uuid references intel.topics (id) on delete cascade,
  created_at timestamptz not null default now(),
  check ((kind = 'creator' and creator_id is not null) or (kind = 'topic' and topic_id is not null))
);
create unique index if not exists watchlist_items_creator_uq on intel.watchlist_items (watchlist_id, creator_id) where kind = 'creator';
create unique index if not exists watchlist_items_topic_uq on intel.watchlist_items (watchlist_id, topic_id) where kind = 'topic';
create index if not exists watchlist_items_user_idx on intel.watchlist_items (user_id);
create index if not exists watchlist_items_creator_idx on intel.watchlist_items (creator_id);

-- ---------------------------------------------------------------------------
-- creator grader (public-handle analytics; never private account data)
-- ---------------------------------------------------------------------------
create table if not exists intel.creator_reports (
  id uuid primary key default gen_random_uuid(),
  creator_id uuid references intel.creators (id) on delete cascade,
  handle text not null,
  requested_by uuid references auth.users (id) on delete set null,
  requested_via text not null default 'app' check (requested_via in ('app', 'public', 'api', 'mcp', 'extension', 'agent')),
  status text not null default 'queued' check (status in ('queued', 'running', 'complete', 'failed')),
  -- { grade, score, dimensions: {...}, metrics: {...}, top_posts: [...], assessment: {...}, limitations: [...] }
  report jsonb,
  error text,
  cost_usd numeric(14, 8) not null default 0,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists creator_reports_creator_idx on intel.creator_reports (creator_id, created_at desc);
create index if not exists creator_reports_user_idx on intel.creator_reports (requested_by, created_at desc);
create index if not exists creator_reports_handle_idx on intel.creator_reports (lower(handle), created_at desc);

-- Voluntary rankings: a creator only appears if someone explicitly opted that public handle in.
create table if not exists intel.ranking_entries (
  creator_id uuid primary key references intel.creators (id) on delete cascade,
  submitted_by uuid references auth.users (id) on delete set null,
  topic_id uuid references intel.topics (id) on delete set null,
  status text not null default 'listed' check (status in ('listed', 'removed')),
  score numeric,
  grade text,
  opted_in_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- sharing: an explicit action creates a public link to a frozen snapshot.
-- The snapshot contains only what the customer chose to share (no business context, no conversation).
-- ---------------------------------------------------------------------------
create table if not exists intel.shares (
  token text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null check (kind in ('research', 'creator_report', 'draft')),
  session_id uuid references intel.research_sessions (id) on delete cascade,
  run_id uuid references intel.research_runs (id) on delete cascade,
  creator_report_id uuid references intel.creator_reports (id) on delete cascade,
  draft_id uuid references intel.content_drafts (id) on delete cascade,
  title text not null default '',
  snapshot jsonb not null,
  view_count integer not null default 0,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index if not exists shares_user_idx on intel.shares (user_id, created_at desc);

-- Requests from the public to remove a post or creator from Legiit Intelligence.
create table if not exists intel.removal_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('post', 'creator')),
  reference text not null,           -- post URL or handle
  requester_email text,
  reason text,
  status text not null default 'open' check (status in ('open', 'done', 'rejected')),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
