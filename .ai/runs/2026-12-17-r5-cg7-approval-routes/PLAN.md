# Execution plan — r5-cg7-approval-routes

- **Date:** 2026-12-17
- **Branch:** `feat/r5-cg7-approval-routes`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§14 Phase 4 row "CG7" is binding; §5.5, §5.6, §6.6, §8.4, §9, §9.1, §9.2, §10.1, §13 "Phase 4 — approvals", §17 US-F2)
- **Plan step:** CG7 of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-5 prompt pack, section 3 "CG7"; tracking issue #12949
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Step 2.6 `38149dcb0a`; fixes `c497a7497c`, `a248b48333`, `08814ea9a1`, `2efd2b45b8`, `23d12d339d`)
- **Prerequisites on `main`:** CG6 #12745, CG3a #12743 (verified at `50a0d1f9a1`)
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec first: §5.6, §8.4, §9 and §13 amendments for CG7 | inline | done | 99b4fe8790 |
| 1 | 1.2 | Approval ACL features, grants, customer_accounts optional dependency and request schemas | inline | done | d82476434e |
| 1 | 1.3 | Approval route helpers: error map, staff scope, portal access and auth, pending-first listing, MoneyInput view | inline | done | adeca5460e |
| 1 | 1.4 | Staff approval routes: list, detail and merchant decide | inline | done | cb4e28293c |
| 1 | 1.5 | Portal approval routes: list, detail, buyer decide and withdraw | inline | done | 037f8c1a8d |
| 2 | 2.1 | Real-Postgres pending-first pagination suite | inline | done | cd2fee7f8a |
| 2 | 2.2 | Playwright TC-CGRP-034 with the two-company SSE isolation case | inline | done | 2d06137356 |
| 2 | 2.3 | Upgrade-notes fragment and spec changelog: CG7 implemented | inline | done | — |

## Goal

Expose CG6's purchase approvals to staff (list, detail, decide the merchant slot) and to portal users (list, detail, decide the buyer slot, withdraw their own request), declare the two staff and two portal ACL features with their default grants (D-R5-7), and map the §9.2 approval errors. There is no create route: nothing creates an approval in production until cart CA7.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/` unless stated.

- Staff routes: `api/customer-groups/approvals/route.ts` (GET), `…/[id]/route.ts` (GET), `…/[id]/decide/route.ts` (POST); each exports `openApi`.
- Portal routes (`requireAuth: false`, in-handler customer auth): `api/portal/approvals/route.ts` (GET), `…/[id]/route.ts` (GET), `…/[id]/decide/route.ts` (POST), `…/[id]/withdraw/route.ts` (POST); each exports `openApi`.
- `lib/approvalErrors.ts`, `lib/approvalStaffContext.ts`, `lib/portalApprovalAccess.ts`, `lib/portalApprovalAuth.ts`, `lib/approvalListing.ts` (`loadApprovalIdPage`, status filters), `lib/approvalResponses.ts` (`serializeApprovalView`, OpenAPI view schema).
- `data/validators.ts`: decide request, staff list query, portal list query (+ types), in a block after CG6's approval block.
- `acl.ts` (four features), `setup.ts` (`employee` view grant, `defaultCustomerRoleFeatures`), `index.ts` (`optionalRequires: ['scheduler', 'customer_accounts']`).
- i18n: five module locales + five byte-identical compat copies (`packages/core/src/compat/locales/customer_groups/`); `packages/core/src/modules/auth/i18n/*.json` (four feature labels).
- Tests: decide-route tests (staff, portal), list/detail route tests, `lib/__tests__/portalApprovalAccess.test.ts`, `lib/__tests__/portalApprovalAuth.test.ts`, `data/__tests__/purchaseApprovalRoutes.test.ts`, `__tests__/approvalWithdrawnReason.test.ts`; real Postgres `api/portal/approvals/__tests__/route.pagination.integration.test.ts`; Playwright `__integration__/TC-CGRP-034-purchase-approval-routes.spec.ts`.
- `upgrade-notes/unreleased/2026-12-17-customer-groups-purchase-approval-routes.md`; spec Step-1 amendments and the "CG7 implemented" changelog entry.

## Non-goals

