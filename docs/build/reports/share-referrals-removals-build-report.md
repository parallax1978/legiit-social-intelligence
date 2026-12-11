# Sharing, referral statistics, removal requests: build report

## Files written
- `src/lib/share/types.ts`: pure. Snapshot schemas, view types, allow-list builders, evidence withdrawal.
- `src/lib/share/index.ts`: server. Re-exports `types.ts`.
- `src/lib/referrals/stats.ts`
- `src/lib/removals/index.ts`
- `tests/unit/share-snapshot.test.ts`, `tests/integration/share-referrals-removals.test.ts`

## Exported functions
**share/index.ts**
- `createShare(actor, input: ShareSource, opts?: { now?: Date }): Promise<{ token: string; url: string }>`
- `findShare(actor, input): Promise<{ token; url } | null>`: returns the active link and creates nothing.
- `revokeShare(actor, token, opts?: { now? }): Promise<{ token; revoked: true }>`
- `listShares(actor, opts?: { limit?; activeOnly? }): Promise<ShareListItem[]>`: newest first. Each item has `token`, `url`, `kind`, `title`, `source`, `createdAt`, `viewCount`, `revoked` and `revokedAt`.
- `getSharedSnapshot(token, opts?: { countView?: boolean }): Promise<SharedView | null>`, where `SharedView = { kind, title, sharedAt, snapshot, withdrawn }`. Page metadata should pass `countView: false` so the visit isn't counted twice.

**share/types.ts**
- Builders: `buildResearchSnapshot`, `buildCreatorReportSnapshot` and `buildDraftSnapshot(source, sharedAt)`. A malformed source throws `SnapshotError`.
- Read-time helpers: `withdrawEvidence(snapshot, { postIds, handles })`, `stripMarkers`, `parseSnapshot`, `isShareToken`, `shareUrl` and `draftShareTitle`.
- Constants: `SHARE_PATH = "/r"`, `MAX_ACTIVE_SHARES = 50`.
- The zod schemas.

**referrals/stats.ts**
- `getReferralStats(actor): Promise<{ code, link, visits, signups, verified, bonusResearchPerDay, bonusPerReferral, cap }>`
- `listReferrals(actor, opts?: { limit?; cursor? }): Promise<{ items: { joinedAt: "YYYY-MM-DD"; status }[]; nextCursor }>`
- `referralLink`, `referralBonus`, `REFERRAL_STATUS_LABEL`

**removals/index.ts**
- `submitRemovalRequest(input, { ip, now? }): Promise<{ id }>`
- `listRemovalRequests(admin, { status?, limit?, cursor? }): Promise<{ items: RemovalRequestView[]; nextCursor }>`
- `getRemovalRequest(admin, id): Promise<RemovalRequestView | null>`
- `resolveRemovalRequest(admin, id, "remove" | "reject", { now? }): Promise<RemovalOutcome>`, where `RemovalOutcome` holds the request view plus `decision`, `alreadyDecided` and the counts of what changed.
- `parseRemovalReference`, `removalRequestBucket`, `REMOVAL_LIMITS`

`RemovalRequestView` is a superset of `RemovalRequestView` in `admin/types.ts`; it adds `link` and `resolvedBy`.

**Errors**
- Customer-facing failures are `ResearchError` with code `not_found`, `not_ready`, `allowance_reached`, `unavailable` or `invalid_input`.
- Non-operators get `AdminNotFoundError` (code `not_found`), raised by `assertOperator`.

## Checks run (real output)
- `npx tsc --noEmit`: 0 errors across the whole project.
- `npx eslint` on my 6 files: clean.
- Unit tests: 14/14 passed, twice in a row.
- Integration tests: 9/9 passed, twice in a row.
- After the runs, psql showed none of my test rows left: creators, shares, removal requests, users, events, rate-limit rows and audit rows.

