# Execution plan — r5-as2a-conversation-model

- **Date:** 2026-12-18
- **Branch:** `feat/r5-as2a-conversation-model`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-09-22-assisted-selling.md` (rev 6.5 → 6.6): §5 intro, §5.1–§5.4, §5.7, §5.10 (classification), §6.0, §6.1, §6.8, §6.10, §10.1, §10.4 "Encryption on upgrade", §11, §11b
- **Plan step:** AS2a of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-6 prompt pack, card AS2a. Tracking issue #13099.
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Step 4.4 `008238bd42`; fixes `7c4bd49a7b`, `4e140a3e52`, `d47ba59673`, `21c3a198f7`)
- **Prerequisites on `main`:** AS1 #10446 and CA10a #13017, checked on `9dfad48fdc` (acl `threads.participate`, `AssistedSellingStoreSettings`, `resolveEffectiveAssistedSellingSettings`, `enforceAssistedSellingOptimisticLock`, `thread.opened` in events.ts, `requires: ['cart']`; optional `CartService.getForOrganizations?` and `CartServiceGetForOrganizationsInput`; `buildEncryptionMapBackfillSql`, `tryResolve`, `isUniqueViolation(err, constraintName?)`).
- **Owner decisions (2026-12-18, plan §7.3 RL-45):** D1 privacy class ships export only, erasure in AS6; D2 `GET /threads/:id` stays in AS2b; D3 real-database proofs as Playwright specs, no CI change (RL-2).

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 6.6: re-land table, privacy paragraph, error codes and changelog | inline | done | 0ae727ff04 |
| 2 | 2.1 | Conversation entities, schema migration, snapshot and data-exit allowlists | inline | done | 47db6d36ed |
| 2 | 2.2 | Privacy class assisted_selling.conversations with export handler and DI key | inline | done | 1962b52019 |
| 2 | 2.3 | Encryption maps and the encryption-map backfill migration | inline | done | 77fe077893 |
| 3 | 3.1 | Organization scope, cart access, rep participant and feature-check helpers | inline | done | e4f9a33ab5 |
| 3 | 3.2 | Open-thread command and request validators | inline | done | a359712278 |
| 3 | 3.3 | GET and POST /api/assisted_selling/threads with i18n | inline | done | 6eef302bed |
| 4 | 4.1 | Playwright TC-ASSIST-002 staff threads API | inline | done | 880467b858 |
| 4 | 4.2 | Playwright TC-ASSIST-003 encryption-map backfill | inline | done | 66e8faa3b8 |
| 4 | 4.3 | Upgrade note fragment assisted-selling-conversations | inline | done | bacf6ae650 |
| 5 | 5.1-review-fix | Review fixes: translated error keys, command reads org scope from ctx, org filter on the open-thread lookup, TC-ASSIST-002 cart cleanup order | inline | done | d4da76083c |

## Goal

Add the four conversation tables of assisted selling (threads, participants, messages, proposals) with encryption maps, their backfill and a privacy declaration, and let staff open a conversation about a basket (`POST /api/assisted_selling/threads`) and list conversations (`GET /api/assisted_selling/threads`). Every store's mode defaults to `off`, so nothing opens until an admin sets a store to `rep`.

## Scope (paths under `packages/assisted-selling/src/modules/assisted_selling` unless stated)

- `data/entities.ts`: four entities and their type aliases (§5.1–§5.4), `updated_at` on each.
- `migrations/`: migration A from `yarn db:generate` (four tables, `down()` drops them); migration B by hand (three `buildEncryptionMapBackfillSql` calls, empty `down()`); snapshot with five tables plus its compat copy.
- `encryption.ts`; `lib/organizationScope.ts`; `lib/cartAccess.ts` (five optional reads); `lib/participants.ts` (rep helpers); `lib/privacy.ts`; `di.ts`.
- `commands/shared.ts`: `requireAssistedSellingFeatures(ctx, features, organizationId)`, `ASSISTED_SELLING_THREAD_RESOURCE_KIND`.
- `commands/threads.ts`: `openThreadCommand`, `findOpenThreadByBuyerCart`, `toResult`.
- `data/validators.ts`: open request and list query schemas.
- `api/threads/route.ts`: `GET` and `POST`, `openApi`.
- `privacy.ts` (one class), `data-exit.ts` (four entities).
- i18n in five locales (`errors.list_failed`, `errors.unexpected`) plus compat locale copies.
- Tests: unit suites listed in the card; Playwright TC-ASSIST-002 and TC-ASSIST-003.
- `upgrade-notes/unreleased/2026-12-18-assisted-selling-conversations.md`; spec rev 6.6.

## Non-goals

- `GET /threads/:id`, join/leave/assign, `commands/messages.ts`, `api/threads/[id]/**`, `requireAssistedSellingStaffAssignee`, `resolveThreadForCaller` → AS2b.
- Proposal commands, `lib/liveProposalCount.ts`, `lib/requestDigest.ts`, `lib/cartProposalCommands.ts`, `ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND` → AS3.
- Buyer participant helpers, buyer routes, role-label i18n keys → AS5 / first reader.
- `eraseSubject`, retention, sweepers, scheduling, erasure subscribers, upgrade action → AS6.
- `AssistedSellingAttribution` → AS8. Console and settings pages → AS7.
- Anything under `packages/cart`, `packages/ecommerce`, `packages/core/src/modules/**`, `apps/**`, `ci.yml`; no package `test:pg-integration` script; no `events.ts` change.

## Decisions and card/spec differences (rule R4: the spec wins)

1. **Paths and gate.** The module lives in `packages/assisted-selling`; the gate is `yarn workspace @open-mercato/assisted-selling test` / `typecheck`.
2. **`events.ts` unchanged.** All twelve §6.8 ids are on `main` (AS1 Decision 1); this step adds the emits only.
3. **`GET /threads/:id` stays in AS2b** (D2). Spec §11 re-land table amended in Step 1.1.
4. **Optional cart reads (RL-35, §6.0).** `lib/cartAccess.ts` duck-types the five reads as optional members, with field names copied from main's `CartService` types and `string` status/kind fields; no type or value import from `cart`. A missing `getForOrganizations` → `503 cart_read_unavailable`. `getAttributionLines` is declared only.
5. **Auth source.** `routeCtx.auth` (dispatcher, AS1 review fix), not `getAuthFromRequest`; no principal → `401`.
6. **Feature checks in the record's organization (S21, audit #31).** `requireAssistedSellingFeatures(ctx, features, organizationId)`; the open command checks `assisted_selling.threads.participate` + `cart.carts.view` in `cart.organizationId`.
7. **Mutation guards in the cart's organization.** The route reads the basket once (`getForOrganizations`, caller's organization list), 404s before any guard, runs `runRouteMutationGuards` with `organizationId = cart.organizationId` and no `userFeatures`, applies `modifiedPayload`, then executes the command (which re-reads and is the authority) and `runAfterSuccess`.
8. **No empty opening message (I16, audit #30).** Without a non-blank `message` no row, no `message.posted`, `messageId: null`.
9. **Participant display name (§5.2, §11b).** `display_name` nullable; decrypted `User.name` or NULL; never a label, never the e-mail.
10. **NULLS NOT DISTINCT participants (D-R5-AS6)** in the partial unique index, expression style of `cart_lines_unique_line_key`.
11. **Nullable message author (§5.3, I9).** `participant_id` nullable.
12. **Decryption helpers (R10).** `resolveOrBuildRepParticipant` uses `findOneWithDecryption`.
13. **Unique-violation mapping by constraint.** Only `assisted_selling_threads_open_buyer_cart_unique_idx` maps to `409 thread_already_open` (winner re-read on a fresh fork); other violations rethrow.
14. **Trusted event scope (C3).** Emits pass `{ tenantId, organizationId }` as options, after commit; payloads carry ids and scope only.
15. **Customer names via `tryResolve(container, 'CustomerEntity')`** (no customers import, no new coupling pair).
16. **Two migrations (R5, R14, RL-1).** A from `db:generate` with `down()`; B by hand, literal ids/fields, empty `down()`. Field spellings `body`, `displayName`, `rejectionReason` identical in `encryption.ts` and B.
17. **Privacy (D1).** Class `assisted_selling.conversations`, `capabilities: ['export']`, `eraseMode: 'delete'`, `erasePhase: 'dependant'`; no `eraseSubject` (AS6).
18. **Real-Postgres proofs in Playwright (D3).** No `*.integration.test.ts`, no package script, no CI edit.
19. **Settings.** AS1 `resolveEffectiveAssistedSellingSettings`; no row → `off` → `409 assisted_selling_unavailable`.
20. **Upgrade note fragment**, never `UPGRADE_NOTES.md` (R9). **Refs #8893**, not "Fixes" (closed by #9064).
21. **Optimistic locking.** All four tables carry `updated_at`; the list returns `updatedAt`. Threads become editable in AS2b (assign, locked, D-R5-AS10); messages and participants are append-only and proposals change through status-guarded transitions, so AS2a adds no lock.

22. **Tenant return omissions.** `data-exit.ts` omits `tenant_id`, `request_digest`, `response_snapshot` and the two Phase 3 message columns `ai_input_flagged_at` / `ai_read_by_turn_id`. `assisted_selling_proposals.ai_pending_action_id` stays in the return: the omission list names the `ai_*` message columns only (spec §5.10 paragraph of Step 1.1).
23. **Migration A order.** `db:generate` emits the tables alphabetically, so it differs in order only from the reference `Migration20261027150000`; the SQL differs exactly in `participant_id null`, `display_name null` and `nulls not distinct`, plus the hand-added `down()`.

## Audit findings that concern AS2a (`.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md`)

- **C1** — generated encryption entity ids (`assisted_selling:assisted_selling_message`, `…_participant`, `…_proposal`); unit test against the generated registry (Step 2.3).
- **C2** — `buildEncryptionMapBackfillSql` migration with an empty `down()` (Step 2.3, TC-ASSIST-003).
- **D6 / D-R5-AS6** — `NULLS NOT DISTINCT` participant uniqueness (Step 2.1, Decision 10).
- **I10** — staff open reads through `cartService.getForOrganizations`; a proposal-kind id → `404` (Steps 3.2–3.3).
- **I12** — only as far as `POST /threads` goes: the opening participant is built once per new thread; the participant race is AS2b's.
- **I16 / #30** — optional opening message, no empty row; local `cart_not_active`, `store_required` (Decision 8).
- **#31** — feature checks with the record's organization, never `null` (Decision 6).
- No step audit `.ai/analysis/pre-implement-r5-as2a.md` exists in the primary checkout.

## Implementation Plan

### Phase 1 — Docs

**1.1 Spec rev 6.6: re-land table, privacy paragraph, error codes and changelog.** The "Docs prerequisites" wording of the wave-6 pack: header status, §5.7 sentence, §5.10 privacy paragraph, §6.1 open response, §6.10 rows, §11 AS2a/AS2b/AS6 rows, §13 entry.

### Phase 2 — Schema, privacy, encryption

**2.1 Conversation entities, schema migration, snapshot and data-exit allowlists.** Entities per §5.1–§5.4; `yarn db:generate` → migration A (unrelated output deleted), compared with reference `Migration20261027150000`; snapshot + compat copy; `data-exit.ts` four entities with `allowFields`; `privacy.ts` class declaration; data-exit test rewrite; migration A assertions.

**2.2 Privacy class assisted_selling.conversations with export handler and DI key.** `lib/privacy.ts` (`findSubjects`, `countSubject`, `exportSubject`), `di.ts`, `__tests__/privacy.test.ts`.

**2.3 Encryption maps and the encryption-map backfill migration.** `encryption.ts`, migration B, `__tests__/encryption.test.ts`, `migrations/__tests__/conversationEncryptionMapBackfill.test.ts`.

### Phase 3 — Staff open and list

**3.1 Organization scope, cart access, rep participant and feature-check helpers.** `lib/organizationScope.ts`, `lib/cartAccess.ts`, `lib/participants.ts`, `commands/shared.ts` additions; `lib/__tests__/participants.test.ts`.

**3.2 Open-thread command and request validators.** `commands/threads.ts`, `data/validators.ts`; `commands/__tests__/threads.test.ts`, `__tests__/validators.test.ts`.

**3.3 GET and POST /api/assisted_selling/threads with i18n.** `api/threads/route.ts`, five locales + compat copies, `api/threads/__tests__/route.test.ts`.

### Phase 4 — Integration proofs and notes

**4.1 Playwright TC-ASSIST-002 staff threads API.** §10.1 GET/POST /threads rows, five parallel opens.

**4.2 Playwright TC-ASSIST-003 encryption-map backfill.** Modelled on TC-CHKT-044, temporary copy of `encryption_maps`.

**4.3 Upgrade note fragment assisted-selling-conversations.**

## Risks

- `risk-high`: new tables with personal data; a new public route reachable once a store is set to `rep`. No release between this PR and AS6 + AS5 (§11 "Inertness between steps", S6, S7).
- Real-Postgres behaviour (partial unique index race, backfill SQL) is proven only by Playwright; if no local stack runs, CI is the first run.
- Parallel wave-6 runs on the machine: gates run sequentially, turbo tasks with `--force`.

## External skill URLs

None.