- CG8: approval notifications and e-mails, `approval_emails_enabled`, `PLATFORM_PORTAL_BASE_URL`, notification types.
- Follow-up (D-R5-CG4, spec §7.3): the staff approvals page and decide dialog.
- Cart CA7: requesting an approval and the cart-side lifecycle subscribers.
- The `next/server.js` change in `customerAuth.ts` (`ff33a680e4`): main already imports `next/server.js`.
- No migration, no change to `optimistic-lock-command-coverage.test.ts`, `ci.yml` or `UPGRADE_NOTES.md`, and no upgrade action (RL-3 does not apply, owner answer 2026-12-17).
- No edit of `lib/creditAccountScope.ts`, `commands/` or the credit routes (CG3b, PR #12952).
- `CustomerPurchaseApproval` is not added to optimistic-lock-editable-entities (CAS state machine, CG6).

## Differences from the card (spec wins, R4)

1. **Paths.** The module lives in `packages/customer-groups` (#11938); the reference is read from `packages/core/src/modules/customer_groups` at `bdb747c36a`.
2. **Optimistic lock.** Both decide routes call `enforceCommandOptimisticLockWithGuards(container, …)`; the card's two `COMMAND_GUARD_ALLOWLIST` rows are dropped (allowlist at its ceiling 35/35, a direct `enforceCommandOptimisticLock` call fails the coverage test). Spec §5.6 wording amended in Step 1.1.
3. **Money on the wire (RL-13).** `ApprovalView.amountGross` is a `Money` (CG6); every route serializes it as `MoneyInput` through `serializeApprovalView`; OpenAPI declares it with `moneyInputSchema`. The reference's `amountGross: string` + `currencyCode` is gone.
4. **Derived expiry in lists (§5.6).** The database clock is read once per request (`readDatabaseNow`); `status=pending` matches live pending only, `status=expired` also matches pending rows past `expires_at`; "pending first" ranks only live pending rows. Spec §9 amended in Step 1.1.
5. **Pending first in SQL for both lists** (audit row 39; the reference staff list sorted by `created_at desc` only). One `loadApprovalIdPage(em, where, databaseNow, page, pageSize)`: two counts and two ordered, limited id queries, then a `findWithDecryption` re-read.
6. **`ids` validation** (audit row 39): `isUuidListParam`, at most 100, `400` on a malformed list; `customerId` a uuid; `pageSize ≤ 100` on both lists.
7. **Staff organization scope.** CG3a's rule (`selectionRejected` or an explicitly empty scope → no organizations), written in `lib/approvalStaffContext.ts`; `lib/creditAccountScope.ts` untouched.
8. **409 body names the deciders** (audit row 30): `approval_not_pending` carries `status`, `buyerDecision`, `merchantDecision`, `buyer` and `merchant` (`decision`, `decidedBy`, `decidedAt`).
9. **Code-keyed messages** (§9.2, CG3a style): `customer_groups.errors.approval_not_found`, `.approval_not_pending`, `.approval_self_decision_forbidden`, `.approval_withdraw_forbidden`; `invalid_buyer` / `invalid_expires_at` are not mapped (no create route).
10. **customer_accounts coupling** (module now in its own package): `optionalRequires` gains `customer_accounts` with a capability label; `lib/portalApprovalAuth.ts` answers `401` when the module is disabled and imports `customerAuth` dynamically (cart `customerSession.ts` pattern); type-only imports elsewhere.
11. **Portal feature checks** go through `customerRbacService.userHasAllFeatures` (wildcard- and `isPortalAdmin`-aware), for the gate and for `canDecide`; `requireCustomerFeature` is not used, so the `403` body is translated. New key `customer_groups.errors.approvalAccessForbidden` for that body (the reference returned the untranslated platform text).
12. **Portal mutation guards pass `userFeatures: []`** (card "Must keep", as on main in `staff/api/portal/*` and `warranty_claims/api/portal/*`): a `customer_user` is unknown to the staff RBAC service. This overrides plan R10's generic line on purpose. The staff decide route passes no `userFeatures`.
13. **`withdrawnReason` guard.** The approval view schema lives once in `lib/approvalResponses.ts`; `approvalWithdrawnReason.test.ts` checks that file and that the four list/detail routes use it, plus a schema-level parse of every reason.
14. **Grants.** `employee` gets `customer_groups.approvals.view`; `defaultCustomerRoleFeatures` gives `portal_admin` view + decide (kept explicit so the features appear in `resolvedFeatures`) and `buyer` view. Existing tenants: staff auto-grant since #12151; portal `buyer` via `yarn mercato auth sync-role-acls`. No upgrade action. Spec §8.4 amended in Step 1.1.
15. **Real-Postgres suite.** `route.pagination.pg.test.ts` becomes `route.pagination.integration.test.ts`, selected by `test:pg-integration` (RL-2); no `test:pg-concurrency`, no `OM_CUSTOMER_GROUPS_PG_URL`, no ci.yml change.
16. **Spec §13** said the API-level tests ship with the cart route; CG7's tests insert approvals as SQL fixtures instead (amended in Step 1.1).
17. **Test id.** TC-CGRP-034 is free on main and on CG3b's branch (CG3b takes 033; 035/036 are CG3a's).
18. **Merchant note visible to portal users** (owner answer RL-35, option a): portal list/detail return the full `ApprovalView`, including `merchant.note`; stated in the OpenAPI text and the changelog.
19. **Staff decider identity.** The merchant slot stores a staff user uuid: a session subject, or an API key's bound user. An API key without a user answers `403` (`customer_groups.errors.approvalDeciderRequired`) instead of a database error.

## Audit rows (spec-level audit, `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- **27** (`expectedUpdatedAt`): the routes enforce the header themselves (with guards); withdraw sends none (§9 portal table).
- **30** (409 body): deciders added (difference 8).
- **39** (staff routes): detail route declared in §9; pending first; `ids` validated (differences 5, 6).
- **40** (portal auth): in-handler customer auth; `userFeatures: []` (differences 10–12).
- **41** (withdraw split): `404` invisible, `403 approval_withdraw_forbidden` visible but not the requester.
- **G5 / G16 / G23**: resolved in the spec; the second ACL sync command is redundant (noted in §8.4 amendment and the upgrade note).
- No step audit `.ai/analysis/pre-implement-r5-cg7.md` exists.

## Risks

- The SSE isolation case in TC-CGRP-034 depends on the portal stream and event bridge timing; if unstable in the harness it stays and the PR body says so (R7).
- CG3b (#12952) and #12924 may merge during the run: shared `data/validators.ts`, locales and compat copies, spec §18 and `index.ts` (#12924). Merge `origin/main` and resolve.
- `module-facts.bc-guard` CPU cap is a known pre-existing failure under load.

## Implementation Plan

### Phase 1 — Contracts and routes

#### Step 1.1 — Spec first: §5.6, §8.4, §9 and §13 amendments for CG7
The four "Docs prerequisites" edits of the wave-5 pack, verbatim, one docs commit.

#### Step 1.2 — Approval ACL features, grants, customer_accounts optional dependency and request schemas
`acl.ts`, `setup.ts`, `index.ts`, the capability label (5 locales + compat), the four auth feature labels, the three validators + types, `data/__tests__/purchaseApprovalRoutes.test.ts`.

#### Step 1.3 — Approval route helpers: error map, staff scope, portal access and auth, pending-first listing, MoneyInput view
The six `lib/` files, the error i18n keys they use, unit tests (`portalApprovalAccess`, `portalApprovalAuth`, `approvalErrors`, `approvalListing`).

#### Step 1.4 — Staff approval routes: list, detail and merchant decide
Three routes with `openApi`; route unit tests (decide: optimistic-lock conflict, re-validated `modifiedPayload`, guard block, error mapping with deciders, no `userFeatures`; list/detail: pending first, derived-status filter, uuid `ids` `400`, `MoneyInput`, scope `404`).

#### Step 1.5 — Portal approval routes: list, detail, buyer decide and withdraw
Four routes with `openApi`; route unit tests (decide with `userFeatures: []`, visibility `404`, withdraw split); `__tests__/approvalWithdrawnReason.test.ts`.

### Phase 2 — Proofs and docs

#### Step 2.1 — Real-Postgres pending-first pagination suite
`api/portal/approvals/__tests__/route.pagination.integration.test.ts` (testcontainers, `OM_PG_INTEGRATION=1`): pending first across a page boundary, derived-expired rows ranked and filtered as `expired`, the non-decider filter.

#### Step 2.2 — Playwright TC-CGRP-034 with the two-company SSE isolation case
SQL fixtures via `withClient` (CG6 columns, `created_at`/`updated_at`), second tenant and second company, every §13 approval path, and the portal SSE isolation case after TC-WC-038.

#### Step 2.3 — Upgrade-notes fragment and spec changelog: CG7 implemented
Fragment with the seven routes, four features, grants and existing-tenant steps, the optional `customer_accounts` dependency; spec §18 dated entry.