## Decisions and deviations
1. **Link path is `/r/<token>`, not `/s/` as the brief says.** ARCHITECTURE.md, `pages-common.md` and `public-site.md` put the page at `src/app/r/[token]`, so `/s/` links would 404. The path is the single constant `SHARE_PATH`.
2. **Snapshots:**
   - Every field is copied by name, then the result is checked against a strict schema.
   - Research snapshots leave out `followups` and `version`.
   - The snapshot carries its own `version: 1`.
   - Draft items keep their evidence aliases as well as label, body and notes.
   - A draft's title is written by code from its kind and platform (for example "Thread for X"). The stored draft title is not used, because it may repeat the request.
3. **Tokens and limits:**
   - Tokens are 24 random bytes, base64url, giving 32 characters.
   - Two shares of the same source created at the same moment: the older one stands.
   - The limit of 50 counts active links only.
4. **Reading a share:**
   - Evidence is withdrawn when its post is quarantined, removed, missing, or belongs to a creator who was removed or set aside. That creator is also dropped from `report.creators`.
   - Dangling `[P#]` markers are stripped from the text. The text itself is kept.
5. **Creator reports under removal:**
   - A shared creator report stops resolving once the creator is removed or set aside, or has an open or completed removal request.
   - `createShare` refuses such a report with `unavailable`.
6. **Removal precaution on submit:**
   - It is idempotent and is re-applied when the same request arrives again.
   - If it fails, a `removal_precaution_failed` event is logged and the request is still accepted.
   - Input is validated before the rate limit is taken, so rejected input does not count.
   - Stored forms: posts as `https://x.com/i/status/<id>`, creators as `@handle`.
7. **Removing a creator:**
   - I update `intel.creators` directly (status, status_reason, is_public, by id).
   - Posts are quarantined directly on `intel.posts`, same semantics as `quarantinePost`. Only active or unavailable posts change, in chunks of 100, up to 50,000.
   - A handle the library has never seen gets a placeholder row with status `removed`, so ingestion's blocked-status check keeps it out later.
   - One `creator_removed` event is written.
   - Removing a post uses `quarantinePost`.
   - Both re-hide findings that rest only on the removed posts, including findings created since the request arrived.
8. **Deciding:**
   - Repeating the same decision returns `alreadyDecided` and does nothing.
   - The opposite decision on a decided request is refused with `invalid_input`.
   - "reject" restores nothing.
   - Every new request is audited as `removal.submit` (actor null, `{ kind }`). Every decision is audited as `removal.resolve` with the counts.
   - The requester's email and reason never go into audit rows, events or logs.
9. **Referrals:**
   - `referral_visits` has no customer grant, so it is read with the service client, filtered by the actor's own code (read through `actor.db`).
   - The referral columns read stay within the customer's column grant. The test checks this with a real signed-in client.
   - Verified counts `verified` and `active`, exactly as `usage.ts` applies the bonus.

## Assumptions about other layers
- I use `assertOperator` from `src/lib/admin/guard.ts` and `handlesUnderRemoval` from `src/lib/creators/rankings.ts`. Both are new and not yet committed.
- Corpus, feed and saved readers hide anything whose status is not `active`.
- Off Vercel, `clientIp` returns "unknown", so in local development the removal limit applies to the whole site (5 a day).

## Changes needed in files I do not own
- **`src/lib/admin/data.ts`:** `REMOVAL_DECISIONS_AVAILABLE` is still `false`. Wire the console to `listRemovalRequests`, `getRemovalRequest` and `resolveRemovalRequest`.
- **Corpus (`ingest.ts` / `posts.ts`):**
  - A post that was never in the library cannot get a placeholder row (that needs a `creator_id`), so a later search could bring it in. Ingestion should skip post ids under a completed removal request.
  - Suggest adding a batch `quarantinePosts(ids, reason)` and a `setCreatorStatus` so removals stop writing those rows directly.
- **Pages, REST and MCP:**
  - `/removal` must pass `clientIp(headers)` and show the `ResearchError` message.
  - `/r/[token]` should call `getSharedSnapshot(token, { countView: false })` in its metadata.
  - REST and MCP must check API-key scopes before calling these functions.

## Not verified or left out
- Two simultaneous `createShare` or submit calls for the same thing: handled in code, but not tested.
- The 50,000-post cap when removing a creator was not exercised.
- No pages were built (out of scope).
