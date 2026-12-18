# Execution plan — r5-cg4-credit-panel

**Date:** 2026-12-18
**Slug:** r5-cg4-credit-panel
**Branch:** feat/r5-cg4-credit-panel
**Source spec:** .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md
**Re-landing plan:** .ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md (card CG4, §9.3; not on main)
**Tracking issue:** #13099 (wave 6)
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); fork commits 7151700d9e, 69e74adb12, e210d79c3e

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec in-place lines and upgrade-notes fragment | inline | done | 95f97b6e22 |
| 1 | 1.2 | Ledger route orderId field | inline | done | bd439b9aa5 |
| 1 | 1.3 | Credit panel read path: accounts, states, ledger, person-to-company | inline | done | a0158cbfdb |
| 1 | 1.3-coupling-fix | Optional customers dependency for the company link (owner RL-48 option b) | inline | done | be20b6ad3f |
| 1 | 1.4 | Credit panel create, edit and adjust dialogs | inline | done | 0ee788b61c |
| 2 | 2.1 | TC-CGRP-037 credit panel UI spec | inline | done | 4633beda26 |
| 2 | 2.2 | Spec changelog entry | inline | done | 56c2856c3f |
| 2 | 2.2-review-fix | Review fixes: stale accounts answer, adjust server errors, gated order link, test cleanup | inline | done | (this commit) |

## Goal

Operators see and manage a customer's credit in a "Credit" tab on the person and company detail pages: accounts with limit, exposure, available and hold, create / edit (limit and hold) / adjust dialogs, and a paged read-only ledger. Fixes #8419; fixes items 1 and 2 of #9391. Part of #13099.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/` unless stated.

- `widgets/injection/credit-panel.tsx` (+ small components under `widgets/injection/credit-panel/` if it passes ~700 lines) and `widgets/injection/credit-panel/widget.ts` (new).
- `widgets/injection-table.ts`: the two tab entries (`priority: 46`, `icon: 'credit-card'`).
- `api/customer-groups/credit-accounts/[id]/ledger/route.ts`: additive `orderId`; route unit test.
- i18n: five module locales + five byte-identical compat copies.
- `scripts/pagination-capped-allowlist.json` (+1) and `ALLOWLIST_CEILING` in `scripts/check-pagination-capped.mjs`.
- `widgets/injection/__tests__/credit-panel.test.tsx` (jsdom).
- `__integration__/TC-CGRP-037-credit-panel-ui.spec.ts`, `creditAccountFixtures.ts` (seed fields), `helpers.ts` (`openCreditTab`).
- `upgrade-notes/unreleased/2026-12-18-customer-groups-credit-panel.md`; spec §7.3, §9 and §18 lines.

## Non-goals

