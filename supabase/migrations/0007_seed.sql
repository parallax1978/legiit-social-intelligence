-- Legiit Intelligence — registry of background agents.
-- Names and descriptions are refreshed on every run of this migration; operator choices
-- (enabled, paused, interval) are never overwritten.

insert into intel.agents (key, name, description, category, paid, interval_minutes, sort) values
  ('standouts', 'Standout Scout',
   'Finds posts that are performing exceptionally well in each niche customers care about, with a bias toward lesser-known creators.',
   'lens', true, 360, 10),
  ('momentum', 'Momentum Tracker',
   'Watches for subjects that several independent creators have started talking about, before they become saturated.',
   'lens', true, 720, 20),
  ('voices', 'Audience Listener',
   'Collects the frustrations, questions and wishes real people are posting about in each niche.',
   'lens', true, 1440, 30),
  ('debates', 'Debate Monitor',
   'Finds contested opinions and disagreements that are drawing unusual engagement.',
   'lens', true, 1440, 40),
  ('creators', 'Creator Profiler',
   'Establishes what is normal for a creator so genuine breakouts can be told apart from business as usual, and discovers new creators.',
   'lens', true, 360, 50),
  ('patterns', 'Pattern Analyst',
   'Studies proven posts to identify the hooks, formats and angles that keep working across independent creators.',
   'lens', true, 720, 60),
  ('opportunities', 'Opportunity Writer',
   'Turns fresh evidence into specific content opportunities: topic, hook, format, audience and an original angle.',
   'lens', true, 720, 70),
  ('refresher', 'Metrics Refresher',
   'Re-checks promising recent posts so growth over time is measured from real observations.',
   'system', true, 180, 80),
  ('explorer', 'Topic Explorer',
   'Grows the topic map from what research uncovers and what customers ask about.',
   'system', true, 720, 90),
  ('briefings', 'Daily Briefing Writer',
   'Prepares each active customer''s personal briefing from the latest findings.',
   'system', true, 60, 100),
  ('digests', 'Digest Mailer',
   'Sends the email briefings and alerts customers opted into.',
   'system', false, 60, 110),
  ('housekeeping', 'Housekeeping',
   'Expires stale findings, refreshes niche statistics and keeps the job queue tidy.',
   'system', false, 60, 120)
on conflict (key) do update set
  name = excluded.name,
  description = excluded.description,
  category = excluded.category,
  paid = excluded.paid,
  sort = excluded.sort;

select intel.secure_new_objects();
