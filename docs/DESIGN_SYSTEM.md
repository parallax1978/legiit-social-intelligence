# Design system

Legiit Intelligence should feel like a premium research product: calm, typographic, evidence-led.
It must not look like a generated admin template.

## 1. Brand (from the Legiit Brand Guideline 2026)

| Element | Value |
|---|---|
| Purple (primary) | `#8A12DC` |
| Pink (secondary) | `#EB47AC` |
| Dark | `#101828` |
| White | `#FFFFFF` |
| Brand gradient | `#8A12DC → #EB47AC` (left to right) |
| Typeface | Inter (all weights), served locally |
| Logo | `public/brand/legiit-logo-on-light.svg`, `public/brand/legiit-logo-on-dark.svg`; React: `<LegiitLogo />` |

Logo rules: never recolour, stretch, outline or add effects; keep clear space of at least the height
of the "L" around it; minimum height 20px. The product name is written **Legiit Intelligence**
(the logo followed by the word "Intelligence" in Inter 600).

## 2. Principles

1. **Evidence is the hero.** A post, its measured numbers and where they came from get the visual
   weight. Interface chrome recedes.
2. **Editorial, not "dashboard".** Type-led layout, generous spacing, hairline dividers. A bordered
   box is used only for a discrete object (a post, a finding, a form). No grids of identical cards.
3. **One accent.** Purple means action or selection. The gradient is reserved for the single primary
   action on a screen, the brand mark, and Breakout emphasis. Pink is not used for small text on white.
4. **Nothing decorative.** No icon unless it disambiguates. No chart without at least three real data
   points. No badges for technical states. No marketing headlines inside the product.
5. **Honest states.** Loading looks like the content that is coming. Progress shows real steps.
   Empty states say what will appear and offer one action. Errors say what happened and what to do.
6. **Numbers are typeset.** Tabular figures, compact form (12.4K), unknown values shown as "—" with
   the hint "Not reported". Dates show both absolute and relative time.

## 3. Tokens (`src/app/globals.css`)

Tailwind 4 theme variables. Use the semantic names in components; raw scale steps only inside tokens.

**Scales**

- `brand-50…950` built around `#8A12DC` (600).
  50 `#FAF4FF` · 100 `#F3E6FF` · 200 `#E8CFFF` · 300 `#D5A6FE` · 400 `#BC6EF7` · 500 `#A23DEC` ·
  600 `#8A12DC` · 700 `#7410B9` · 800 `#600F97` · 900 `#4D0E78` · 950 `#310452`
- `pink-50…900` built around `#EB47AC` (500).
  50 `#FEF1F9` · 100 `#FDE4F4` · 200 `#FCC9EA` · 300 `#FA9FD8` · 400 `#F56EC2` · 500 `#EB47AC` ·
  600 `#D62790` · 700 `#B81A76` · 800 `#971861` · 900 `#7C1952`
- `ink-25…950` neutral scale ending in the brand dark.
  25 `#FCFCFD` · 50 `#F9FAFB` · 100 `#F2F4F7` · 200 `#EAECF0` · 300 `#D0D5DD` · 400 `#98A2B3` ·
  500 `#667085` · 600 `#475467` · 700 `#344054` · 800 `#1D2939` · 900 `#101828` · 950 `#0C111D`

**Semantic colours** (light → dark)

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | white | ink-950 | page |
| `--surface` | white | `#131A2A` | objects (post, panel) |
| `--surface-sunken` | ink-50 | `#0F1524` | wells, code, table headers |
| `--border` | ink-200 | `#232C3F` | hairlines |
| `--border-strong` | ink-300 | `#344054` | inputs |
| `--text` | ink-900 | ink-100 | primary text |
| `--text-muted` | ink-600 | ink-400 | secondary text |
| `--text-subtle` | ink-500 | ink-500 | captions, placeholders |
| `--accent` | brand-600 | brand-400 | links, selection, focus |
| `--accent-soft` | brand-50 | `rgba(162,61,236,.14)` | selected rows, quiet highlights |
| `--positive` | `#067647` | `#47CD89` | confirmations |
| `--caution` | `#B54708` | `#FDB022` | warnings, "emerging" |
| `--danger` | `#B42318` | `#F97066` | destructive, errors |

**Shape and depth**: radii 6 / 10 / 14 / 20 / full; shadows `xs` and `sm` only (plus a focus ring:
`0 0 0 3px` accent at 28% opacity). Borders do the separating, not shadows.

**Type** (Inter, `font-feature-settings: "cv11","ss01"`; numbers use `tabular-nums`)

| Role | Size / line | Weight | Tracking |
|---|---|---|---|
| Display (marketing) | 48–60 / 1.05 | 650 | −0.03em |
| Page title | 28–30 / 36 | 650 | −0.02em |
| Section title | 20–22 / 28 | 600 | −0.015em |
| Item title | 16–17 / 24 | 600 | −0.01em |
| Body | 15 / 24 | 400 | 0 |
| Small | 13 / 20 | 400–500 | 0 |
| Label (sparingly) | 12 / 16 | 600 | 0.04em, uppercase |

**Layout**: page max width 1200px; reading column 720px; gutters 24px (16px on phones); header 60px,
sticky, translucent. Desktop navigation is a top bar — never a tall sidebar. Phones get a bottom tab
bar with the four primary destinations.

**Motion**: 150–200ms ease-out for hover/focus/disclosure; no entrance animations on content;
respect `prefers-reduced-motion`.

