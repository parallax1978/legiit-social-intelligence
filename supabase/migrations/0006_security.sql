-- Legiit Intelligence — privacy and access control
--
-- Model:
--   * `anon` has no access to the intel schema at all.
--   * `authenticated` (a signed-in customer's own token) can reach ONLY that customer's private rows,
--     and only the columns a customer may change. Everything else is denied by default.
--   * The shared public-content corpus (posts, creators, findings, topics …) and all operational
--     tables are reachable only by the application server (`service_role`).
--   * No function in this schema is callable by customers.
--
-- Every later migration that creates tables or functions must end with:
--   select intel.secure_new_objects();

create or replace function intel.secure_new_objects()
returns void
language plpgsql
set search_path = ''
as $$
declare
  r record;
begin
  -- Tables that are not yet protected: enable RLS and start from "no access for customers".
  for r in
    select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'intel' and c.relkind = 'r' and not c.relrowsecurity
  loop
    execute format('alter table intel.%I enable row level security', r.relname);
    execute format('revoke all on table intel.%I from anon, authenticated, public', r.relname);
    execute format('grant all on table intel.%I to service_role', r.relname);
  end loop;

  -- Functions are server-only.
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'intel'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    execute format('grant execute on function %s to service_role', r.sig);
  end loop;

  execute 'grant usage, select on all sequences in schema intel to service_role';
end
$$;

revoke all on schema intel from public, anon;
grant usage on schema intel to authenticated, service_role;

alter default privileges in schema intel revoke all on tables from public, anon, authenticated;
alter default privileges in schema intel revoke execute on functions from public, anon, authenticated;
alter default privileges in schema intel grant all on tables to service_role;
alter default privileges in schema intel grant usage, select on sequences to service_role;
alter default privileges in schema intel grant execute on functions to service_role;

select intel.secure_new_objects();

-- ---------------------------------------------------------------------------
-- Customer-owned rows. (select auth.uid()) is evaluated once per statement.
-- ---------------------------------------------------------------------------

-- profiles: read own; change only the personal fields (never referral or admin-controlled fields)
grant select on intel.profiles to authenticated;
grant update (display_name, business_context, focus, onboarding_status, x_handle, timezone, theme, last_seen_at)
  on intel.profiles to authenticated;
drop policy if exists profiles_select_own on intel.profiles;
create policy profiles_select_own on intel.profiles for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists profiles_update_own on intel.profiles;
create policy profiles_update_own on intel.profiles for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- email preferences
grant select on intel.email_preferences to authenticated;
grant update (research_complete, digest, content_alerts, product_updates, unsubscribed_all)
  on intel.email_preferences to authenticated;
drop policy if exists email_preferences_select_own on intel.email_preferences;
create policy email_preferences_select_own on intel.email_preferences for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists email_preferences_update_own on intel.email_preferences;
create policy email_preferences_update_own on intel.email_preferences for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- API keys: customers can list their keys but never read the stored hash; creation/revocation is server-side
grant select (id, user_id, name, prefix, scopes, created_via, last_used_at, expires_at, revoked_at, created_at)
  on intel.api_keys to authenticated;
drop policy if exists api_keys_select_own on intel.api_keys;
create policy api_keys_select_own on intel.api_keys for select to authenticated
  using ((select auth.uid()) = user_id);

-- referrals: a customer sees the referrals they made
grant select (id, referrer_user_id, status, created_at, verified_at, activated_at) on intel.referrals to authenticated;
drop policy if exists referrals_select_own on intel.referrals;
create policy referrals_select_own on intel.referrals for select to authenticated
  using ((select auth.uid()) = referrer_user_id);

-- followed topics
grant select, insert, delete on intel.user_topics to authenticated;
drop policy if exists user_topics_select_own on intel.user_topics;
create policy user_topics_select_own on intel.user_topics for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists user_topics_insert_own on intel.user_topics;
create policy user_topics_insert_own on intel.user_topics for insert to authenticated
  with check ((select auth.uid()) = user_id);
drop policy if exists user_topics_delete_own on intel.user_topics;
create policy user_topics_delete_own on intel.user_topics for delete to authenticated
  using ((select auth.uid()) = user_id);

-- research sessions: read, rename/save/archive, delete own. Creation is server-side (usage allowances apply).
grant select, delete on intel.research_sessions to authenticated;
grant update (title, status, is_saved) on intel.research_sessions to authenticated;
drop policy if exists research_sessions_select_own on intel.research_sessions;
create policy research_sessions_select_own on intel.research_sessions for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists research_sessions_update_own on intel.research_sessions;
create policy research_sessions_update_own on intel.research_sessions for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists research_sessions_delete_own on intel.research_sessions;
create policy research_sessions_delete_own on intel.research_sessions for delete to authenticated
  using ((select auth.uid()) = user_id);

-- research runs and messages: read own only
grant select on intel.research_runs to authenticated;
drop policy if exists research_runs_select_own on intel.research_runs;
create policy research_runs_select_own on intel.research_runs for select to authenticated
  using ((select auth.uid()) = user_id);

grant select on intel.research_messages to authenticated;
drop policy if exists research_messages_select_own on intel.research_messages;
create policy research_messages_select_own on intel.research_messages for select to authenticated
  using ((select auth.uid()) = user_id);

-- run details: readable when the run is the customer's own
grant select on intel.run_searches, intel.run_posts, intel.run_creators to authenticated;
drop policy if exists run_searches_select_own on intel.run_searches;
create policy run_searches_select_own on intel.run_searches for select to authenticated
  using (exists (select 1 from intel.research_runs r where r.id = run_id and r.user_id = (select auth.uid())));
drop policy if exists run_posts_select_own on intel.run_posts;
create policy run_posts_select_own on intel.run_posts for select to authenticated
  using (exists (select 1 from intel.research_runs r where r.id = run_id and r.user_id = (select auth.uid())));
drop policy if exists run_creators_select_own on intel.run_creators;
create policy run_creators_select_own on intel.run_creators for select to authenticated
  using (exists (select 1 from intel.research_runs r where r.id = run_id and r.user_id = (select auth.uid())));

-- generated content
grant select, delete on intel.content_drafts to authenticated;
grant update (title, content) on intel.content_drafts to authenticated;
drop policy if exists content_drafts_select_own on intel.content_drafts;
create policy content_drafts_select_own on intel.content_drafts for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists content_drafts_update_own on intel.content_drafts;
create policy content_drafts_update_own on intel.content_drafts for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists content_drafts_delete_own on intel.content_drafts;
create policy content_drafts_delete_own on intel.content_drafts for delete to authenticated
  using ((select auth.uid()) = user_id);

-- daily briefs
grant select on intel.daily_briefs to authenticated;
drop policy if exists daily_briefs_select_own on intel.daily_briefs;
create policy daily_briefs_select_own on intel.daily_briefs for select to authenticated
  using ((select auth.uid()) = user_id);

-- finding state (seen / dismissed)
grant select, insert, update, delete on intel.user_finding_state to authenticated;
drop policy if exists user_finding_state_own on intel.user_finding_state;
create policy user_finding_state_own on intel.user_finding_state for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- saved items
grant select, insert, delete on intel.saved_items to authenticated;
grant update (note, tags) on intel.saved_items to authenticated;
drop policy if exists saved_items_select_own on intel.saved_items;
create policy saved_items_select_own on intel.saved_items for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists saved_items_insert_own on intel.saved_items;
create policy saved_items_insert_own on intel.saved_items for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    -- private things can only be saved by their owner
    and (session_id is null or exists (
          select 1 from intel.research_sessions s where s.id = session_id and s.user_id = (select auth.uid())))
    and (draft_id is null or exists (
          select 1 from intel.content_drafts d where d.id = draft_id and d.user_id = (select auth.uid())))
  );
