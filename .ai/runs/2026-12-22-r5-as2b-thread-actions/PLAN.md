# Execution plan — r5-as2b-thread-actions

**Date:** 2026-12-22
**Branch:** `feat/r5-as2b-thread-actions`
**Base:** `main` (`738ba3ac46`)
**Source spec:** `.ai/specs/2026-09-22-assisted-selling.md` (rev 6.7 → 6.8)
**Plan step:** AS2b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (wave 8, tracker #13851)
**Claim run id:** 65154e57-915f-430d-930d-762579a2a3e4

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

> Commit column: a Step's own commit flips its row to `done` with `pending`; the next Step's commit fills in the short SHA (a commit cannot contain its own hash).

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 6.8: labels, opener assignment, join and erase rules, assign errors, AS2b proofs, changelog | inline | done | 0403a2c541 |
| 2 | 2.1 | Staff open assigns the opener (RL-67) with the TC-ASSIST-002 fixture update | inline | done | 16deac81b8 |
| 2 | 2.2 | Request schemas, staff assignee check, role labels, staff names, shared route helpers and locale keys | inline | done | b7573c4a83 |
| 2 | 2.3 | Join, leave and assign commands with the thread lookup, row lock and join path | inline | done | 8a0fa03771 |
| 2 | 2.4 | Staff message post command with the implicit join and race retry | inline | done | 88e9faaa0e |
| 2 | 2.5 | Join, leave, assign and messages routes with guards in the thread organization | inline | done | a8c4b215e6 |
| 2 | 2.6 | Thread detail route with labels, assignee name and priced proposals | inline | done | db5396ab64 |
| 3 | 3.1 | Playwright TC-ASSIST-006 staff thread actions | inline | done | cbb66643ea |
| 3 | 3.2 | Playwright TC-ASSIST-007 thread action races | inline | done | 57ae5b1e29 |
| 3 | 3.3 | Upgrade note fragment assisted-selling-thread-actions | inline | done | d2eb5ac17d |
| 4 | 4.1-review-fix | Review fixes: assign returns the stored version, audit row carries the organization, 404 before version_required, spec §5.1 wording | inline | done | 1bdb517272 |

## Goal

Add the staff thread detail read (`GET /api/assisted_selling/threads/:id`) and the join, leave, assign and post-message actions (`POST /threads/:id/join`, `/leave`, `/assign`, `/messages`), ported from the reference (closed PR #8268 at `bdb747c36a`, Step 5.3 `99acf639ee` and fix commits `4e140a3e52`, `f4a79b727a`, `6590cee302`, `d47ba59673`, `21c3a198f7`, `73ed562e3d`) and corrected to spec rev 6.7/6.8.

The binding task text is the implementation prompt in `.ai/plans/wave8-parts/AS2b.md` (section `## 2.`, primary checkout).

## Scope

Paths under `packages/assisted-selling/src/modules/assisted_selling/` unless stated:

- `commands/threads.ts`: `openThreadCommand` assigns the opener (RL-67); `resolveThreadForCaller`, `lockThreadForWrite`, `joinThreadAsRep`, `joinThreadCommand`, `leaveThreadCommand`, `assignThreadCommand`.
- `commands/messages.ts` (new): `postMessageCommand`.
- `commands/shared.ts`: `requireAssistedSellingStaffAssignee`.
- Routes (new, whole files, each with `openApi`): `api/threads/[id]/route.ts` (GET), `api/threads/[id]/{join,leave,assign,messages}/route.ts` (POST).
- `api/threads/route.ts`: reuses the shared caller/error helpers and the staff-name helper (step 15: a departed assignee's name is hidden).
- `lib/staffRoute.ts` (new): caller resolution, thread-id parsing and the error response, no command bus.
- `data/validators.ts`: join, leave, assign and message-post request schemas.
- `lib/participants.ts`: `resolveParticipantDisplayLabel`, `loadActiveStaffUserIds`, `resolveStaffNames`.
- i18n: five locales + `packages/core/src/compat/locales/assisted_selling/*.json` byte-identical.
- Tests: unit suites listed in the prompt; Playwright TC-ASSIST-006, TC-ASSIST-007; TC-ASSIST-002 fixture update.
- `upgrade-notes/unreleased/2026-12-22-assisted-selling-thread-actions.md`.
- `.ai/specs/2026-09-22-assisted-selling.md` rev 6.8 (first commit).

## Non-goals

- Proposal commands/routes, `lib/liveProposalCount.ts` (AS3); buyer routes and `/thread/events` (AS5); merge/adopt subscribers and system messages (AS4); console pages, composer counter, in-flight locks, basket summary (AS7).
- No `assisted_selling.thread.assigned` event (§6.8 has twelve ids).
- Nothing under `packages/cart`, `packages/core/src/modules/**`, `apps/**`, `ci.yml`, `events.ts`, `acl.ts`, `setup.ts`, `data/entities.ts`, migrations.
- No `test:pg-integration` script, no `*.integration.test.ts`, no `packages/core/package.json` change (RL-2, RL-45 D3).

## Owner decisions applied

- **RL-66 = D-AS2b-1 = B.** A rep with no stored name is "Former team member" only when the `auth.User` is deleted or gone; otherwise the new localized "Team member".
- **RL-67 = D-AS2b-2 = B.** A staff open assigns the opener when the thread has no assignee. Own Step (2.1) with the TC-ASSIST-002 fixture update and a unit case; the §5.1 spec line lands in Step 1.1 with the rest of the rev 6.8 text.

## Differences from the card / reference (R4 log)

1. Paths and gate: `packages/assisted-selling`, gate `yarn workspace @open-mercato/assisted-selling test`/`typecheck`; concurrency proofs as Playwright TC-ASSIST-006/007 (RL-2, RL-45 D3) instead of `__tests__/concurrency.integration.test.ts`.
2. Auth from `routeCtx.auth` (not `getAuthFromRequest`), `401` without principal/tenant; organizations through `resolveAssistedSellingOrganizationIds` (`503 organization_scope_unavailable` on failure, `[]` → `404`); non-uuid `:id` → `400 invalid_thread_id` (the reference detail answered `404`).
3. One exported `resolveThreadForCaller` in `commands/threads.ts`, reused by `commands/messages.ts` (the reference had two copies); `findOneWithDecryption`; `404 thread_not_found` with a translated key; an erased (soft-deleted) thread is a miss on every route.
4. Features checked per record in the thread's organization (S21, audit #31; reference used `organizationId: null`). Route metadata `requireFeatures` kept. Messages need `assisted_selling.messages.post` only.
5. Mutation guards in the thread's organization with `resourceId = thread.id`; the reference used the caller's single selected organization.
6. Every write locks the thread row (`PESSIMISTIC_WRITE`, `refresh: true`, `deletedAt: null`) in `withAtomicFlush(…, { transaction: true })` before reading the participant (serializes with AS6 erase and idle-close). The reference locked only in assign.
7. Closed thread: join and post → `409 thread_closed` (I12, audit #32; reference accepted both). Leave and assign allowed on a closed thread (dated spec line). Detail reads a closed thread.
8. One join-path helper `joinThreadAsRep` (closed check → live mode → `resolveOrBuildRepParticipant`), used by join and by the implicit join of post. Join sets `assigned_actor_id` when NULL (RL-49). Response adds `assignedActorId`.
9. Participant race: only `isUniqueViolation(…, 'assisted_selling_participants_thread_actor_unique_idx')` is caught (reference caught any unique violation); join re-reads the winner with the organization predicate; post retries the transaction once (#9359 messages half; reference answered 500).
10. Post: the implicit join goes through the join path (mode check, `participant.joined`); an already-joined rep posts under `off`. Response adds `joined`. Emits carry `{ tenantId, organizationId }` options.
11. Assign: the version is required (`400 version_required`, audit #33; reference skipped the lock without one); body `updatedAt` else the optimistic-lock header; assignee check through `requireAssistedSellingStaffAssignee` keyed on the thread organization.
12. Leave: participant read carries the organization predicate (AS2a review); the result is `{ threadId, alreadyLeft }` (reference `{ threadId, left }`).
13. Detail: every dependent read filters by the thread's organization (reference: tenant + thread only); thread adds `assignedActorName`; participants add `displayLabel`; messages' `participantId` nullable; proposals add `updatedAt` (audit #34) and `linesAvailable`, and a missing/null/throwing priced read gives `lines: []`, `linesAvailable: false` (reference called `getProposalCartPricedLines` unconditionally).
14. `resolveParticipantDisplayLabel` for NULL `display_name` (Guest, Customer, Former team member, Team member — D-AS2b-1 B).
15. One staff-name helper for the list and the detail; it hides deleted users' names (the AS2a list read deleted users' names).
16. Constant: the existing `ASSISTED_SELLING_MESSAGE_MAX_LENGTH` (AS2a), not the reference's `ASSISTED_SELLING_MESSAGE_BODY_MAX_LENGTH`.
17. RL-67: the open command never returns an existing thread on `main` (an open basket answers `409 thread_already_open`), so the "open returns an existing unassigned thread" branch of the prompt has no code path; only the create path sets the assignee.
18. Route helpers (caller resolution, error response) move to `lib/staffRoute.ts`; `commandBus.execute` and `getCommandInterceptorHttpRejection` stay in each `route.ts` (`command-interceptor-http-coverage`).

## Audit findings carried (spec-level audit `.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md`)

- **I12** — message route posts into closed threads and silently joins without mode check or event; lost participant race → 500. Fixed by differences 7–10.
- **#31** — feature checks with `organizationId: null`. Fixed by difference 4.
- **#32** — messages: closed thread, implicit join, #9359. Fixed by differences 7–10.
- **#33** — assign without a version skips the lock. Fixed by difference 11 (`400 version_required`); no assign event (accepted nice-to-have).
- **#34** — proposals carry no `updatedAt`. Fixed by difference 13.
- No step audit `.ai/analysis/pre-implement-r5-as2b.md` exists in the primary checkout.

## Prerequisites verified on `origin/main` (738ba3ac46)

AS2a (`openThreadCommand`, `findOpenThreadByBuyerCart`, `requireAssistedSellingFeatures`, `enforceAssistedSellingOptimisticLock`, `ASSISTED_SELLING_THREAD_RESOURCE_KIND`, `resolveOrBuildRepParticipant`, `resolveDisplayName`, `ASSISTED_SELLING_MESSAGE_MAX_LENGTH = 2000`, `resolveAssistedSellingOrganizationIds`, `assisted_selling_participants_thread_actor_unique_idx`); CA10a (`getProposalCartPricedLines?(` in `lib/cartAccess.ts`, `async getProposalCartPricedLines(` in cart's `cartService.ts`); AS6 (`eraseAssistedSellingThread`, `anonymizeAssistedSellingRepParticipants`, `sweepIdleThreads`); AS1 (`cart.proposals.view` in `employee` grants, `resolveEffectiveAssistedSellingSettings`); platform (`readOptimisticLockExpected`, `enforceCommandOptimisticLockWithGuards`, `runRouteMutationGuards`, `isUniqueViolation`). Events, ACL features and entity columns already exist.

## Implementation Plan

### Phase 1 — Docs

#### Step 1.1 — Spec rev 6.8: labels, opener assignment, join and erase rules, assign errors, AS2b proofs, changelog
Apply the "Docs prerequisites" of the part file verbatim: header status, §5.1 `assigned_actor_id` (RL-67), §5.2 `display_name` (D-AS2b-1), §6.1 detail row, §6.1 "Messages and participants" paragraph, §6.10 rows `version_required` and `invalid_assignee`, §11 AS2b row, §13 rev 6.8 entry. Update the §5.1 row's "AS2a leaves it NULL" wording only through the appended sentence.

### Phase 2 — Server

#### Step 2.1 — Staff open assigns the opener (RL-67) with the TC-ASSIST-002 fixture update
`openThreadCommand` sets `assignedActorId = actorId` on the created thread. Unit case in `commands/__tests__/threads.test.ts`. TC-ASSIST-002: `assignedActorId=me` now matches the threads the caller opened; the `unassigned` case uses DB fixtures without an assignee.

#### Step 2.2 — Request schemas, staff assignee check, role labels, staff names, shared route helpers and locale keys
- `data/validators.ts`: `assistedSellingThreadJoinRequestSchema`, `assistedSellingThreadLeaveRequestSchema` (strict empty), `assistedSellingThreadAssignRequestSchema` (`actorId?`, `updatedAt?`), `assistedSellingMessagePostRequestSchema` (`body` trimmed 1…2000, `bodyFormat: 'text'` optional, strict).
- `commands/shared.ts`: `requireAssistedSellingStaffAssignee`.
- `lib/participants.ts`: `resolveParticipantDisplayLabel`, `loadActiveStaffUserIds`, `resolveStaffNames`.
- `lib/staffRoute.ts`: `resolveStaffCaller`, `parseThreadId`, `respondWithError`; `api/threads/route.ts` reuses them and `resolveStaffNames`.
- Locale keys (five locales + compat copies).
- Tests: validators, participants, shared, list route (departed assignee name hidden).

#### Step 2.3 — Join, leave and assign commands with the thread lookup, row lock and join path
`resolveThreadForCaller`, `lockThreadForWrite`, `joinThreadAsRep`, `joinThreadCommand`, `leaveThreadCommand`, `assignThreadCommand` (+`buildLog`). `commands/__tests__/threadActions.test.ts`.

#### Step 2.4 — Staff message post command with the implicit join and race retry
`commands/messages.ts`, `commands/__tests__/messages.test.ts`.

#### Step 2.5 — Join, leave, assign and messages routes with guards in the thread organization
Four route files + four route test suites.

#### Step 2.6 — Thread detail route with labels, assignee name and priced proposals
`api/threads/[id]/route.ts` + `api/threads/[id]/__tests__/route.test.ts`.

### Phase 3 — Proofs and notes

#### Step 3.1 — Playwright TC-ASSIST-006 staff thread actions
§10.1 rows for the five routes (prompt list).

#### Step 3.2 — Playwright TC-ASSIST-007 thread action races
Five concurrent joins; two concurrent first posts; two concurrent assigns; two reps joining an unassigned thread.

#### Step 3.3 — Upgrade note fragment assisted-selling-thread-actions
`upgrade-notes/unreleased/2026-12-22-assisted-selling-thread-actions.md`.

## Risks

- Review finding (accepted gap): TC-ASSIST-006's detail 403 is answered by the route-metadata guard, because a role ACL grants features tenant-wide, so a fixture holding `cart.proposals.view` in one organization and not in another is not practical. The per-record check in the thread's organization is proven by the unit suite `api/threads/[id]/__tests__/route.test.ts`.

- Row lock + flush-per-phase: all reads in a phase happen before its mutations (SPEC-018 #2453 family).
- Playwright specs cannot run without a local ephemeral stack under parallel wave load; if not run, CI is their first run (stated in the PR body).
- `module-facts.bc-guard` CPU cap is a known pre-existing failure under load.

## External References

- None (`--skill-url` not passed).