**Themes**: light and dark, both first-class. `class="dark"` on `<html>`, set before paint from the
`theme` cookie (`system` | `light` | `dark`), toggled from the account menu, saved to the profile.

## 4. Components

`src/components/ui` (primitives — small, accessible, no external UI library):
Button (primary = gradient, secondary = outline, ghost, danger; sm/md/lg; pending state), Field
(label, hint, error), Input, Textarea (auto-growing), Select, Checkbox, Switch, Segmented control,
Dialog and Sheet (native `<dialog>`), Menu, Tabs, Tooltip, Toast, Skeleton, Avatar (initials),
Tag (quiet), EmptyState, ErrorState, CopyButton, Stat, Sparkline (≥ 3 points only), ProgressSteps,
SectionHeading, Prose (safe renderer for report text: paragraphs, emphasis, lists and `[P3]`
evidence references — never raw HTML).

`src/components/evidence` (the product's signature objects):

- **PostEvidence** — author line (name, @handle, followers), the post text exactly as retrieved
  (clamped with "Show more"), MetricRow, the class label with the engine's one-sentence performance
  statement, publication date, "Measured <time>" and a "View on X" source link. Actions: Save,
  Investigate, Create from this. Variants: `full`, `compact`, `quote`.
- **ClassLabel** — Breakout / High performer / Emerging / Discussion as quiet text with a small mark.
  Breakout may use the gradient. Never a loud pill, never interchangeable styling.
- **HowWeKnow** — disclosure under a post: creator's usual views and how many posts that is based on,
  the multiple, how it compares with other posts on the subject, when each number was observed, and
  whether it was reported once or confirmed on a second check. Calculated values are labelled
  "Calculated"; AI readings are labelled "Our interpretation".
- **MetricRow** — views, likes, replies, reposts, bookmarks. Unknown = "—" (title: "Not reported").
- **EvidenceRef** — the `[P3]` chip in report text; hover/tap shows the post, click scrolls to it.

## 5. Page blueprints

**Home (`/`)** — one clear promise, one primary action (Create free account), then *real* examples
from the library (a breakout with its numbers and the creator's usual; an emerging subject with its
evidence), a three-step "how it works" in plain words, what makes the evidence trustworthy, platforms
(X now; others in development), closing call to action. No stock imagery, no logo walls, no invented
testimonials or statistics.

**Welcome (`/welcome`)** — one question in natural language ("What do you create, and for whom?"),
with examples; optional. "Skip for now" is always visible. After submitting, the customer lands on
`/today` while their topics are researched.

**Intelligence dashboard (`/today`)** — default after sign-in. Top: the date and the briefing
headline (what matters today). Then: *What to know* (standouts with evidence, momentum),
*What to create* (ideas grounded in findings, each with "Draft this"), *From the audience*,
*Creators to watch*. Right rail on desktop: the customer's topics (add / remove) and a compact
"Ask anything" box that opens the Research workspace. While first research runs: honest progress.

**Research workspace (`/research`, `/research/[id]`)** — a composer ("What do you want to find out?")
with depth choice and example questions; a list of past research. Inside a session: the conversation
as a document — question, live progress steps, then the report (answer first, then findings, patterns,
trends, audience, opportunities, limitations), the evidence list, suggested follow-ups, and a
composer for follow-up questions and content requests. Share and Save are explicit actions.

**Creators (`/creators`, `/creators/[handle]`)** — enter any public handle to get a report on its
public posts: typical reach, consistency, breakout rate, what its best posts have in common, tracked
history. Clear note: public data only, not affiliated, entering a handle does not claim ownership.

**Saved, Watchlists, Rankings, Referrals, Developers, Settings** — simple, list-first pages.

**Admin (`/admin`)** — the one place where operational language is allowed. Overview (health, spend,
queue), Costs, Agents, Controls (presets and every policy setting with plain explanations), Queue,
Customers, Data (quarantine and removal requests).

## 6. Writing

Voice: a sharp, plain-spoken analyst. Short sentences. Specific numbers. No hype.

| Say | Not |
|---|---|
| Breakout | Verified outlier, viral |
| this creator's usual (median of 14 recent posts) | baseline, benchmark |
| more reach than about 90% of the posts we have measured on this subject | 90th percentile, cohort |
| Measured 2 hours ago | Last synced, fetched |
| Not reported | N/A, null, 0 |
| research, report | job, run, pipeline, query |
| Looking again with a different approach | retrying, refinement loop |
| Our interpretation | AI analysis, insight engine |
| We search X through Grok and report what we can measure | real-time, complete, verified data |
| In development | Coming soon™, beta |

Rules:

- Never claim completeness or real-time coverage. Searches return samples; say "we found", "we measured".
- Separate what was observed from what is interpreted, every time.
- No internal vocabulary outside `/admin`: tokens, cron, queue, RLS, schema, telemetry, provider, LLM.
- Buttons are verbs ("Start research", "Draft this", "Save"). Errors name the next step.
- X content: always show the author's handle and link to the original post. State once per page
  where it applies: "Legiit Intelligence is independent and not affiliated with X Corp."

## 7. Accessibility and quality bar

- WCAG AA contrast in both themes; visible focus on every interactive element; full keyboard use.
- Live regions for research progress; headings in order; labels on every input; targets ≥ 40px.
- Every page is checked rendered — desktop (1440) and phone (390), light and dark — before it is done.
- No layout shift when data arrives; skeletons match the final layout.