drop policy if exists saved_items_update_own on intel.saved_items;
create policy saved_items_update_own on intel.saved_items for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists saved_items_delete_own on intel.saved_items;
create policy saved_items_delete_own on intel.saved_items for delete to authenticated
  using ((select auth.uid()) = user_id);

-- watchlists
grant select, insert, update, delete on intel.watchlists to authenticated;
drop policy if exists watchlists_own on intel.watchlists;
create policy watchlists_own on intel.watchlists for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

grant select, insert, delete on intel.watchlist_items to authenticated;
drop policy if exists watchlist_items_select_own on intel.watchlist_items;
create policy watchlist_items_select_own on intel.watchlist_items for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists watchlist_items_insert_own on intel.watchlist_items;
create policy watchlist_items_insert_own on intel.watchlist_items for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and exists (select 1 from intel.watchlists w where w.id = watchlist_id and w.user_id = (select auth.uid()))
  );
drop policy if exists watchlist_items_delete_own on intel.watchlist_items;
create policy watchlist_items_delete_own on intel.watchlist_items for delete to authenticated
  using ((select auth.uid()) = user_id);

-- creator reports a customer requested
grant select on intel.creator_reports to authenticated;
drop policy if exists creator_reports_select_own on intel.creator_reports;
create policy creator_reports_select_own on intel.creator_reports for select to authenticated
  using ((select auth.uid()) = requested_by);

-- share links a customer created (creation/revocation is server-side)
grant select on intel.shares to authenticated;
drop policy if exists shares_select_own on intel.shares;
create policy shares_select_own on intel.shares for select to authenticated
  using ((select auth.uid()) = user_id);
