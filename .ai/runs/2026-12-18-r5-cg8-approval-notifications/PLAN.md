# Execution plan — r5-cg8-approval-notifications

- **Date:** 2026-12-18
- **Branch:** `feat/r5-cg8-approval-notifications`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` (§14 Phase 4 row "CG8" is binding; §5.6, §5.6a, §8.4, §10.1, §10.2, §12 R15, §13 Phase 4)
- **Plan step:** CG8 of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-6 prompt pack, section 7 "CG8"; tracking issue #13099
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Step 2.7 `9a310094b0`; fixes `69e74adb12`, `ef9d206103`, `21c3a198f7`, `e210d79c3e`)
- **Prerequisites on `main`:** CG6 #12745, CG7 #12974, #13000 (verified at `76f8fbf1c3`)
- **Issue:** Fixes #8424; #8461 stays open
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec first: §5.6a, §10.2 and §8.4 amendments for CG8 | inline | done | `f02ef04623` |
| 1 | 1.2 | Delivery ledger entity, migration and snapshot | inline | done | `522002c2dc` |
| 1 | 1.3 | Ledger privacy class and data exit | inline | done | `73158ce261` |
| 1 | 1.4 | Approval e-mail recipients with organization scope and decryption guard | inline | done | `c139b287f6` |
| 1 | 1.5 | Approval e-mails, template, switch, locale key and ledger writes | inline | done | `63f296326f` |
| 2 | 2.1 | In-app approval.requested notification with the company link | inline | done | `2ea2d2c7d9` |
| 2 | 2.2 | Approval notification subscribers with the pending re-check | inline | done | `35044a6992` |
| 2 | 2.3 | Real-Postgres approval e-mail ledger suite | inline | done | `863ff9c992` |
| 2 | 2.4 | Playwright TC-CGRP-038 decided e-mails | inline | done | `126b41f31b` |
| 3 | 3.1 | Docs: notification registry row, purchase-approvals user guide, env comment and upgrade note | inline | done | `b6fd4ad6b3` |
| 3 | 3.2 | Spec changelog: CG8 implemented | inline | done | `f37846384e` |
| 3 | 3.3-review-fix | Merge main (CG4), tenant table inventory row | inline | done | `bb4ef648ff`, `2baf6411a7` |
| 3 | 3.4-review-fix | Keep addresses out of failure logs; drop stale upgrade-note line | inline | done | `6490b37f38` |

## Goal

When a purchase approval is requested, staff who may decide it get an in-app notification (policy `merchant`/`both`) and the buyer company's portal deciders get an e-mail (policy `buyer`/`both`); on `approved`, `rejected` and `expired` the requester gets an e-mail. Every e-mail is recorded per recipient in a delivery ledger, so a redelivered event never sends it twice; a per-tenant switch turns the e-mails off. Fixes #8424.

## Scope

Paths relative to `packages/customer-groups/src/modules/customer_groups/`:

- `data/entities.ts`: `CustomerPurchaseApprovalEmailKind`, `CustomerPurchaseApprovalEmailDelivery` (FK cascade, index, unique, kind check).
- `migrations/`: one migration for the ledger table with a real `down()`; snapshot + 1 table; byte copy to `packages/core/src/compat/migration-snapshots/customer_groups/`.
- `lib/approvalEmailRecipients.ts`, `lib/approvalEmails.ts`, `lib/approvalNotifications.ts`, `lib/approvalDecidedSubscriberHandler.ts`, `emails/ApprovalEmail.tsx`.
- `subscribers/approval-requested-notification.ts`, `approval-approved-notification.ts`, `approval-rejected-notification.ts`, `approval-expired-notification.ts`.
- `notifications.ts`: `customer_groups.approval.requested`.
- `privacy.ts`, `lib/approvalPrivacy.ts`, `data-exit.ts`.
- `i18n/*.json` (5 locales) + byte copies in `packages/core/src/compat/locales/customer_groups/`.
- `apps/docs`: notification registry row and count; `user-guide/customers/purchase-approvals.mdx` + sidebar.
- `apps/mercato/.env.example` comment + create-app template mirror; `upgrade-notes/unreleased/2026-12-18-customer-groups-approval-notifications.md`.
- Spec first commit (Docs prerequisites) and last commit (§18).

## Non-goals

- Portal approvals page, staff approvals page (D-R5-CG4); `customer_groups.approval.decided` or any staff-requester notification (X7).
- E-mail on `withdrawn`; the decision note in the e-mail.
- Batched RBAC checks (#8461 stays open).
- A settings screen, API or CLI for the config keys.
- `customer_groups.credit.limit_exceeded`, `lib/creditNotifications.ts`, the credit-exposure-audit worker.
- Cart/checkout changes; the cart request-approval route (CA7).
- Any change to `services/customerPurchaseApprovalService.ts`, `lib/approvalPortalAudience.ts` or the event payloads. SA3 (parallel) reads `customerPurchaseApprovalServiceFactory`, `getApproval` and `ApprovalView.status|customerId|subjectType|subjectId|amountGross` by name; they stay untouched.

## Owner decisions (recorded 2026-12-18, plan §7.3 RL-46 / RL-47)

- **D-CG8-1 = C** — platform locale by default; per-tenant override key `customer_groups.approval_email_locale`, accepted when it names a locale the platform serves (`resolveSupportedLocale`), otherwise ignored.
- **D-CG8-2 = A** — the ledger table joins the `customer_groups.purchase_approvals` privacy class; the erased portal user's ledger rows are deleted.
- **D-CG8-3 = A** — one pending re-read gates both the e-mails and the staff notification.

## Differences from the card and the reference (rule R4, spec wins)

1. **No e-mail timestamp columns** (spec §5.6, audit B7). The migration creates only the ledger table; `customer_purchase_approvals` stays at 28 columns. `markEmailBatchComplete` is dropped. The card's "27 → 29 columns" is void.
2. **Ledger kinds per status** (§5.6a): `requested | approved | rejected | expired`, not the reference's `requested | decided`; the decided e-mail uses the event status as its kind.
3. **FK, index and check** (§5.6a "FK → customer_purchase_approvals"): `@ManyToOne(..., deleteRule: 'cascade', mapToPk: true)` on `approval_id`, index `…_approval_idx`, unique `…_recipient_unique`, check constraint on `kind`. Cascade, not restrict: the row is bookkeeping and must not block a tenant purge. The reference had no FK, no check and no `down()`.
4. **Money** (RL-13, §10.1): `amountGross` is a `MoneySnapshot`; parsed with `moneySnapshotSchema` and validated with `restoreMoney`. One display helper `formatApprovalAmount(snapshot)` = `${amount} ${currencyCode}`, used by the notification body and both e-mails (exact stored amount; #8424 showed two different roundings). i18n variables `{amount}` and `{currencyCode}` (reference: `{amountGross}` + a separate `currencyCode` field that is no longer in the payload).
5. **Pending re-check** (§10.2, after the reference): the requested subscriber reads the request through `customerPurchaseApprovalService.getApproval` and skips both channels when it is missing or not `pending` (derived expiry included) — D-CG8-3 A.
6. **reportError** (§10.2; audit row "catch must reportError"): every logged failure also calls `reportTelemetryError` with module `customer_groups` and codes `customer_groups.approval_email_failed`, `.approval_notification_failed`, `.approval_email_recipients_failed`, `.approval_email_recipient_unusable`, `.approval_event_scope_mismatch`; attributes tenantId, organizationId, approvalId, kind; never an address.
7. **Company link** (§10.2 "Links to the company's detail page until the staff approvals page ships"; audit row 38): `linkHref: /backend/customers/companies-v2/{customerId}` when `isModuleEnabled('customers')`; the reference has no link. If the coupling check reports `R1:customer_groups:customers`, `customers` joins `optionalRequires` exactly as CG4 (#13134) adds it.
8. **#13000 conventions** instead of the reference's local helpers: shared `tryResolve`, `isModuleEnabled` guards (`notifications`, `customer_accounts`, `customers`), zod-validated ctx scope and payload, payload scope ≠ ctx scope → skip and report, thin subscribers.
9. **Organization scope** (R10): recipient queries filter `tenant_id` and `organization_id` (reference: tenant only), `deleted_at is null`, `is_active = true`, `order by id`, `limit MAX_PORTAL_APPROVAL_RECIPIENTS`; through `em.execute`, not `em.getConnection().execute`.
10. **Decryption guard** (#8424 root cause): `resolveTenantEncryptionService(em, tryResolve(container, 'tenantEncryptionService'))` with the organization id; a value that does not decrypt to an address (`@`) is skipped and reported, never sent.
11. **E-mail language** (D-CG8-1 C): `resolveApprovalEmailTranslator(container, scope)` reads `customer_groups.approval_email_locale`; served locale → `createFallbackTranslator(await loadDictionary(locale))`, else `(await resolveTranslations()).translate`.
12. **Portal URL** via `urlForCustomerOrg(organizationId, '/', { container })` with the subscriber container (no request container). A missing `PLATFORM_PORTAL_BASE_URL` in production throws; reported and rethrown (R15) so the bus redelivers.
13. **Privacy and data exit** (D-CG8-2 A): the ledger table joins `customer_groups.purchase_approvals`; the handler counts and deletes the portal user's ledger rows (`recipient_key = subject id`, scoped by tenant and, when set, organization; no write on dry run). Data exit adds `customer_groups:customer_purchase_approval_email_delivery` without `recipient_key`.
14. **Notification entry** keeps literal objects; `groupKey` `customer_groups.approval.requested:{approvalId}`; `sourceEntityType` `customer_groups:customer_purchase_approval` (reference: `customer_groups:purchase_approval`, not the entity id).
15. **Tests beyond the reference:** a real-Postgres ledger suite and Playwright TC-CGRP-038 (decided e-mails through both decide routes, the switch). The requested channels cannot be driven over HTTP until CA7.
16. **Docs:** the notification registry row; a user-guide page for the three config keys (deferred here by CG6); the `.env.example` comment; the upgrade-notes fragment.
17. **`optionalRequires` label** (coupling check reported `R1:customer_groups:customers`): `customers` added with the label key and texts CG4 (#13134) uses (caller instruction, RL-48), instead of the card's "Company link on purchase-approval notifications". CG4 merged first; the identical addition merged cleanly.
18. **Amount form:** the event snapshot carries the canonical decimal (`snapshotMoney` → `toFixed()`), so a stored `500.00` shows as `500 USD`; `179.9982` stays exact. Same form in the notification and both e-mails.

## Audit findings (spec-level audit `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)

- **B7** — undeclared e-mail columns and ledger table; no `down()` → spec §5.6a declares the ledger, columns dropped, real `down()` (differences 1–3).
- **§5 "Approval e-mail delivery ledger"** — unique `(tenant_id, approval_id, kind, recipient_key)`, written after `sendEmail` resolves (Step 1.5).
- **§10.2 `PLATFORM_PORTAL_BASE_URL`** — documented in the upgrade note, `.env.example` comment and user guide (Step 3.1); failure reported and rethrown (difference 12).
- **Config keys** — `approval_expiry_days`, `approval_emails_enabled` (+ `approval_email_locale`) documented in the user guide (Step 3.1).
- **catch must reportError** — difference 6.
- **#8424** — decryption guard, retry ledger, one amount, the env variable documented, language per D-CG8-1 → fixed here.
- **#8461** — N+1 RBAC per company user stays (cap 100); follow-up.
- **Reference rows 38, 42, 43** — 38: company link (difference 7); 42: ledger specified, columns dropped, `down()` added; 43: recipients and switch match, pending re-check added, env documented, #8461 stays.
- No step audit `.ai/analysis/pre-implement-r5-cg8.md` exists.

## Risks

- CG4 (#13134) is open on the same module: locales, compat copies and spec §18 conflict hunk-locally; whichever merges second rebases and keeps both.
- Persistent subscribers run in the queue worker; `createForFeature` there depends on notification types being registered in worker processes (#11531) — checked at the gate.
- `module-facts.bc-guard` CPU cap, Polish-locale tests, create-app bwrap, promotions P95, enterprise backups timeout: known pre-existing failures on this machine.
- Playwright TC-CGRP-038 needs the e-mail capture file (OM_TEST_MODE) and the queue worker; if the local harness cannot run it, CI is its first run (R7).

## Implementation Plan

### Phase 1 — Ledger, recipients and e-mails

#### Step 1.1 — Spec first: §5.6a, §10.2 and §8.4 amendments for CG8
The "Docs prerequisites" text of the wave-6 pack, section 7, under the answers C/A/A: §5.6a FK/check/privacy sentence; §10.2 "Re-check and failures (CG8)" and "Rendering (CG8)" paragraphs; the trigger cell of `approval.requested`; §8.4 "Operator settings" row.

#### Step 1.2 — Delivery ledger entity, migration and snapshot
`CustomerPurchaseApprovalEmailKind`, `CustomerPurchaseApprovalEmailDelivery`; `yarn db:generate` reduced to this table, fresh timestamp, real `down()`; snapshot + compat byte copy; entity test for the decorators.

#### Step 1.3 — Ledger privacy class and data exit
`privacy.ts` table list; `lib/approvalPrivacy.ts` counts and deletes the portal user's ledger rows; `data-exit.ts` entity; tests (`privacy.test.ts`, `data-exit.test.ts`, `approvalPrivacy.test.ts`).

#### Step 1.4 — Approval e-mail recipients with organization scope and decryption guard
`lib/approvalEmailRecipients.ts`: `listBuyerDeciderCandidates`, `resolveRequesterEmail`; tests with the real `TenantDataEncryptionService`.

#### Step 1.5 — Approval e-mails, template, switch, locale key and ledger writes
`lib/approvalEmails.ts`, `emails/ApprovalEmail.tsx`, the 15 `approvalEmail.*` keys (5 locales + compat); `approvalEmails.test.ts`.

### Phase 2 — Notification, subscribers and proofs

#### Step 2.1 — In-app approval.requested notification with the company link
`notifications.ts` entry, `lib/approvalNotifications.ts`, `notifications.approvalRequested.*` keys; `optionalRequires` `customers` only if the coupling check needs it; `approvalNotifications.test.ts`.

#### Step 2.2 — Approval notification subscribers with the pending re-check
`lib/approvalDecidedSubscriberHandler.ts` and the four subscribers; tests for the handler and the requested subscriber.

#### Step 2.3 — Real-Postgres approval e-mail ledger suite
`lib/__tests__/approvalEmails.integration.test.ts` (testcontainers, `test:pg-integration`) with the seven §13 cases.

#### Step 2.4 — Playwright TC-CGRP-038 decided e-mails
`__integration__/TC-CGRP-038-approval-emails.spec.ts`: portal approve → approved e-mail and ledger row; staff reject → rejected e-mail; switch off → nothing; cleanup.

### Phase 3 — Docs and changelog

#### Step 3.1 — Docs: notification registry row, purchase-approvals user guide, env comment and upgrade note
`notification-delivery.mdx` row and recount; `user-guide/customers/purchase-approvals.mdx` + `sidebars.ts`; `.env.example` comment + `yarn template:sync:fix`; upgrade-notes fragment.

#### Step 3.2 — Spec changelog: CG8 implemented
§18 entry with the logged differences and the D-CG8-1…3 answers.
