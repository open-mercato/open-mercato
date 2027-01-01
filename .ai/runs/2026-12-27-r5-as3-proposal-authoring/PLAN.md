# Execution plan — r5-as3-proposal-authoring

**Date:** 2026-12-27
**Branch:** `feat/r5-as3-proposal-authoring`
**Base:** `main` (`9d74be3db1`)
**Source spec:** `.ai/specs/2026-09-22-assisted-selling.md` (rev 6.9 → 6.10)
**Plan step:** AS3 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (wave 9, tracker #14189); part file `.ai/plans/wave9-parts/AS3.md`
**Claim run id:** afe953f8-b30b-4398-a3e7-33c83f2dc69b

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

> Commit column: a Step's own commit flips its row to `done` with `pending`; the next Step's commit fills in the short SHA (a commit cannot contain its own hash).

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 6.10: organization, locking, compensation, withdraw on closed threads, re-author pre-checks, error rows, AS3 gate, changelog | inline | done | 6f84f4c161 |
| 2 | 2.1 | API-key actor in requireActorId (D-AS3-2) for open, join, leave, assign and post | inline | done | def12d2172 |
| 2 | 2.2 | Proposal validators, digest, counter SQL, cart command duck types and error mapping, buyer resolution, route helpers and locale keys | inline | done | 6213fc028f |
| 2 | 2.3 | Author command with performAuthorProposal, scoped proposal lookup and compensation | inline | done | 857bfba4d3 |
| 2 | 2.4 | Withdraw command: reject first, abandoned resume, conditional claim | inline | done | fae320dbfe |
| 2 | 2.5 | Re-author saga and reauthorProposalForMergeRetarget | inline | done | 37b8d2cfb6 |
| 2 | 2.6 | Author, withdraw and re-author routes with guards in the record organization, route enumeration test | inline | done | 2b6527428f |
| 3 | 3.1 | Playwright TC-ASSIST-010 proposal authoring, withdraw and re-author | dispatch | done | 38666c8f93 |
| 3 | 3.2 | Playwright TC-ASSIST-011 proposal races | dispatch | done | bf3c6f8a50 |
| 3 | 3.3 | Upgrade note fragment assisted-selling-proposal-authoring | inline | done | dbe34510f4 |
| 4 | 4.1-review-fix | Re-author: keep a successor a same-key request linked, refuse a replay of a discarded successor, withdraw the old row when the link fails, emit withdrawn on compensation, refuse accepted in the merge helper | inline | done | c8455c88a5 |

## Goal

A rep authors a priced proposal on the buyer's basket (`POST /api/assisted_selling/threads/:id/proposals`), withdraws it (`POST /proposals/:id/withdraw`) and re-authors it (`POST /proposals/:id/reauthor`), wrapping `cart.proposal.create` and `cart.proposal.reject` by command id.

## Scope

Paths under `packages/assisted-selling/src/modules/assisted_selling/` unless stated:
- New: `commands/proposals.ts`, `api/threads/[id]/proposals/route.ts`, `api/proposals/[id]/withdraw/route.ts`, `api/proposals/[id]/reauthor/route.ts`, `lib/cartProposalCommands.ts`, `lib/buyerResolution.ts`, `lib/requestDigest.ts`, `lib/liveProposalCount.ts`, and their tests.
- Edited: `commands/shared.ts` (resource kind, counter re-export), `commands/threads.ts` (`requireActorId` only, plus the open command using it), `lib/staffRoute.ts` (`parseProposalIdParam`, `note` length field), `lib/cartAccess.ts` (`channel?`), `data/validators.ts` (appended schemas), i18n ×5 + `packages/core/src/compat/locales/assisted_selling/*.json`, `commands/__tests__/actionStore.ts` (nativeUpdate/execute/proposal seed).
- Spec rev 6.10; upgrade-note fragment; two Playwright specs.

## Non-goals

- `lib/reauthorOnMerge.ts`, terminal-state subscribers, merge/adopt subscribers, system messages, the merge-retarget race proof → AS4.
- The withdraw-vs-buyer-accept race and "acceptanceToken refused after withdraw" → CA9b.
- Proposal builder dialog, the #8418 UI half, console buttons → AS7.
- `warnings` (`quantity_capped`) in the 201 body (spec shape has none; follow-up for AS7).
- Anything under `packages/cart`, `packages/ecommerce`, `packages/core/src/modules/**`, `apps/**`, ci.yml, events.ts, acl.ts, setup.ts, data/entities.ts, migrations, lib/participants.ts.

## Owner decisions applied

- **RL-84 = D-AS3-1 = B.** Withdraw follows the proposal: it does not load the thread, so it works on closed and erased threads. Re-author stays `409 thread_closed` / `404`.
- **RL-85 = D-AS3-2 = A.** An API key acts as `auth.userId`; a key without a user answers `403 forbidden`. Fixed once in `requireActorId`.
- **RL-74 = B.** `/thread/events` lists proposals updated after `since − 120 s`; AS3 writes thread and proposal `updated_at` with the application clock.

## Prerequisites verified on `origin/main` (9d74be3db1)

AS5 #14190 (`'assisted_selling.thread.openAsBuyer'` in commands/buyerThread.ts; api/storefront/thread/events/route.ts); AS2a (`AssistedSellingProposal`, both proposal unique indexes, `ASSISTED_SELLING_MESSAGE_MAX_LENGTH = 2000`); AS2b (`assignThreadCommand`, `joinThreadAsRep`, `lockThreadForWrite`, `resolveThreadForCaller`, `PARTICIPANT_UNIQUE_INDEX`, `resolveStaffCaller`); AS6 (`eraseAssistedSellingThread`); CA8 (`cart.proposal.create`, `cart.proposal.reject`, `buyerContext: CartProposalBuyerContext`, `alreadyResolved: boolean`); CA10a (`getProposalCartLines?(`, `getForOrganizations?(` in cartService and cartAccess); F3 (`resolveForBuyer?(input: ResolveForBuyerInput)`); platform (`runRouteMutationGuards`, `enforceCommandOptimisticLockWithGuards`, `isUniqueViolation`, `isCrudHttpError`, `withAtomicFlush`). #14180 merged (`MESSAGE_LENGTH_FIELDS`, `message_too_long`).

## AS5 assumptions re-checked (A1–A8)

- A1: `assistedSellingBuyerThreadOpenRequestSchema` / `assistedSellingBuyerMessagePostRequestSchema` present; proposal schemas appended after them, nothing renamed.
- A2: `lib/participants.ts` holds the buyer helpers; not edited.
- A3: no staff module-level mapper; the three routes call `getCommandInterceptorHttpRejection` in their own catch; no coverage row.
- A4: cursor = `base64url('v1:' + thread.updatedAt)`; `proposalIds` = proposals with `updated_at > since − 120 s`. AS3: the author write bumps the thread through the counter SQL; every proposal transition sets `updated_at`. Thread `updated_at` is advanced monotonically with the app clock (`GREATEST(now, updated_at + 1 ms)`, as AS5's review fix). TC case added.
- A5: buyer `GET /thread` maps `body: z.string()`, so an empty proposal message renders.
- A6: AS5 took rev 6.9; AS3 takes 6.10.
- A7: TC-ASSIST-008 and 009 taken by AS5 → AS3 uses 010 and 011.
- A8: AS5 keys exist in five locales and the compat copies (byte-identical); new keys appended in sorted order.

## Differences from the card / reference (R4 log)

1. Paths and gate: `packages/assisted-selling`; gate `yarn workspace @open-mercato/assisted-selling test`/`typecheck`; the card's three Postgres describes become TC-ASSIST-011 (RL-2, RL-45); the merge-retarget race moves to AS4 (unit test of the loser branch here).
2. Auth and scope as AS2b: `resolveStaffCaller` (401 / 503 / empty org list = miss); non-uuid `:id` → `400 invalid_thread_id` / `400 invalid_proposal_id` (`parseProposalIdParam`).
3. Lookup: author → `resolveThreadForCaller`; withdraw/re-author → exported `resolveProposalForCaller` (`findOneWithDecryption`, tenant + `organizationId $in` + `deletedAt: null`, `404 proposal_not_found`). Re-author also loads the thread (`deletedAt: null`, miss → `404 proposal_not_found`); withdraw does not (RL-84 B).
4. Features per record (S21): `requireAssistedSellingFeatures(ctx, both, record.organizationId)` after the lookup (404 before 403); the reference passed no organization.
5. Nested cart commands get `{ ...ctx, selectedOrganizationId: record.organizationId, organizationScope: null }`, built in the command.
6. Route guards: resolve record → `runRouteMutationGuards` in the record's organization, no `userFeatures` → re-parse `modifiedPayload` → execute → `runAfterSuccess`. Re-author guards the old proposal (`update`).
7. No import from cart or ecommerce: `lib/cartProposalCommands.ts` (ids, duck types without `routeContext`, `mapCartProposalError`), `lib/buyerResolution.ts` (`resolveForBuyer` duck type, `tryResolve` reader, `resolveTargetBuyerContext`), `channel?` on the cart summary duck type.
8. §6.3 order: thread (404) → features (403) → replay lookup (same digest → stored snapshot, 200; else 409 `idempotency_key_mismatch`) → closed (409, merge helper excepted) → mode (409) → max lines (400 zod-shaped `too_big` on `lines`) → basket read through `getForOrganizations` (503 / 404 / store mismatch 503) → `resolveForBuyer` with `customerUserId` alone when present (fail closed 503) → `cart.proposal.create` with the server-owned `buyerContext` and `ttlSeconds` → one locked transaction (lock, open re-check, key re-check, join path, proposal with `expires_at` from the cart, message, `lastActivityAt`, counter +1) → compensation on any later failure (`rejectProposalCartBestEffort`), idempotency race → winner replay, participant race → one retry without compensation → emits after commit with scope options. The reference: no buyerContext, `expires_at` recomputed, no lock/join path, any unique violation treated as idempotency.
9. Withdraw: version from body else header (optional), `proposal_not_live` before the cart call, reject first, `alreadyResolved` non-`abandoned` → 409 `proposal_already_resolved`; conditional claim; a lost claim answers **409 `proposal_not_live`** with the current status (spec §6.4 step 2; the reference answered an idempotent 200).
10. Error mapping by shape (`isCrudHttpError`): `proposal_empty` (keeps `rejectedLines`), `cart_locked` 423 (keeps `checkoutSessionId`), `cart_not_active` (keeps `status`), 404 → `cart_not_found`, 403 → `forbidden`, 400 → `invalidInput`; anything else → 500. `note` added to `MESSAGE_LENGTH_FIELDS`.
11. Re-author: replay first (`completeReplayedSupersede`, never links `accepted`); guards accepted / superseded / closed thread (the reference accepted a closed thread); pre-checks without writes (mode, `getProposalCartLines`, `[]` → 422 `proposal_empty` with no rejected lines, max lines); reject first with the `abandoned` resume (the reference answered 409); author for the caller; failure → `withdrawRejectedOldProposal` once; CAS link; lost CAS / link error → `discardUnlinkedSuccessor`.
12. `reauthorProposalForMergeRetarget` rejects the old cart first (audit #7; the reference linked first), discards only its own successor on a lost CAS without throwing, and takes the caller's ctx.
13. Counter SQL scoped by tenant and organization, run through `em.execute` inside the caller's transaction, with `updated_at` set from the application clock monotonically (card text said `now()`; RL-74 B and AS5's monotonic-cursor review fix take precedence). Never assigns `liveProposalCount`.
14. `requireActorId`: `auth.sub` for a session, `auth.userId` for a key acting for a user, `403` for a key without one. The open command (AS2a) also reads its actor through it, so all five thread writes and authoring agree (RL-85 "join, leave, assign, post and authoring" — open had the same `api_key:<id>` defect).
15. Validators `.strict()`: line (`productId` uuid, clearable `variantId`, positive decimal `quantity`, nullable JSON `configuration`), request (`lines` 1…100, `note` trimmed ≤ 2000, `idempotencyKey` 8…128), withdraw (`updatedAt?`), re-author (`idempotencyKey`, `note?`), key length constants.
16. Response: `{ ok: true, result: { proposalId, proposalCartId, messageId, expiresAt, rejectedLines } }`, `201` new / `200` replay; the reference's `replayed` field is not in the body. `response_snapshot` stores the `result` object.
17. Request-path `em.fork()` calls carry a one-line isolation rationale and swallowed failures report through `reportError` with stable codes (AS5 review gates).

## Audit findings carried (spec-level audit `.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md`)

- **#5** counter decremented by the commands for author-initiated endings → spec §5.4 D-R5-AS2 already says so; implemented (differences 9, 11, 13).
- **#6** compensation instead of a shared transaction (I3) → implemented (difference 8).
- **#7** supersede committed locally before rejecting the cart → reject first everywhere, including the merge helper (differences 11, 12).
- **#8** re-author accepted a closed thread → 409 `thread_closed` (difference 11).
- **#10** `proposal_has_no_lines` vs `proposal_empty` → cart's `proposal_empty` passed through (difference 10).
- **#11** extra `response_snapshot` → already in §5.4 and on the entity; used as the replay body.
- **#34** proposals carry `updatedAt` → landed in AS2b; withdraw uses it.
- "AS3: supersede ordering and repair (#7); `isCrudHttpError`" → differences 10–12.
- No step audit `.ai/analysis/pre-implement-r5-as3.md` exists in the primary checkout.

## Implementation Plan

### Phase 1 — Docs

#### Step 1.1 — Spec rev 6.10: organization, locking, compensation, withdraw on closed threads, re-author pre-checks, error rows, AS3 gate, changelog
The "Docs prerequisites" of the wave-9 part AS3.md, verbatim in substance.

### Phase 2 — Server

#### Step 2.1 — API-key actor in requireActorId (D-AS3-2) for open, join, leave, assign and post
`requireActorId` per difference 14; unit cases per command (threadActions, messages, threads tests).

#### Step 2.2 — Proposal validators, digest, counter SQL, cart command duck types and error mapping, buyer resolution, route helpers and locale keys
Differences 7, 10, 13, 15; `parseProposalIdParam`; `ASSISTED_SELLING_PROPOSAL_RESOURCE_KIND`; 12 locale keys ×5 + compat copies. Unit tests for each lib and the validators.

#### Step 2.3 — Author command with performAuthorProposal, scoped proposal lookup and compensation
Difference 8; `resolveProposalForCaller`; helpers shared with 2.4/2.5. Unit suite `commands/__tests__/proposals.test.ts` (author part).

#### Step 2.4 — Withdraw command: reject first, abandoned resume, conditional claim
Difference 9; `buildLog` `assisted_selling.audit.proposal.withdraw`.

#### Step 2.5 — Re-author saga and reauthorProposalForMergeRetarget
Differences 11, 12; `buildLog` `assisted_selling.audit.proposal.reauthor`.

#### Step 2.6 — Author, withdraw and re-author routes with guards in the record organization, route enumeration test
Differences 2, 6, 16; `openApi` with error lists; three route suites + `api/__tests__/routeEnumeration.test.ts`.

### Phase 3 — Proofs and notes

#### Step 3.1 — Playwright TC-ASSIST-010 proposal authoring, withdraw and re-author
The part's "TC-ASSIST-<n>-proposal-authoring" list.

#### Step 3.2 — Playwright TC-ASSIST-011 proposal races
The part's "TC-ASSIST-<n+1>-proposal-races" list.

#### Step 3.3 — Upgrade note fragment assisted-selling-proposal-authoring
`upgrade-notes/unreleased/2026-12-27-assisted-selling-proposal-authoring.md`.

## Risks

- Real-database proofs run only as Playwright specs; if no local ephemeral stack can run them under the parallel wave load, CI is their first run (PR body says so).
- The identified-basket / CRM-relink pricing cases need a CustomerUser linked to a person; if core's integration helpers cannot create one, D-R5-SF2 is proven in the unit suite only (PR body says so).
- Size: ~1,500 code; split contingency at ~1,700 (AS3a/AS3b) per the part.
- `module-facts.bc-guard` CPU cap and `packages/ui` `format.test.ts` (Polish locale) are known pre-existing failures.

## External References

- None (`--skill-url` not passed).