- The "no credit account" banner, `GET …/credit-accounts/missing`, the create-form pre-fill (D-R5-CG4).
- Any change in `customers` (host pages, extension points, `resolveLegacyTab`), `crud.ts`, commands, service, `events.ts`, `notifications.ts`, `acl.ts`, `setup.ts`, `di.ts`, entities, migrations, `encryption.ts`.
- A server-side refusal of person-level accounts for a person with a company (UI-only in Release 5).
- A section injection spot inside the panel (#8421), notification links to the tab (#9391 item 4 → CG5a), #9391 items 3 and 5.
- A currency picker fed by `/api/currencies`.
- An `apps/docs` page (owner answer RL-44: panel and adjust-dialog text are the statement; follow-up docs issue).

## Differences from the card (spec wins, R4)

1. **Paths.** Module lives in `packages/customer-groups` (#11938); reference read from `packages/core/src/modules/customer_groups` at `bdb747c36a`.
2. **Money (RL-13).** List rows parsed with a zod schema (snake columns + `MoneyInput` amounts); ledger rows camelCase `MoneyInput`; display with `formatCurrency`; amount inputs are CrudForm `decimal` fields; client checks with `@open-mercato/shared/lib/decimal` helpers; request bodies send `MoneyInput`. No float math (card: string/number amounts with `parseLocaleNumber`).
3. **Edit (D-R5-CG6).** `updateCrud` inside an edit-mode CrudForm whose `initialValues` carry `id` and `updatedAt`; CrudForm attaches the optimistic-lock header and the conflict bar. The PUT runs `customer_groups.credit_account.update`.
4. **Adjust idempotency (CG3b).** `idempotencyKey` minted when the dialog opens, reused for an identical resubmit, re-minted when amount or note change; §9.2 code mapping.
5. **Company-first (§7.3, US-E1).** A person with a company links to the company page and offers no Create; `canViewCompanies === false` hides Create.
6. **States (§7.3, D-R5-CG3, D-R5-2).** `available < 0` and prepaid warnings, the payments-not-settled statement, a 403 no-access state distinct from empty (card: 403 renders empty).
7. **Ledger.** DataTable with server pagination (card: list with prev/next); type, source, actor and release-reason labels; additive ledger field `orderId` with a "View order" link (US-E1 AC; Appendix C "release source with a technical prefix").
8. **Pagination allowlist (R8).** The ledger total is exact (`findAndCountWithDecryption`); one allowlist entry, ceiling +1.
9. **Tests.** Playwright TC-CGRP-037 (card: none).
11. **Adjust error handling.** An optimistic-lock conflict is re-thrown so CrudForm's own catch calls `surfaceRecordConflict` once (calling it in `onSubmit` as well would surface it twice). A limit with more than two fraction digits is also refused client-side (D-R5-CG5), next to the empty, non-numeric and negative checks. The adjust POST keeps `apiCallOrThrow`; the DS `require-loading-state` heuristic is disabled on that one line with a reason (CrudForm owns the pending state), as in `forms/ui/public/PublicFormRunnerPage.tsx`.
10. **Optional `customers` dependency (owner decision RL-48, option b, 2026-12-18).** The card says CG4 adds no dependency; the person page's link to `/backend/customers/companies-v2/<id>` is the first customer_groups reference to a customers page, so `customers` joins `optionalRequires` (with the English capability label the coupling checker requires) and the link renders only while `useModuleEnabled('customers')` is true. No baseline entry; the link stays in the panel.

## Audit rows (`.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- **23** (§7.3 / §17 Epic E): person→company link, settlement statement, explicit `available < 0`, order on release entries, adjust `idempotencyKey` — all in this PR. Banner and pre-fill stay deferred (D-R5-CG4).

No step audit `.ai/analysis/pre-implement-r5-cg4.md` exists.

## Implementation Plan

### Phase 1 — Panel

#### Step 1.1 — Spec in-place lines and upgrade-notes fragment
- Spec §9 ledger row (`orderId`), §7.3 credit-panel bullet (person page, idempotency key, no-access state).
- `upgrade-notes/unreleased/2026-12-18-customer-groups-credit-panel.md`.

#### Step 1.2 — Ledger route orderId field
- `serializeLedgerEntry(entry, relatedOrderIds?)` adds `orderId`; one `findWithDecryption` per page for the related reserves (ids `$in`, tenant, organization, account); openApi schema.
- Route unit test cases.

#### Step 1.3 — Credit panel read path: accounts, states, ledger, person-to-company
- Widget file, injection-table entries, panel list/states/ledger DataTable, person→company handling, gating of the read path, i18n keys used, pagination allowlist entry.
- Unit tests for states, person handling, ledger labels and pagination.

#### Step 1.4 — Credit panel create, edit and adjust dialogs
- Three CrudForm dialogs with decimal fields, client checks, idempotency key, error mapping, refetch/remount; gating of the write buttons; i18n keys.
- Unit tests for edit, adjust, create and gating.

### Phase 2 — Integration coverage and docs

#### Step 2.1 — TC-CGRP-037 credit panel UI spec
- Playwright spec with own fixtures and cleanup; screenshots attached.

#### Step 2.2 — Spec changelog entry
- §18 entry for CG4.

## Risks

- CG8 runs in parallel in the same module (locales, compat copies, spec §18): keys stay under `groups.creditTab.*`; whichever merges second rebases.
- The pagination ceiling conflicts with any other wave-6 card that adds an allowlist entry (CA5, AS2a, SA3/SA4c); the second to merge recounts.
- Open PR #12802 (Polish translations) touches the same locale files.
- Playwright TC-CGRP-037 may first run in CI (R7) if the local environment cannot run it.

## External References

None (`--skill-url` not passed).
