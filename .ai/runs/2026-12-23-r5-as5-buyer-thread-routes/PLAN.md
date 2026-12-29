# Execution plan — r5-as5-buyer-thread-routes

**Date:** 2026-12-23
**Branch:** `feat/r5-as5-buyer-thread-routes`
**Base:** `main` (`5dd0b41a9d`)
**Source spec:** `.ai/specs/2026-09-22-assisted-selling.md` (rev 6.8 → 6.9)
**Plan step:** AS5 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (wave 9, tracker #14189)
**Claim run id:** 8d5d4f6d-83e2-48c7-b16a-0c195ced5d03

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

> Commit column: a Step's own commit flips its row to `done` with `pending`; the next Step's commit fills in the short SHA (a commit cannot contain its own hash).

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec rev 6.9: buyer route rules, message cap, clock skew, changelog | inline | done | 1609d02d01 |
| 2 | 2.1 | Buyer schemas, message limit, buyer participant, customer_accounts optional dependency | inline | done | 8024feff9f |
| 2 | 2.2 | Buyer rate limits: two buckets, fail closed, unknown client IP flagged once | inline | done | c0efc0d494 |
| 2 | 2.3 | Buyer identity: token header, host scope, identified binding, error mapper | inline | done | bc522266e9 |
| 2 | 2.4 | Buyer open and post commands with row lock and race handling | inline | done | 050053c001 |
| 2 | 2.5 | GET and POST /storefront/thread | inline | done | 6f61a95732 |
| 2 | 2.6 | POST /storefront/thread/messages | inline | done | 5b53579cd3 |
| 2 | 2.7 | GET /storefront/thread/events with opaque cursor, weak ETag and skew window | inline | done | 47d861bbc5 |
| 2 | 2.8 | Cross-tenant token suite across the four routes | inline | done | 5c997c0566 |
| 3 | 3.1 | Playwright TC-ASSIST-008 buyer thread routes | inline | done | feba88dc64 |
| 3 | 3.2 | Playwright TC-ASSIST-009 buyer thread races | inline | done | d6486bd47e |
| 3 | 3.3 | Upgrade note fragment assisted-selling-buyer-thread-routes | inline | done | 5621ef717e |
| 3 | 3.4-gate-fix | Name the tenant in the buyer command contexts (auth-null-command-context guard) | inline | done | 51fbce5946 |
| 3 | 3.5-review-fix | Buyer post: 404 when the thread was re-pointed before the lock; monotonic updatedAt for the events cursor | inline | done | eb0d4140aa |
| 3 | 3.6-review-fix | Buyer write routes: drop the duplicate interceptor-rejection branch (the shared mapper handles it) | inline | done | f3111f312e |

## Goal

Give the buyer the four public thread routes bound to the cart token: `GET` and `POST /api/assisted_selling/storefront/thread`, `POST /thread/messages`, and the signal-only `GET /thread/events` (opaque cursor, ETag, 304). Ported from the reference (closed PR #8268 at `bdb747c36a`: Step 4.5 `33aa208ad5`, fixes `ef39826934`, `f4a79b727a`, `21c3a198f7`, `32291eb8d7`) and corrected to spec rev 6.3–6.8 plus the wave-9 owner answers.

The binding task text is the implementation prompt in `.ai/plans/wave9-parts/AS5.md` (section `## 1.`, primary checkout).

## Scope

Paths under `packages/assisted-selling/src/modules/assisted_selling/` unless stated:

- Whole files: `commands/buyerThread.ts`, `lib/buyerIdentity.ts`, `lib/rateLimit.ts`, `api/storefront/thread/route.ts`, `api/storefront/thread/messages/route.ts`, `api/storefront/thread/events/route.ts`.
- `lib/participants.ts`: `resolveOrBuildBuyerParticipant` (`displayName: null`).
- `data/validators.ts`: `assistedSellingBuyerThreadOpenRequestSchema`, `assistedSellingBuyerMessagePostRequestSchema`, `ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT`.
- `index.ts`: `optionalRequires: ['scheduler', 'customer_accounts']`.
- i18n: `assisted_selling.optionalRequires.customer_accounts` in five locales + `packages/core/src/compat/locales/assisted_selling/*.json` byte-identical.
- Unit tests listed in the prompt; Playwright TC-ASSIST-008, TC-ASSIST-009.
- `upgrade-notes/unreleased/2026-12-23-assisted-selling-buyer-thread-routes.md`.
- `.ai/specs/2026-09-22-assisted-selling.md` rev 6.9 (first commit).

## Non-goals

- Buyer proposal read, preview, accept, reject (CA9b); proposal commands, `lib/liveProposalCount.ts`, DB-clock stamping (AS3); re-pointing on login, system messages (AS4); polling client or storefront UI (S25); staff-detail paging or a `before` cursor (AS7); a shared per-store fallback bucket for an unknown IP.
- Nothing under `packages/cart`, `packages/ecommerce`, `packages/core/src/modules/**`, `apps/**`, `ci.yml`, `events.ts`, `acl.ts`, `setup.ts`, `data/entities.ts`, migrations, `commands/threads.ts`, `commands/messages.ts`.
- No `test:pg-integration` script, no `*.integration.test.ts`, no edit to `command-interceptor-http-coverage.test.ts` (RL-2, RL-45).

## Owner decisions applied

- **D-AS5-1 = B (RL-73, 2026-12-23).** `GET /thread` returns the newest 100 messages, oldest first, plus `messagesTruncated: true` when older messages exist.
- **D-AS5-2 = B (RL-74, 2026-12-23).** `proposalIds` lists proposals updated after `since − 120 s`; writers stay on the application clock.
- **RL-10, AS5 part.** Closed by spec §6.2 rev 6.3 (I8): an unknown client IP skips the per-IP bucket, the per-token bucket applies, the misconfiguration is flagged once.
- **The `assign` bump of the cursor.** Accepted with a dated spec line; no AS2b code change.

## Differences from the card / reference (R4 log)

1. Paths, gate, test ids: `packages/assisted-selling`, gate `yarn workspace @open-mercato/assisted-selling test`/`typecheck`; real-database proofs as Playwright TC-ASSIST-008/009 (RL-2, RL-45).
2. Markers: `ASSISTED_SELLING_MESSAGE_MAX_LENGTH` (not `…_BODY_…`); CA2's `peekCartCustomerUserId` is module-private and is not imported.
3. Rate limits: four endpoints, two buckets each (`ip:<client ip>`, `token:<sha256 of a domain-separated token>`), the limit first in every handler; all four routes fail closed with `503 rate_limiter_unavailable` (D-R5-AS3, audit D3/#26) — the reference used one combined `ip:digest` key and fail-open reads.
4. Unknown client IP: per-IP bucket skipped, per-token bucket kept; flagged once per process (production: `logger.error` + `reportError` `assisted_selling.rate_limit_client_ip_unavailable`; otherwise `logger.warn`), with a message naming `RATE_LIMIT_TRUST_PROXY_DEPTH` (#9398 item 2).
5. Buyer identity: `X-Cart-Token` header only; host scope through a guarded `storeContextService` resolve; a `StorefrontResolutionError` (marker) or an incomplete context → 404; other throws → 500. The reference swallowed every error as 404 and imported `customerAuth` statically.
6. Customer session through a dynamic import behind `isModuleEnabled('customer_accounts')`; `customer_accounts` becomes `optionalRequires` with its locale label (`check:module-coupling` R1).
7. Uniform unknown-cart body `{ error: <translated cart_not_found>, code: 'cart_not_found' }` with `Cache-Control: no-store` for every credential failure; "no open thread" after a good binding is `404 thread_not_found`. The reference had one untranslated `[internal]` body for both.
8. A storeless basket answers the unknown-cart 404 (it never matches the host's store); no dead `409` branch (spec rev 6.9 line).
9. Buyer open: `alreadyOpen` read first without writes; a non-active basket → `409 cart_not_active`; mode `!== 'rep'` → `409 assisted_selling_unavailable`; only `assisted_selling_threads_open_buyer_cart_unique_idx` is caught (reference: any unique violation); emits carry `{ tenantId, organizationId }` options.
10. Buyer post: locks the thread with `lockThreadForWrite` before reading the participant; closed or erased after the lock → 404, nothing written; one retry on a lost `PARTICIPANT_UNIQUE_INDEX` race; `participant.joined` for a new participant; result adds `participantId`. The reference had no lock, no retry and no join event.
11. Mutation guards: post uses `resourceId thread.id` (reference: `null`).
12. GET /thread: participants gain `displayLabel` through `resolveParticipantDisplayLabel` (no stored label literal; the reference's `buildAssistedSellingBuyerDisplayName` is not ported); `displayName` nullable; messages capped at 100 with `messagesTruncated` (D-AS5-1); proposals read with `findWithDecryption` and `fields: ['id']`; `Cache-Control: private, no-store`.
13. `/thread/events`: versioned opaque cursor `base64url('v1:' + updatedAt ISO)`; a foreign `since` → `400`; weak `If-None-Match` comparison with lists and `*` (the reference matched only a strong exact value and treated an invalid `since` as "everything"); `proposalIds` with the 120 s skew window (D-AS5-2); no `as any` (audit #28).
14. `POST /thread` body is strict `{}`; an empty or missing body is `{}`.
15. The message body schema for the buyer is an export of the existing staff definition; no second limit constant.
16. #14180 (`message_too_long`) is still open: the buyer messages route returns zod issues with `invalidInput`, as AS2b does.

## Audit findings carried (spec-level audit `.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md`)

- **I8 / #26** — one combined key, fail-open reads, undocumented null-IP fallback. Fixed by differences 3–4.
- **D3** — buyer reads without a limiter. Fail closed on all four routes (difference 3).
- **I15 / #28** — `changed` always true (kept: every `200` is `changed: true`); `proposalIds` by `updatedAt`; unparseable `since` returned everything (now `400`); mixed clocks (D-AS5-2 skew window); `as any` removed.
- **I16 / #29** — `POST /thread` `201` vs `200` and the body shape (kept, spec §6.2); storeless basket → `409` (now 404, difference 8).
- No step audit `.ai/analysis/pre-implement-r5-as5.md` exists in the primary checkout.

## Prerequisites verified on `origin/main` (5dd0b41a9d)

AS2a (`findOpenThreadByBuyerCart`, both unique indexes, `ASSISTED_SELLING_THREAD_RESOURCE_KIND`, `resolveEffectiveAssistedSellingSettings`); AS2b (`lockThreadForWrite`, `PARTICIPANT_UNIQUE_INDEX`, `resolveParticipantDisplayLabel`, `loadActiveStaffUserIds`, `ASSISTED_SELLING_MESSAGE_MAX_LENGTH = 2000`, `assistedSellingMessagePostRequestSchema`); CA10a (`resolveBasketByToken?(` in `lib/cartAccess.ts`, `async resolveBasketByToken(` in cart's `cartService.ts`); CA2 (`async function peekCartCustomerUserId(` in cart's `currentCartRoute.ts`); ecommerce (`resolve(request: Request` in `storeContextService.ts`, the `StorefrontResolutionError` marker in `storeContext.ts`); platform (`checkRateLimit`, `getClientIp`, `RATE_LIMIT_UNAVAILABLE_KEY`, `readEndpointRateLimitConfig`, `rateLimiterService` registration, `getCustomerAuthFromRequest`, `runRouteMutationGuards` with `userFeatures?`).

## Implementation Plan

### Phase 1 — Docs

#### Step 1.1 — Spec rev 6.9: buyer route rules, message cap, clock skew, changelog
Apply the "Docs prerequisites" of the part file (D-AS5-1 = B, D-AS5-2 = B wording): header status, §6.2 storeless basket, rate-limit paragraph, `GET /thread` and `POST /thread` rows, cursor bullet, clock-skew bullet, 304 bullet; §6.10 rows; §10.1 `POST /thread` row; §11 order sentence and AS5 gate; §11b porting rule on the clock (consistency with the skew bullet); §13 rev 6.9 entry.

### Phase 2 — Server

#### Step 2.1 — Buyer schemas, message limit, buyer participant, customer_accounts optional dependency
`data/validators.ts` (two buyer schemas, `ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT = 100`), `lib/participants.ts` (`resolveOrBuildBuyerParticipant`), `index.ts` `optionalRequires`, the locale key in five locales + compat copies. Tests: validators, participants.

#### Step 2.2 — Buyer rate limits: two buckets, fail closed, unknown client IP flagged once
`lib/rateLimit.ts`, `lib/__tests__/rateLimit.test.ts`.

#### Step 2.3 — Buyer identity: token header, host scope, identified binding, error mapper
`lib/buyerIdentity.ts`, `lib/__tests__/buyerIdentity.test.ts`.

#### Step 2.4 — Buyer open and post commands with row lock and race handling
`commands/buyerThread.ts`, `commands/__tests__/buyerThread.test.ts`.

#### Step 2.5 — GET and POST /storefront/thread
`api/storefront/thread/route.ts` + `api/storefront/thread/__tests__/route.test.ts`.

#### Step 2.6 — POST /storefront/thread/messages
`api/storefront/thread/messages/route.ts` + its route test.

#### Step 2.7 — GET /storefront/thread/events with opaque cursor, weak ETag and skew window
`api/storefront/thread/events/route.ts` + its route test.

#### Step 2.8 — Cross-tenant token suite across the four routes
`api/storefront/__tests__/crossTenantToken.test.ts`.

### Phase 3 — Proofs and notes

#### Step 3.1 — Playwright TC-ASSIST-008 buyer thread routes
§10.1 buyer rows (prompt list), self-contained fixtures through cart's storefront fixture.

#### Step 3.2 — Playwright TC-ASSIST-009 buyer thread races
Two concurrent `POST /thread` by one guest; two concurrent first posts on a staff-opened thread.

#### Step 3.3 — Upgrade note fragment assisted-selling-buyer-thread-routes
`upgrade-notes/unreleased/2026-12-23-assisted-selling-buyer-thread-routes.md`.

## Risks

- Playwright specs need a local ephemeral stack; under parallel wave load they may not run locally, in which case CI is their first run (stated in the PR body).
- With the platform default `RATE_LIMIT_TRUST_PROXY_DEPTH=0` no per-IP bucket applies; documented in the upgrade note (follow-up candidate: a shared per-store fallback bucket, not in the spec).
- A reassignment advances the buyer cursor (one extra re-read per reassignment), accepted (spec rev 6.9).
- `module-facts.bc-guard` CPU cap is a known pre-existing failure under load.

## External References

None (`--skill-url` not passed).
