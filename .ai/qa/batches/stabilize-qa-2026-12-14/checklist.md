QA batch 2026-12-14, cut on demand from `main`. No PR merges into this branch; only the stabilizer pushes fixes onto it.

| | |
|---|---|
| Stabilizer | `patzick` |
| Base | `main` @ 3db321281a6dce9a36087096742093e496e479b5 |
| Range under QA | `79a8183447..3db321281a`: 186 PRs. C3 source 3: no green/ tag on origin; previous batch 12343 (stabilize/qa-2026-12-11) was cut at 79a8183447373a1be62094e42160e6a9af53dacd and merged into main as fd58a323ad5cde7067965a585b045b887074bb75 (a squash, not a merge commit) without a green tag, so the range starts at its cut base and excludes 12343 itself. |
| Batch record | `.ai/runs/2026-12-14-qa-batch.md` |

Range: 79a8183447373a1be62094e42160e6a9af53dacd..3db321281a6dce9a36087096742093e496e479b5

## 🧪 What QA covers

| Part | PRs |
|---|---|
| ⚠️ Must test | 92 |
| 🔍 Spot check | 17 |
| Optional | 0 |
| Covered by human QA | 3 |
| Covered by automatic QA | 15 |
| CI + smoke only | 59 |
| Not classified | 1 |

- **By area:** tooling / docs 23 · customers 14 · apps 13 · wms 13 · core 11 · Dockerfile 8 · sales 7 · shared 7 · agent_orchestrator 6 · auth 6 · customer_accounts 6 · cli 5 · ui 5 · checkout 4 · entities 4 · security 4 · attachments 3 · cart 3 · example 3 · staff 3 · telemetry 3 · workflows 3 · ai-assistant 2 · inbox_ops 2 · onboarding 2 · package.json 2 · agent_examples 1 · ai_assistant 1 · audit_logs 1 · catalog 1 · channel_gmail 1 · communication_channels 1 · create-app 1 · customer_groups 1 · docker 1 · documents 1 · encryption_keys 1 · enterprise 1 · eudr 1 · forms 1 · integrations 1 · messages 1 · progress 1 · promotions 1 · query_index 1 · queue-provider-bullmq 1 · record_locks 1 · search-token-provider-postgres 1 · sso 1 · webhooks 1
- **By type:** fix 126 · feat 37 · docs 11 · test 8 · security 2 · perf 1 · refactor 1

**Top risks:**

- #9094 customer_accounts: fix(customeraccounts): protect pending invitations from unauthorized portal reuse (9021)
- #9095 ai-assistant: fix(aiassistant): block model-supplied images in legacy chat (9020)
- #9581 agent_orchestrator: fix(agentorchestrator): bound evaluation regex matching (9160)
- #9809 checkout: fix(notifications): isolate tenant delivery settings and link origins (9136)
- #9968 checkout: fix(checkout): reserve retired pay-link slugs with indexable record IDs (9115) (migration)
- #10117 record_locks: fix(recordlocks): scope settings to the tenant (3889)
- #10267 sales: fix(sales): verify credit memo staleness under row lock on update undo (10237)
- #10355 tooling / docs: fix(auth): bound staff login form parsing (10334)
- #10887 tooling / docs: fix(resources): repair historical type references through an agent skill
- #10985 security: fix(security): guard sudo configuration writes against stale versions (10906)

**Migrations** (the smoke must show them applied): #9372, #9525, #9968, #10682, #11085, #12162, #12207, #12208, #12220, #12280, #12292, #12304, #12305, #12312, #12388, #12389, #12397, #12519, #12573.

**Order.** Smoke first, then the must-test PRs top to bottom (areas with high-risk PRs first; inside an area high risk → high priority), then spot checks. There are 92 must-test PRs: split them across QA sessions on this batch and list each session in the record file.

## ⛔ Open blockers from earlier batches

- none

## ⚠️ Must test (92)

👤 marks PRs that carry `needs-human-qa`.

**customer_accounts**

- [ ] 👤 #9094 fix(customeraccounts): protect pending invitations from unauthorized portal reuse (9021) — risk high · priority high · issues #9021 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 9021
- [ ] 👤 #12426 fix(customeraccounts): honor selected organization for role admin (12414) — risk high · priority high · issues #12414 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The Customer Roles list and edit screen now use the validated organization selected in the top bar. Role reads require the view grant in that organization, and role creation, updates, deletion, and ACL updates require its role-management g…
  - First step: Four focused Core role-route suites passed (41 tests); the scoped Core typecheck and whitespace check passed.
- [ ] #12569 fix(customeraccounts): retire portal reset links after password changes — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12569#issuecomment-7709111199) (3×P0)
  - Why: labelled qa-batch-check
  - What changed: In the customer portal, setting a password did not retire the customer's other password reset links: links issued earlier kept working after the customer changed their password, after staff set a new one, or after another link was redeemed…
  - First step: P0-1 / P0 → Request reset links for two customers in Org A (A1, A2) and one in Tenant B / Org B (B1); change A1's password via POST /api/customeraccounts/portal/password-change; test A1 old link (/acme-corp/portal/reset-password), old & ne…
- [ ] #11277 fix(customeraccounts): deliver signup and domain notifications (11193) — risk high · priority medium · issues #11193 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11277#issuecomment-7655230159) (2×P0)
  - Why: labelled qa-batch-check
  - What changed: Portal signup and all four custom-domain outcomes now create staff notifications through the notification service. The subscribers previously published to an undeclared event with no consumer.
  - First step: P0 → Create tenant-scoped staff granted only customeraccounts.manage, staff granted only customeraccounts.domain.manage, denied staff, another organization and another tenant. Trigger portal signup and domain verified/activated/DNS-failed/…
- [ ] #9226 fix(customers): clarify deal creation and portal invite access — risk medium · priority medium · issues #9081, #9096 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Closes 9081 Closes 9096
- [ ] #12570 fix(customeraccounts): show service-unavailable instead of invalid credentials when portal login is overloaded — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12570#issuecomment-7704924181) (1×P0)
  - Why: labelled qa-batch-check
  - What changed: When the bounded Argon2 work queue is full, getPasswordHasher() throws PasswordHasherBusyError and the customer-portal login (POST /api/customeraccounts/login) answers 503 + Retry-After: 1. The body text was the invalid-credentials message…
  - First step: P0 → Start the app with OMPASSWORDHASH=argon2id OMPASSWORDARGON2MAXCONCURRENCY=1 OMPASSWORDARGON2MAXQUEUE=1. Fire ~16 concurrent POST /api/customeraccounts/login requests for a verified portal customer, and while the queue is full submit t…

**ai-assistant**

- [ ] 👤 #9095 fix(aiassistant): block model-supplied images in legacy chat (9020) — risk high · priority high · issues #9020 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 9020
- [ ] 👤 #12292 feat: OSS prerequisites for external agent runtimes (tool channel, deferred INVOKEAGENT, phone call transcripts) — risk high · priority medium · 🗄 migration · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: This PR combines the OSS prerequisites (Part B) for the enterprise ElevenLabs voice agents integration (12199). Each part ships with its spec, and the commits are kept per part so they can be reviewed one by one. It replaces 12283, 12284,…
  - First step: Unit tests (Jest): ai-assistant 151 targeted + auditlogs 696; workflows 4679; phonecalls, shared and tillio suites.

**agent_orchestrator**

- [ ] 👤 #9581 fix(agentorchestrator): bound evaluation regex matching (9160) — risk high · priority high · issues #9160 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9581#issuecomment-7680432646)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tenant-authored evaluation regexes and tool-name globs now use the platform's bounded linear matcher, preventing assertion previews and completed-run scoring from blocking the shared Node process. Regex writes reject raw patterns over 500…

**checkout**

- [ ] 👤 #9809 fix(notifications): isolate tenant delivery settings and link origins (9136) — risk high · priority high · issues #9136 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tenant administrators could overwrite instance-wide notification links, senders, reply destinations and delivery switches. Settings GET/POST now use the authenticated tenant and existing scoped module-config cache, with read-only instance…
  - First step: CI passes at 324a36f938f9f865a2a49c5eedf2e6eeb13f1819: full unit/typecheck gate, builds, lint/DS lint, CodeQL, timezone, documents multi-instance and the selected live suite. All 159 selected live tests pass (two skipped), including TC-NOT…
- [ ] 👤 #9968 fix(checkout): reserve retired pay-link slugs with indexable record IDs (9115) — risk high · priority high · 🗄 migration · issues #9115 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9968#issuecomment-7012795133)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9964
- [ ] #9026 fix(checkout): keep translated required labels within responsive controls — risk medium · priority medium · issues #7750 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 7755

**record_locks**

- [ ] 👤 #10117 fix(recordlocks): scope settings to the tenant (3889) — risk high · priority high · issues #3889 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Resolve enterprise record-lock settings using the authenticated tenant in the settings API and the operation tenant throughout the lock service and mutation guard. Persist settings only to the tenant scope. Tenant reads inherit the existin…
  - First step: Fix commit 2bc2117b0339d4569b9061609930df39366f2314. Tested PR head 1b359f1e4b8bbd77fcba209b90721bf2a449fb1b, reconciled with main at 3644631ad8bef5d7eb37d566bb313d31b752c0ed.

**sales**

- [ ] 👤 #10267 fix(sales): verify credit memo staleness under row lock on update undo (10237) — risk high · priority high · issues #10237 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10267#issuecomment-7638481986) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Closes 10237
  - First step: P0 → Update a memo reason, then immediately undo that exact action. Compare the full header and exact totals before/after. → Previous reason and header return; values the action did not change are preserved.
- [ ] #12403 fix(sales): give tax-rate CrudForm entityId and re-add customer-group picker — risk high · priority high · issues #6414 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Issue 6414. TaxRatesSettings now passes entityId="sales.salestaxrate" so the crud-form:sales.salestaxrate:fields injection spot resolves, and the customergroups group-picker-field widget replaces the free-text customerGroupId input the sam…
  - First step: packages/core render test for TaxRatesSettings passes (14 tests).
- [ ] 👤 #9529 fix(sales): avoid duplicate adjustment list refreshes — risk high · priority medium · issues #8263 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 9317
- [ ] 👤 #12110 fix(sales): validate organization ownership before initializing document numbers (10686) — risk high · priority medium · issues #10686 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Initialize a sales document number sequence only for a live organization in the requested tenant. The registry write derives both IDs from the matching directory row in the same SQL statement and returns a generic 403 when there is no matc…
  - First step: Local sales tests passed, with 2,178 passing and six skipped across 209 passing suites. The generator, document number route and numbering settings commands accounted for 27 of the passing tests.
- [ ] 👤 #12307 feat(sales): emit order lifecycle events durably on undo, delete and revival — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12307#issuecomment-7626928794) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Today sales.order.confirmed and sales.order.cancelled are emitted only from sales.orders.update, as ephemeral events, and sales.order.deleted is declared but never emitted. The undo of a cancellation, the undo of a delete, and a status cha…
  - First step: P0 → Enable WMS sales-order inventory automation. Confirm an owned order with stocked lines, cancel it, then undo the cancellation. → Reservation is created, released on cancellation, and restored after undo; the order ends confirmed. Repe…
- [ ] 👤 #10841 feat(sales): focus the missing order lines alert — risk high · priority low · issues #10679 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10841#issuecomment-7638538909) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Submitting an empty sales order from either Create button scrolls the existing translated line-items alert into view and focuses it. A repeated rejection reveals the alert again. The form checks for missing lines before it sends the creati…
  - First step: P0 → On an ordinary create/edit CrudForm, trigger required-field and rejected-save errors; edit a field and retry. → Existing summary feedback remains usable, no unexpected focus jump during ordinary edits, and no duplicate mutation is sen…

**tooling / docs**

- [ ] 👤 #10355 fix(auth): bound staff login form parsing (10334) — risk high · priority high · issues #10334 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10355#issuecomment-7704094748) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-14-issue-10334-limit-login-body.md Status: in-progress
  - First step: P0 → In an isolated test environment, submit URL-encoded and multipart forms to POST /api/auth/login with declared size over16384 bytes. → Generic413 before authentication, no session/cookie.
- [ ] 👤 #10887 fix(resources): repair historical type references through an agent skill — risk high · priority high · issues #8498 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10887#issuecomment-7701653975) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds the opt-in om-repair-resource-type-references skill and a standalone script for historical resource references to missing, deleted, or out-of-scope types. Preview reports aggregate counts for one tenant and organization. Apply require…
  - First step: P0 → Seed live resources with missing, deleted, foreign-organization and foreign-tenant types; include valid, unassigned, soft-deleted and other-scope controls. Run the documented scoped preview. → Only invalid live references in the chose…
- [ ] #10725 fix(auth): improve accessibility of change-password fields — risk high · priority medium · issues #10723 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The Change Password page tells password managers which field holds the current password and which fields hold the new password. CrudForm passes those autocomplete values to the native password input and connects the existing requirements h…
  - First step: Package builds, generation, i18n sync and usage checks, typecheck, the full local test suite, and the production app build passed.
- [ ] 👤 #9681 fix(customers): preserve company drafts and contain narrow record actions — risk medium · priority medium · issues #7205 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9681#issuecomment-6914456924)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tracking plan: .ai/runs/2026-12-13-carry-pr-7255-qa-ac52f4cb.md Status: in-progress

**query_index**

- [ ] 👤 #11085 fix(queryindex): allow large customer documents (10957) — risk high · priority high · 🗄 migration · issues #10957 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Remove the whole JSONB document from six customer B-tree indexes. The existing indexes can reject valid writes when a stored document is too large for an index entry. The replacement keeps all six index names, key orders, and partial predi…
  - First step: Five offline query-index suites passed (233 tests), including the six-index contract, encrypted customer document handling, queries, and tenant scope.

**shared**

- [ ] #11820 fix(auth): bound work padding for historical password hashes — risk high · priority high · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Add bounded work padding for comparable historical Argon2id profiles. The shared hasher performs any padding within its existing admission slot and applies it to both matches and mismatches. This mitigation covers a subset of historical pr…
  - First step: Shared password hasher suite passed all 69 tests, including synthetic work-budget assertions and queue saturation.

**ui**

- [ ] #11866 fix(webhooks): protect sensitive response fields (7594) — risk high · priority high · issues #7594 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Fixes 7594.
  - First step: Local webhook tests passed, with 337 tests across 40 suites. Three opt-in suites were skipped by the default command.
- [ ] #9012 fix(ui): keep streamed AI chat content reachable — risk medium · priority medium · issues #7793 · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: AI assistant replies can grow wider than the dock while streaming, leaving text, cards, and approval actions clipped by the transcript. The message body now permits flex shrinking and word wrapping; the transcript permits horizontal scroll…
- [ ] #12540 fix(ui): prevent DataTable resize handle and ContextHelp horizontal overflow (12534) — risk low · priority low · issues #12534 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12540#issuecomment-7701799838)
  - Why: labelled qa-batch-check
  - What changed: Users opening /backend/entities/system (or other pages with ContextHelp or DataTable column resizing) on a 390px mobile viewport hit a 4px horizontal document overflow (scrollWidth=394). Two layout causes drove this:

**onboarding**

- [ ] #12048 fix(onboarding): preserve pending signup credentials — risk high · priority high · issues #10688 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: Keep the first pending self-service signup’s credentials and workspace details when another signup triggers a verification reminder for the same address. Expired requests can still be started again.
  - First step: Local onboarding workspace Jest suite passed all 211 tests.
- [ ] 👤 #12073 fix(onboarding): authorize verified status polling (10621) — risk high · priority low · issues #10621 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A verified redirect to the preparation page issues a one-hour, HTTP-only cookie scoped to the status endpoint. The status route verifies the signature and checks the tenant before looking up the exact onboarding request in the cookie. Veri…
  - First step: The onboarding unit suite passed 211 tests across 31 suites, including the verify-to-status handoff and synthetic denial cases. All 8 onboarding Playwright scenarios passed on a disposable app with the CI module flags and 12 GB build heap.…

**wms**

- [ ] 👤 #12103 fix(security): enforce tenant scope in warehouse and scheduler commands (10625) — risk high · priority high · issues #10625 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Warehouse and scheduler tenant-scoped commands use the platform tenant authorization guard. Authenticated staff without a tenant context receive a 403 for tenant-scoped operations. Scheduler operations for system jobs continue through the…
  - First step: Local WMS command suites passed, with 244 tests across 23 suites.
- [ ] #12395 fix(wms): enforce location lock ordering, child archive guard, and inactive-location UX — risk high · priority medium · issues #11902, #11903, #11985, #11989, #12066, #12067 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12395#issuecomment-7656307096) (1×P0)
  - Why: labelled qa-batch-check
  - What changed: Hardens WMS location concurrency, archive hierarchy integrity, CSV import preview validation, and inactive-location pickers in a single WMS-scoped PR based on main.
  - First step: P0 → Create a warehouse, parent location and child. Archive the parent, then archive the child and retry the parent. Race a second session's child creation / warehouse move against archive. → First archive returns translated locationhaschi…
- [ ] #12469 fix(wms): localize operational dashboard monthly trend labels (12468) — risk medium · priority low · issues #12468 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12469#issuecomment-7701108421) (1×P0)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Warehouse staff and admins using the WMS operational dashboard (/backend/wms) in non-English locales previously saw hardcoded English month names (Jan, Feb, …) on the monthly movement trends chart because loadOperationalDashboard.ts format…
  - First step: P0 → Two warehouses with different movements (including month-edge timestamps); switch All → A → B → A → All, compare chart tooltips with the API → All five views match the API bucket for bucket; empty months are zero with no bar; a moveme…

**auth**

- [ ] 👤 #12114 fix(auth): honor onboarding flag aliases during demo deactivation (11195) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Demo-account deactivation during tenant initialization now uses the same boolean parser as public self-service onboarding. Supported enabled values such as 1, yes, and on trigger the existing deactivation path whenever they enable public s…
  - First step: The focused Auth suite exercises all enabled spellings, disabled and unset values, custom demo addresses, and explicit retention. Before the fix, seven enabled aliases failed. With the fix, all 23 tests passed in the local runner.
- [ ] #12427 fix(auth): show service unavailability on failed staff sign-in (12416) — risk high · priority high · issues #12416 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The staff sign-in form shows the existing translated service-unavailable warning when the login request returns an HTTP 5xx response. The email and password fields stay unmarked, and the warning clears on retry. Credential rejection still…
  - First step: Local yarn generate and yarn workspace `@open-mercato/core` typecheck passed.
- [ ] #12490 fix(auth): respect tenant selection for staff password resets (12482) — risk high · priority high · issues #12482 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The staff login page carries the selected tenant into the password reset form. The reset endpoint accepts an optional tenantId and uses the existing tenant-scoped account lookup when it is supplied. An email-only request issues a reset onl…
  - First step: Nine focused Core auth Jest suites cover tenant propagation, both scoped account selections, ambiguous and missing matches, and existing reset behavior.
- [ ] 👤 #12280 feat(agentorchestrator): agent cockpit and trace explorer, exact run cost with a model price catalog, process goals and KPIs — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12280#issuecomment-7623116061) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Agent operators could not see what an agent run really costs, which model and price it used, or whether a process meets its goal. The trace view also did not show the model-call structure of a run. This PR adds three things to agentorchest…
  - First step: P0 → Two organizations (A and B). In A, open /backend/settings/model-pricing → discrepancies drawer, then accept one discrepancy and dismiss another → A sees its effective status on every tab (open, accepted, dismissed, outdated), with no…

**apps**

- [ ] 👤 #12212 fix(platform): harden scoped reads and state changes — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12212#issuecomment-7630714091) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Keep audit-log decryption detached from persisted records and apply established attachment owner policies consistently. Serialize staff credential issuance and redemption, run reset delivery after the response, and check origins on session…
  - First step: P0 → In a disposable account, issue overlapping reset requests, redeem sibling tokens, and resend an invitation concurrently. → Only one token remains usable; a successful reset revokes the sibling tokens and existing sessions. Reset HTTP…
- [ ] 👤 #12330 feat(kms): support rotating Vault token files — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12330#issuecomment-7628283125) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Support an optional Vault token file for implicit and explicit Vault configuration. Read the configured file for each authenticated Vault operation so external token rotation can take effect. An unreadable or invalid configured file fails…
  - First step: P0 → Give app, worker/scheduler and init CLI read access to a token-file directory mount. Start with a file-only configuration; exercise a normal encrypted record write/read and CLI preflight in each consuming process. → All consumers auth…
- [ ] 👤 #12351 fix(encryption): add dedicated lookup pepper deployment opt-in — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12351#issuecomment-7635368991) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Add an optional check for a dedicated lookup pepper in the shipped production full-app Compose preflight. Existing defaults are preserved. Reject missing, weak, or reused encryption-key material when the check is enabled. Document tenant a…
  - First step: P0 → In each shipped production Compose variant, use synthetic keys and set the flag true; try missing pepper, encryption-key reuse and a distinct strong pepper with a disposable dependent startup marker. → Missing/reused values reject wit…
- [ ] 👤 #12367 fix(encryption): bound cached Vault key lifetime — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12367#issuecomment-7645063718)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Add an optional shorter positive DEK cache lifetime for first-party Vault deployments. Preserve the original Vault deadline through the service cache and read-key lists. Document the configuration range, existing 15-minute default and depl…
- [ ] 👤 #12399 security(ci,preview,auth): isolate release and preview credentials and scope local dev login guidance (9109, 10606) — risk high · priority high · issues #9109, #10606 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12399#issuecomment-7656359107) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Combines the credential-isolation fixes for 9109 (release/publish workflow credentials) and 10606 (QA/preview bootstrap credentials and signing secrets), while preserving backward-compatible local developer startup (yarn setup, create-merc…
  - First step: P0 → Preview startup with missing/default credentials; persistent DATABASEURL with missing encryption keys; restart with retained keys and existing encrypted records → Unsafe configuration refuses startup without logging values; retained k…
- [ ] 👤 #9682 feat(attachments): owner-scoped reads for published files and the pay link logo route — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/9682#issuecomment-7083525336) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 7130
  - First step: P0 → Open a password-protected pay link in a fresh browser session, then unlock it with the test link's password. → The uploaded logo stays hidden until unlock.
- [ ] 👤 #12052 feat(auth): redesign the login screen and retire the demo popup — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12052#issuecomment-7682888316) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Follow-up to 12001. The login screen gets a new layout, and the global demo popup goes away.
  - First step: P0 → /login: sign in with correct and incorrect credentials; check Remember me on and off, MFA and tenant branding → Correct credentials enter the expected tenant; failures remain generic; Remember me and MFA retain their behavior.
- [ ] 👤 #12151 feat(access): inert record access extension seams for row and field access providers — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12151#issuecomment-7592212161)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Open Mercato decides which features a user has and which organizations they work in, but has no generic place where a module can say "this user may read only these rows of this entity, and only these fields of them". This PR adds that plac…
- [ ] 👤 #12207 feat(content,auth,directory): tenant legal documents and consent versioning (5423) — risk high · priority medium · 🗄 migration · issues #5423 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12207#issuecomment-7658513120) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Replaces hardcoded vendor legal prose and controller identity across content, onboarding, checkout, and create-app templates with tenant-scoped, versioned, immutable legal documents, scope-exact data-controller identity settings, and an ap…
  - First step: P0 → Tenant/org isolation: create narrow users in two tenants; directly request each other’s legal-document, consent-history and directory-setting IDs, including selected/all-org scope. → Wrong-scope and no-permission requests are refused…
- [ ] 👤 #12208 feat(brandingprofiles): per-tenant branding for backend, portal, and login shells (7317) — risk high · priority medium · 🗄 migration · issues #7317 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12208#issuecomment-7642592744) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the Enterprise brandingprofiles module and the minimal additive OSS tenantBrandingProvider DI seam specified in .ai/specs/enterprise/2026-11-13-per-tenant-branding.md (designed in 9436, tracking 7317). Multi-tenant deployments c…
  - First step: P0 → /backend/branding, profile API → Two different admins open the same profile. B changes a different field; A's stale save and keyboard retry both refuse with the standard conflict UI, retain A's draft and leave every stored field equal…
- [ ] 👤 #12220 feat(privacy): Enterprise privacy request intake, review inbox, portal, CLI, and MCP (12034) — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12220#issuecomment-7645951097) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the Enterprise Privacy Request Intake & Review module (packages/enterprise/src/modules/privacy/) and the strictly additive dataExitSubjectService DI contract seam (packages/enterprise/src/lib/data-exit-subject-contract.ts + pack…
  - First step: P0 → A restricted staff user lists/opens a case and attempts intake, verification and execution across its own, another organization and another tenant. → Only granted scoped operations succeed; foreign references return 404, missing grant…
- [ ] 👤 #12573 feat(communicationchannels, channel-imap, channel-gmail): ingest only selected IMAP folders / Gmail labels (11160) — risk high · priority medium · 🗄 migration · issues #11160 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12573#issuecomment-7708303255) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 11177 Closes 11160
  - First step: P0 → Call GET and PUT /api/communicationchannels/channels/:id/inbound-sources without authentication in English and Polish. Repeat with foreign-tenant/org IDs, another personal owner, restricted org ACL and disabled manage feature. → Local…

**core**

- [ ] 👤 #12250 fix(customers): enforce attachment owner read permissions — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Authorize downloads and previews through the existing read permissions for the owning customer person, company, or deal. Resolve active owners within the attachment's tenant and organization. Document the rollout and record the pending cor…
  - First step: Focused Customers attachment access and attachment access runner suites passed (42 tests).
- [ ] 👤 #12304 feat(dataexit): GDPR subject anonymization and permanent hard deletion — risk high · priority high · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12304#issuecomment-7651422628) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Adds GDPR Article 17 Subject Anonymization and Permanent Hard Deletion to Enterprise dataexit, paired with an extended shared `@open-mercato/shared`/modules/privacy contract and Wave 1 OSS erasure drivers. Previously, administrators could…
  - First step: P0 → Create a person and linked identity/attachment fixtures. At /backend/config/data-exit/subject, preview anonymization and permanent deletion, confirm the reviewed plan, then inspect the run. → Counts and selected roots match the confir…
- [ ] 👤 #12564 feat(promotions): reinstate usage when a cancelled order is revived, and cancel revivals that would exceed a limit — risk high · priority high · issues #8817 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12564#issuecomment-7709553052) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Since PR1b (12387) a cancelled or deleted order reverts its promotion and code usage, but reviving the order did not count that usage again: a revived order kept its code free and its budget released (RR5, release-blocking). Now, whenever…
  - First step: P0 → Register promotion and code usage for a fresh order, cancel it with PUT /api/sales/orders, then revive it to confirmed; repeat to onhold. → Reverted usage becomes active once, budget/code counts reconcile, and repeated lifecycle event…
- [ ] 👤 #9372 feat(catalog): carry forward Omnibus derogations and sales snapshots — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/9372#issuecomment-7574865663) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Supersedes 5192
  - First step: P0 → Configure an isolated EU channel and price history; exercise progressive, perishable exempt/last-price and new-arrival rules. → Exact same-row references, cutoff/liveness and configured window behavior match the fixture; no other orga…
- [ ] 👤 #9602 fix(shippingcarriers): preserve delivery during cancellation — risk high · priority medium · issues #7402 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: A shipment cancellation can wait on the carrier while a delivery webhook commits. Previously, cancellation then saved its stale shipment as cancelled and emitted a contradictory terminal event. Cancellation now reloads the scoped shipment…
  - First step: 18 shipping-carrier suites / 176 tests pass, including three tests using a disposable PostgreSQL container and the real webhook worker. They cover either terminal outcome winning and an in-progress row lock.
- [ ] 👤 #10682 fix(customers): speed up recent former-employee pages and verify employment-history isolation — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/10682#issuecomment-7703650293) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: CRM staff can select End employment on a company’s People tab, enter a departure date, and see the person under Former employees. Ending the primary association selects the next eligible active company. Relinking reactivates the same assoc…
  - First step: P0 → Create distinct tenant/organization users and linked people. Request another scope's company history and try ending another scope's link. → Generic 404; no foreign person, link, count or profile change. A company-only viewer cannot re…
- [ ] 👤 #12388 feat(customergroups): add credit account and ledger tables — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12388#issuecomment-7655402943) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: B2B credit terms need a per-customer credit account and an append-only ledger before any credit behaviour (CG3a and later) can land. This PR adds only the storage layer. It has no routes, commands, events or UI, so nothing at runtime chang…
  - First step: P0 → On an upgrade fixture containing an encrypted tenant scope and an encryption-disabled scope, apply the schema and both map backfills; write hold reason and ledger note. → Only enabled scopes receive maps, both fields store ciphertext…
- [ ] 👤 #10383 feat(customers): make the calendar window limit configurable — risk medium · priority medium · issues #8644 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10383#issuecomment-7087375946) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Calendar hosts can pass useCalendarItems(range, { maxItems: 2000 }) to include more candidates from busy windows. The option accepts a positive safe integer and defaults to 500 when omitted or invalid. Both cursor streams and the deduplica…
  - First step: P0 → Open a legacy event with null timezone/all-day, change only Location and save; then explicitly change scheduling controls. → First save preserves the scheduled instant and both null fields; explicit scheduling changes persist. Compare…
- [ ] #12322 fix(promotions): clarify error when multiple eligible currencies are selected — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12322#issuecomment-7625447884)
  - Why: QA approval is stale or its tested head is unverified
  - What changed: Operators saving a promotion rule tree (PUT /api/promotions/[id]/tree) with a currency-sensitive rule (ordervalue, rowtotal) or benefit (tiereddiscount, or fixed productdiscount/cartdiscount/buyxgety) while multiple eligible currencies are…
  - First step: P1 → Open /backend/promotions/[id] as admin, select 2 currencies (e.g. PLN, USD) in Settings → Eligible currencies, click Save promotion, then add an ordervalue rule or fixed-amount benefit in Rules & Benefits and click Save rules. → Error…

**customers**

- [ ] 👤 #12301 fix(customers): minimize audit snapshots for record updates (12268) — risk high · priority high · issues #12268 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Routine person and company updates now capture the customer fields and links needed for undo and redo. The update commands skip loading unrelated history, so routine edits omit interaction bodies, comments, activities, addresses and todos…
  - First step: 265 tests passed across 15 focused customer command suites. They cover snapshot minimization, update replay, legacy audit entries, and address restoration on delete. The Core package typecheck passed on the source patch after generating th…
- [ ] 👤 #10056 fix(customers): report the real task total and reach every page in the default task list (10055) — risk high · priority medium · issues #10055 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: In the default compatibility mode, GET /api/customers/interactions/tasks (the global Customer tasks list) took total/totalPages from a merged array capped per source at pagepageSize + pageSize rows, at most 2,000. The total was wrong from…
  - First step: Typecheck, eslint, core and shared jest, i18n checks, generate and builds pass; TC-CRM-098 and TC-CRM-6068 pass, and the bridge filter was also checked by hand on PostgreSQL.
- [ ] 👤 #10400 fix(calendar): restore staff in the event participant picker (6683) — risk high · priority medium · issues #6683 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10400#issuecomment-7653980582) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Calendar managers can search and select active staff in the event editor using customers.interactions.manage. The roster stays scoped to the active tenant and authorized organizations and retains existing role-based access. The picker show…
  - First step: P0 → Create a narrow calendar-manager role without customer role-management permissions; request the assignable staff roster in its granted organization and another organization. → Granted organization returns only permitted tenant staff;…
- [ ] 👤 #10495 fix(entities): allow scoped product relation options for catalog viewers (10485) — risk high · priority medium · issues #10485 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10495#issuecomment-7120756622) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes 10485. A person editor with catalog.products.view can resolve product relation labels without definition-management access. This keeps the narrow scope approved for the issue: only catalog:catalogproduct in a concrete selected organi…
  - First step: P0 → Create a narrow person-editor role with people view/manage and catalog-product view, without definitions access. Create own and other-organization products. Search and resolve saved/mixed IDs through /api/entities/relations/options; r…
- [ ] 👤 #10736 feat(customers): make company and person detail header avatars replaceable — risk high · priority medium · issues #6490 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10736#issuecomment-7638525838) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Apps can show a logo or contact photo in a customer detail header using a component override. The company and person pages pass the loaded customer overview and the heading’s display name to the override. A wrapper can render the original…
  - First step: P0 → Exercise an avatar override requiring a feature the current tenant-scoped actor lacks, and a replacement that throws. → Default avatar renders, the header remains usable, and record/scope access is unchanged.
- [ ] 👤 #12400 fix(ui,customers): skip unsaved-changes prompt on Cancel; localize invalid company id — risk high · priority medium · issues #6176 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes two issues reported in 6176 on Customers → Companies → Create:
  - First step: packages/ui/src/backend/tests/CrudForm.unsavedNavigation.test.tsx — new regression: explicit cancel link navigates without the unsaved-changes prompt. All 8 tests pass.
- [ ] 👤 #12405 fix(customers): forward injected CrudForm field values in TaskForm payload — risk high · priority medium · issues #10947 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: TaskForm's buildTaskSubmitPayload only extracted base task fields and cf custom fields, discarding any injected field values contributed by extension widgets. This caused the task form to advertise an extension seam that could not persist…
  - First step: TaskForm.submit.test.ts: 2 new tests for extra forwarding (10 total pass)
- [ ] #9451 fix(ui): carry forward confirmation dialogs and protect calendar drafts — risk high · priority low · steps: none written, see what changed
  - Why: labelled qa-batch-check
  - What changed: Supersedes 8535

**channel_gmail**

- [ ] 👤 #12345 fix(channel-gmail): skip unsent drafts during forward sync (12270) — risk high · priority high · issues #12270 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Exclude unsent Gmail drafts from forward synchronization before MIME normalization. Prefer the fetched message labels and keep advancing the forward cursor when drafts are skipped. The history feed, push delivery, and inbox listing fallbac…
  - First step: Local Gmail adapter suite passed all 71 tests. The new cases cover the history feed and the inbox listing fallback.

**agent_examples**

- [ ] 👤 #12398 feat(privacy): complete GDPR subject erasure Phases 3 & 4 (all-module coverage & closure) — risk high · priority high · [QA steps](https://github.com/open-mercato/open-mercato/pull/12398#issuecomment-7658959504) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Completes Phases 3 and 4 of the GDPR Subject Anonymization, Permanent Hard Deletion, and All-Module Privacy Coverage rollout (stacked on 12304, which delivered Wave 1 Phases 1–2):
  - First step: P0 → In GDPR subject requests (/backend/config/data-exit/), preview a staff user whose only customer-group attribution is assignedByUserId, including a nullable-organization membership belonging to another customer. Try strict deletion and…

**security**

- [ ] #12422 fix(security): prevent stale portal MFA challenges (12415) — risk high · priority high · issues #12415 · steps: PR description
  - Why: labelled qa-batch-check
  - What changed: The enterprise portal loads fresh MFA challenge state on each sign-in. The challenge endpoint adds an explicit private, no-store cache policy to its success and error responses. Both the challenge and enrolment pages bypass previously cach…
  - First step: Local Jest, four focused portal MFA suites. All 128 tests passed, including nine assertions that failed before the fix.

**entities**

- [ ] 👤 #12423 fix(entities): rotate organization-less audit rows (12417) — risk high · priority high · issues #12417 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12423#issuecomment-7700206161)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Tenant-wide and deployment-wide key rotation now recognize organization-less access-log rows covered by active maps for the same tenant. The fallback covers the three stock audit fields and refuses incompatible lookup-hash rules. Organizat…
  - First step: / Priority → Setup and action → Expected → Observed → Result

**attachments**

- [ ] 👤 #12445 fix(attachments): enforce owner permissions on record uploads (12327) — risk high · priority high · issues #12327 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Generic attachment uploads now require the existing manage permission for each Customers person, Customers company, or Sales order linked as the primary owner or an assignment. The route checks the selected tenant and organization, verifie…
  - First step: Local Core build and git diff --check passed.

**inbox_ops**

- [ ] 👤 #12504 fix(inboxops): isolate authenticated webhook quotas (10689) — risk high · priority high · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Custom webhook admission uses the existing trusted-proxy policy to separate clients before inbox settings are read. Once the signature is verified, each resolved inbox gets its own quota. The limiter keeps a hard cap on local state when th…
  - First step: The InboxOps webhook and limiter suites passed all 32 tests, including signed requests through the POST handler with shared, missing, and failing cache states. Scoped ESLint, Core typecheck, generation, and git diff --check passed. Indepen…

**ai_assistant**

- [ ] 👤 #12519 fix(security): remediate top 10 open security vulnerabilities across core, ai-assistant, checkout, onboarding, and enterprise — risk high · priority high · 🗄 migration · issues #5692, #9121, #10337, #10595, #10695, #10697, #11197, #11494, #11728 · steps: none written, see what changed
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Remediation batch addressing the 10 highest-priority actionable, unfixed, uncovered open security issues identified across open-mercato/open-mercato (covering both security-labeled and unlabeled security defects verified directly against o…

**Dockerfile**

- [ ] 👤 #12162 feat(guidedtours): add guided tours module with embedded protocol and onboarding tours — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12162#issuecomment-7591260741) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Open Mercato has no stable, contract-level way to point at a UI element: demos and onboarding scripts target CSS selectors that break on refactor, and production forbids framing. This PR adds the opt-in guidedtours module (new package `@op…
  - First step: P0 → Default env (all GUIDEDTOUR unset). Load any /backend page and inspect the response headers. → X-Frame-Options: SAMEORIGIN and frame-ancestors 'self' exactly as before. /api/guidedtours/config returns enabled: false. No tour UI appear…
- [ ] 👤 #12297 feat(enterprise): add Enterprise Kafka queue driver (Phase 1) — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12297#issuecomment-7651536166) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements Phase 1 of the Enterprise Kafka Provider specification by introducing two commercial Enterprise workspace packages: `@open-mercato/enterprise-kafka-kit` (shared broker/TLS/mTLS/SASL/OIDC/AWS MSK IAM auth, expectedClusterId clust…
  - First step: P0 → Provision an isolated Kafka route with the documented separate web, worker and operator ACLs. Exercise one retry and DLT redrive using the documented runtime/CLI APIs. → Worker can return retry work to the work topic; only the operato…
- [ ] 👤 #12305 feat(scheduler): add pluggable scheduler trigger providers, PostgreSQL timing, and superadmin trigger health — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12305#issuecomment-7643222413) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Implements the Scheduler Trigger Providers specification (.ai/specs/2026-12-07-scheduler-trigger-providers.md, merged via 11892):
  - First step: P0 → Exercise GET /api/scheduler/trigger-status as live installation superadmin, a fresh restricted staff actor, API-key actor, impersonated or downgraded/inactive actor. Submit direct requests even when UI is hidden. → Only a live authori…
- [ ] 👤 #12381 refactor(scheduler): align all scheduler providers to separate `@open-mercato/scheduler-provider-` npm packages — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12381#issuecomment-7651486050) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Follow-up to 12305 (spec 11892) to strictly uphold the repository's infrastructure providers package convention (packages/ -provider- , matching queue-provider-{local,bullmq}, cache-provider-, ocr-provider-, and search-token-provider-postg…
  - First step: P0 → In a disposable local-queue installation, select open-mercato/local, configure a short registration poll interval and batch size, create a due schedule, run mercato scheduler start, then send SIGTERM. → Exactly one active polling engi…
- [ ] 👤 #12393 feat(enterprise): distributed rate-limit provider contract and 5 Enterprise cloud adapters (AWS, GCP, Azure, Cloudflare, Vercel) — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12393#issuecomment-7653185190) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Enterprise deployments on AWS, GCP, Azure, Cloudflare, and Vercel can now opt into independently installable commercial rate-limit counter stores behind the v1 RateLimitStore contract (src/providers/rate-limit.ts + OMRATELIMITPROVIDER), wh…
  - First step: P0 → Leave OMRATELIMITPROVIDER unset (stock RATELIMITSTRATEGY=memory and redis). Hit a rate-limited auth endpoint (e.g. login) past its point limit, then verify a requireShared cart/promotion route when Redis is stopped. → Stock 429 with R…
- [ ] 👤 #12396 feat(enterprise): add native Vercel Firewall SDK rate-limit admission provider — risk high · priority medium · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Source doc: .ai/specs/enterprise/2026-12-12-enterprise-rate-limit-vercel-firewall.md Refs 12310 Refs 11890
  - First step: Builds: `@open-mercato/shared`, `@open-mercato/core`, `@open-mercato/cli`, `@open-mercato/enterprise-rate-limit-vercel-firewall`, yarn generate — PASS
- [ ] 👤 #12397 feat(kafka,events,scheduler): complete Enterprise Kafka Phases 2-4 and browser event transport seam — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12397#issuecomment-7658389941) (5×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Completes Phases 2, 3, and 4 of .ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md (following merged Phase 1 in 12297, Refs 12285) along with the vendor-neutral OSS browser event-transport host seam from .ai/specs/2026-12-07-cros…
  - First step: P0 → Persistent events with stock local/BullMQ and Kafka routes; retry and duplicate delivery → Persistent subscribers run through the selected durable path, preserve trusted tenant scope and remain idempotent.

**cart**

- [ ] 👤 #12309 fix(cart): serialize promotion writes and re-pricing on the cart advisory lock — risk high · priority medium · issues #11264 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12309#issuecomment-7627337269) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: cart.promotions.apply, cart.promotions.remove and cart.reprice used to read the cart status before their write transaction, outside the cart advisory lock. A concurrent cart.lock could therefore snapshot totals between that read and the wr…
  - First step: P0 → In a disposable tenant/store, create a priced basket and a code-gated gift promotion; apply through POST /api/cart/current/promotions, read current cart, then remove through DELETE /api/cart/current/promotions/:id. → Applied totals/gi…
- [ ] 👤 #12389 feat(cart): bounded lock TTL, idempotent extend and session-bound unlock and conversion for checkout — risk high · priority medium · 🗄 migration · [QA steps](https://github.com/open-mercato/open-mercato/pull/12389#issuecomment-7699857427) (4×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Checkout (CH4) needs a cart lock it can keep alive, renew safely and release only as its holder. This PR gives cart.lock a bounded TTL, an idempotent same-session extend and an extendOnly mode. It also persists the lock purpose, binds cart…
  - First step: P0 → Scoped basket: acquire with 60,000 ms and 86,400,000 ms TTL; try out-of-range TTL. → Valid lifetimes persist; invalid values return 400 invalidlockttlms without mutation.
- [ ] 👤 #12169 fix(cart): validate scope before recording basket activity (10481) — risk high · priority low · issues #10481 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Record basket activity and reactivate abandoned baskets inside the existing cart mutation transaction, after authorization and state checks. Recheck store and currency before merging, and refuse a retryable pricing conflict if the currency…
  - First step: Local cart command suites (153 tests)

**catalog**

- [ ] 👤 #12320 fix(catalog): support search query filtering on catalog prices list — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12320#issuecomment-7629101411) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Operators searching on /backend/catalog/prices (PricesDataTable.tsx) currently see every price rule regardless of the query because GET /api/catalog/prices never handled the search parameter (listSchema omitted it and buildFilters ignored…
  - First step: P0 → Two organizations with distinct price rules sharing a search term; open /backend/catalog/prices in each org and search the shared term + tenant-wide price-kind title → ✅ PASS → Org 1 saw total: 1 (Nordic Variant only, no Org 2 or Tena…

**promotions**

- [ ] 👤 #12387 feat(promotions): revert promotion and code usage when an order is cancelled or deleted — risk high · priority medium · issues #8426 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12387#issuecomment-7654098873) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Cancelling or deleting a sales order now reverts the order's promotion usage and code usage (SPEC-055 §Order Lifecycle Usage Subscribers, RB1–RB3):
  - First step: P0 → Create a promotion budget and a per-customer-limited code; record their usage against a new Sales order, then cancel the order through the Sales API. → The persistent handler marks both ledger rows reverted; budget and code quota beco…

**docker**

- [ ] 👤 #12438 fix(auth): skip unchanged role ACL sync on boot and parallelize multi-tenant sync (12435) — risk high · priority medium · issues #12435 · steps: PR description
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Multi-tenant deployments previously paid an unconditional O(T) startup penalty (~76–87 s at 403 tenants) on every container boot because docker/scripts/init-or-migrate.sh always ran yarn mercato auth sync-role-acls sequentially across all…
  - First step: yarn build:packages & yarn generate — PASS

**cli**

- [ ] 👤 #12542 feat(create-app): make Attachments optional in the Empty starter — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12542#issuecomment-7707450293) (2×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fresh create-mercato-app --preset empty scaffolds now omit attachments so the minimal starter boots without the Media navigation group or attachment routes. When attachments is disabled, the backend sidebar always renders the default Open…
  - First step: P0 → In an Empty scaffold with Attachments absent, call PUT /api/directory/organization-branding directly for an external URL, reset and aspect-ratio edit. Compare stored branding before/after. → Each write is 403 and stored logo/aspect ra…
- [ ] 👤 #12348 fix(cli): reorder and parallelize ephemeral test environment boot — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12348#issuecomment-7650280567)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Fixes cold-worktree yarn mercato test:ephemeral boot failures and cuts rebuild boot time by reordering and parallelizing startEphemeralEnvironment in packages/cli/src/lib/testing/integration.ts:
  - First step: 1 → Case 4a: Ctrl+C during Rebuilding packages after generation (TURBOFORCE=true, --force-rebuild). 3 runs, Ctrl+C at 5 s, 12 s and 30 s into the rebuild → No later step after SIGINT, exit 129, clean → After Received SIGINT… the only line…

**customer_groups**

- [ ] 👤 #12565 feat(customergroups): add the row-locked customer credit service with Money amounts and credit events — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12565#issuecomment-7709007462) (3×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: B2B buyers will be able to buy on account once checkout and the admin credit routes call this service. Today the credit tables from CG2a exist, but nothing reads or writes them. This PR adds the service that does: credit check, exposure re…
  - First step: P0 → Run the credit-service PostgreSQL suite with 20 callers and a pool of 20, both standalone and through the transaction factory. → A limit admitting three reservations admits exactly three; exposure and events reconcile.

**documents**

- [ ] 👤 #12260 fix(documents): confirm before unlinking related records — risk medium · priority medium · issues #12256 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12260#issuecomment-7652157297) (1×P0)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: Clicking Unlink in a document’s Related records panel removes the CRM link immediately, leaving no chance to cancel.
  - First step: P0 → Use a second editor to change the link version before confirming; retry from the conflict refresh. → A stale unlink surfaces the shared conflict state and preserves the relationship until refreshed; a reader has no Unlink control.

**create-app**

- [ ] 👤 #12547 feat(dev): one-click GitHub publish on the dev splash and a clearer ready title — risk medium · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12547#issuecomment-7707355430)
  - Why: merged while needs-human-qa had no human qa-approved verdict
  - What changed: The ready screen of the dev splash showed the GitHub step as a full-width form with three large fields and underlined links, left-aligned under centered buttons. It competed with the one thing the screen is for (signing in), stayed that wa…
  - First step: P2 → Start a fresh local-only project; wait for ready, inspect the destination, publish once with private selected. → Ready title/host render; preview matches the created private repository; one click sends one publish action.

**example**

- [ ] #12538 fix(example): contain phaseRows grid overflow on /backend/umes-handlers (12535) — risk low · priority low · issues #12535 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12538#issuecomment-7704260545)
  - Why: labelled qa-batch-check
  - What changed: On /backend/umes-handlers at a 390px mobile viewport, unbroken JSON strings rendered by print(...) expanded the phaseRows CSS Grid tracks horizontally beyond the viewport (scrollWidth=638, innerWidth=390).

## 🔍 Spot check (17)

**security**

- [ ] #10985 fix(security): guard sudo configuration writes against stale versions (10906) — risk high · priority high · issues #10906 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10985#issuecomment-7657147645) (3×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: Use the loaded sudo configuration version on both edit and delete. A stale request surfaces the standard record-conflict banner. Compare the expected version once while holding the scoped row lock through the write and commit. Capture audi…
  - First step: P0 → Create isolated tenant-scoped users, including one without security.sudo.manage and one in another tenant; request an existing config via /api/security/sudo/configs/:id and attempt PUT/DELETE. → Wrong-scope IDs remain non-enumerating…

**wms**

- [ ] #11913 fix(wms): scope Past Due counts to the lot organization and tenant (11898) — risk high · priority high · issues #11898 · [QA steps](https://github.com/open-mercato/open-mercato/pull/11913#issuecomment-7675875906)
  - Why: UI change with no recorded QA evidence
  - What changed: The WMS dashboard’s Past Due KPI and daily sparkline now count available stock only from balances in the same organization and tenant as the lot. The mocked dashboard loader test checks both SQL statements for both scope predicates and ret…
  - First step: / Priority → Route and action → Expected → Observed → Result / Evidence
- [ ] #12491 fix(wms): make inventory CSV imports safe to retry and accept semicolons — risk high · priority high · issues #10092, #10791, #10966 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Make WMS inventory CSV imports safe to retry and accept files with semicolon separators. Repeated row numbers fail before any inventory adjustment, including when a mutation guard rewrites the rows.
  - First step: Focused WMS Jest suites, real PostgreSQL concurrency and rollback regressions, core type checking, and changed-file ESLint.
- [ ] #10632 fix(wms): stop the putaway assignee suggestions from reloading in a loop — risk medium · priority medium · issues #10087 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Closes 10087
  - First step: New regression test in AssignPutawayTaskDialog.test.tsx: after suggestions load, the loadSuggestions identity stays the same and no extra renders happen. It fails without the fix and passes with it.
- [ ] #9751 fix(wms): show translated messages for putaway error codes (9742) — risk medium · priority low · issues #9742 · [QA steps](https://github.com/open-mercato/open-mercato/pull/9751#issuecomment-6947056725)
  - Why: UI change with no recorded QA evidence
  - What changed: Warehouse operators completing a putaway task saw raw API codes in the error toast, e.g. putawayquantityexceedstask when the confirmed quantity exceeds the task. raiseCrudError uses the response's error field as the message, and flashMutat…
  - First step: P1 → Enter Confirmed quantity 8 for the task of 6 → Complete putaway → Client-side validation from 10413 is unchanged: field error "Confirmed quantity cannot exceed the task quantity.", no request is sent.

**customers**

- [ ] #12401 fix(ui): DataTable bulk-select row checkboxes get per-row accessible names — risk high · priority medium · [QA steps](https://github.com/open-mercato/open-mercato/pull/12401#issuecomment-7661848812) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: Issue 12294: every bulk-selection checkbox in DataTable shared the same accessible name (Select row), so screen-reader users could not tell which record a checkbox selects.
  - First step: P0 → A narrow People viewer opens /backend/customers/people with a known fixture. → The fixture is visible and row selection/bulk mutation controls remain absent, as in TC-CRM-9349.
- [ ] #12257 fix(customers): gate Company People management actions — risk medium · priority medium · issues #12253 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12257#issuecomment-7652213381) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: A CRM reader can open a company and read its contacts, but the People panel also offers actions for creating, linking, and unlinking them.
  - First step: P0 → Open a company People tab as a reader, manager, and wildcard-granted manager using disposable linked contacts. → Reader can open permitted contacts/history but sees no Add/Link/Unlink/End employment; managers retain permitted controls…
- [ ] #12258 fix(customers): make Company detail read-only for viewers — risk medium · priority medium · issues #12254 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12258#issuecomment-7652178181) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: Company v2 renders edit controls to users granted only company view access. The enabled Delete company action leads to a confirmation before the API rejects the attempt.
  - First step: P0 → Open /backend/customers/companies-v2/ as a company viewer, manager, and manager denied record edit access; attempt save/delete directly. → Viewer sees read-only fields and no Save/Delete/Edit tags; record-denied manager cannot write;…

**entities**

- [ ] #10770 fix(ui): store numeric custom field rule params as numbers in the field editor (9367) — risk high · priority low · issues #9367 · [QA steps](https://github.com/open-mercato/open-mercato/pull/10770#issuecomment-7699076350)
  - Why: UI change with no recorded QA evidence
  - What changed: The custom field definition editor converted a validation rule parameter to a number only for lt/lte/gt/gte, so eq/ne on integer and float fields were stored as text ("5"), unlike the other numeric rules and unlike the same rule created th…
  - First step: P1 → As admin open Settings, user entities, any entity (/backend/entities/user/ ). Add an integer field, add a validation rule eq, type 5 as the parameter, save, reload the page. → The parameter shows 5. Creating a record with a value othe…
- [ ] #12408 fix(entities): show error state when custom entity records request fails — risk medium · priority medium · issues #11872 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The custom entity records list treated a failed records request (e.g. 503 or network error) as a successful empty result: the catch block only reset the raw data, total and totalPages, so users saw the normal empty state with no way to tel…
  - First step: yarn test src/modules/entities/backend/entities/user in packages/core — 6 suites / 32 tests passed, including the new failure-path test.

**integrations**

- [ ] #12152 fix(integrations): prevent edits while credentials reload (8085) — risk high · priority low · issues #8085 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The integration credential editor now keeps its controls read-only while a save refreshes the form. Operators can enter the next edit once the refreshed fields and credential version are back in place.
  - First step: The panel regression failed before the patch because the publishable key remained editable during the reload. It passes with the fix, including the password and re-enable checks.

**agent_orchestrator**

- [ ] #12365 fix(agent-orchestrator): gate Process Definitions write controls (12363) — risk medium · priority high · issues #12363 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: The Process Definitions list and detail pages use the scoped, wildcard-aware manage permission to show authoring controls. Staff with view access can still open definitions and read their status, triggers, and milestones. Run now continues…
  - First step: Local enterprise Jest passed 15 tests across the permission, milestone editor, and client/server boundary suites. The three read-only assertions failed against the original pages.
- [ ] #12295 fix(ui): let chip cells ellipsize inside truncated DataTable columns — risk medium · priority low · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Some DataTable lists cut text mid-character with no ellipsis. The Process definitions list (agent orchestrator) shows it most clearly: the trigger chips, the workflow chip in the Runs column and long event patterns are clipped.
  - First step: New packages/ui/src/backend/tests/TruncatedCell.test.tsx.

**messages**

- [ ] #12259 fix(messages): respect action permissions in message detail — risk medium · priority medium · issues #12255 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12259#issuecomment-7652167959) (1×P0)
  - Why: UI change with no recorded QA evidence
  - What changed: An internal-message recipient can legitimately open their message directly. The detail also offers conversation actions that require grants the recipient does not hold.
  - First step: P0 → Open /backend/messages/ with newly created direct-recipient roles: no message grants, messages.view only, messages.compose only and messages.. → All authorized recipients can read; compose, forwarding, draft edit and mailbox controls…

**ui**

- [ ] #12394 fix(ui): open combobox suggestions on click for autofocused fields (12043) — risk medium · priority medium · issues #12043 · [QA steps](https://github.com/open-mercato/open-mercato/pull/12394#issuecomment-7695146447)
  - Why: UI change with no recorded QA evidence
  - What changed: A CrudForm combobox that is the autofocused first field (the default in a dialog form) suppressed its mount-time focus open, so a later click — which fires no focus event — never opened the suggestion list. The list only opened after the u…
  - First step: P1 → Open a dialog or form whose first control is an autofocused ComboboxInput (for example a relation/lookup combobox with autoFocus). Verify suggestions do not pop open automatically on mount, then click directly into the already-focused…
- [ ] #11158 fix(ui): name chart series from categoryLabels so legends match tooltips — risk medium · priority low · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: LineChart and BarChart accept categoryLabels, but only the tooltip uses it (ChartTooltipContent, packages/ui/src/backend/charts/ChartUtils.tsx:115). LineChartImpl.tsx and BarChartImpl.tsx render / / with dataKey={category} and no name, so…
  - First step: npx jest src/backend/charts in packages/ui: 2 suites, 11 tests passed. With the two Impl files reverted, the 3 new cases fail.

**example**

- [ ] #10902 fix(example): guide Todo showcase organization selection (10871) — risk medium · priority low · issues #10871 · steps: PR description
  - Why: UI change with no recorded QA evidence
  - What changed: Saving a new Todo from the form extensions showcase with All organizations selected now displays the localized organization-required guidance. The English text matches the regular Create Todo form. The showcase checks the explicit selectio…
  - First step: Example module Jest passed all 569 tests. The new All organizations regression fails against current main and passes with this change.

<details><summary>✅ All PRs in the range (186)</summary>

**webhooks** (1)

- #7429 fix(webhooks): bound outbound webhook response body reads by the delivery timeout (7226) — by ahksammich · merged 2026-12-14 · CI + smoke only

**customer_accounts** (6)

- #9094 fix(customeraccounts): protect pending invitations from unauthorized portal reuse (9021) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12426 fix(customeraccounts): honor selected organization for role admin (12414) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12569 fix(customeraccounts): retire portal reset links after password changes — by kmrosiek · merged 2026-12-14 · Must test
- #11277 fix(customeraccounts): deliver signup and domain notifications (11193) — by haxiorz · merged 2026-12-12 · Must test
- #9226 fix(customers): clarify deal creation and portal invite access — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12570 fix(customeraccounts): show service-unavailable instead of invalid credentials when portal login is overloaded — by kmrosiek · merged 2026-12-14 · Must test

**ai-assistant** (2)

- #9095 fix(aiassistant): block model-supplied images in legacy chat (9020) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12292 feat: OSS prerequisites for external agent runtimes (tool channel, deferred INVOKEAGENT, phone call transcripts) — by pat-lewczuk · merged 2026-12-14 · Must test

**workflows** (3)

- #9525 fix(workflows): isolate code overrides by organization (9138) — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #10714 fix(workflows): reject invalid portal task IDs before lookup (10706) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only
- #12481 fix(workflows): resume condition waits and emit lifecycle events — by pkarw · merged 2026-12-14 · CI + smoke only

**agent_orchestrator** (6)

- #9581 fix(agentorchestrator): bound evaluation regex matching (9160) — by haxiorz · merged 2026-12-14 · Must test
- #12347 fix(agent-orchestrator): preserve event job command container — by open-mercato-maintenance · merged 2026-12-12 · Covered by human QA
- #12312 docs(agentorchestrator): allow stacked migrations and clarify compatibility before GA — by kmrosiek · merged 2026-12-14 · CI + smoke only
- #12365 fix(agent-orchestrator): gate Process Definitions write controls (12363) — by open-mercato-maintenance · merged 2026-12-13 · Spot check
- #12583 fix(agentorchestrator): honor rubric model override in LLM judge (12582) — by kmrosiek · merged 2026-12-14 · Covered by automatic QA
- #12295 fix(ui): let chip cells ellipsize inside truncated DataTable columns — by pat-lewczuk · merged 2026-12-14 · Spot check

**checkout** (4)

- #9809 fix(notifications): isolate tenant delivery settings and link origins (9136) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #9968 fix(checkout): reserve retired pay-link slugs with indexable record IDs (9115) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12311 fix(checkout): redeliver gateway payment events when the transaction update fails — by adeptofvoltron · merged 2026-12-11 · CI + smoke only
- #9026 fix(checkout): keep translated required labels within responsive controls — by open-mercato-maintenance · merged 2026-12-14 · Must test

**record_locks** (1)

- #10117 fix(recordlocks): scope settings to the tenant (3889) — by pkarw · merged 2026-12-14 · Must test

**customers** (14)

- #10250 fix(customers): enforce related view permissions on deals (9447) — by haxiorz · merged 2026-12-11 · CI + smoke only
- #12029 fix(customers): validate organization ownership before writes — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #12301 fix(customers): minimize audit snapshots for record updates (12268) — by open-mercato-maintenance · merged 2026-12-13 · Must test
- #12318 fix(customers): remove visibility from activity scheduling (12279) — by open-mercato-maintenance · merged 2026-12-12 · Covered by automatic QA
- #10056 fix(customers): report the real task total and reach every page in the default task list (10055) — by ahksammich · merged 2026-12-14 · Must test
- #10400 fix(calendar): restore staff in the event participant picker (6683) — by haxiorz · merged 2026-12-12 · Must test
- #10495 fix(entities): allow scoped product relation options for catalog viewers (10485) — by pkarw · merged 2026-12-14 · Must test
- #10736 feat(customers): make company and person detail header avatars replaceable — by haxiorz · merged 2026-12-11 · Must test
- #12400 fix(ui,customers): skip unsaved-changes prompt on Cancel; localize invalid company id — by pkarw · merged 2026-12-14 · Must test
- #12401 fix(ui): DataTable bulk-select row checkboxes get per-row accessible names — by pkarw · merged 2026-12-14 · Spot check
- #12405 fix(customers): forward injected CrudForm field values in TaskForm payload — by pkarw · merged 2026-12-14 · Must test
- #9451 fix(ui): carry forward confirmation dialogs and protect calendar drafts — by pkarw · merged 2026-12-12 · Must test
- #12257 fix(customers): gate Company People management actions — by haxiorz · merged 2026-12-14 · Spot check
- #12258 fix(customers): make Company detail read-only for viewers — by haxiorz · merged 2026-12-14 · Spot check

**sales** (7)

- #10267 fix(sales): verify credit memo staleness under row lock on update undo (10237) — by haxiorz · merged 2026-12-11 · Must test
- #12403 fix(sales): give tax-rate CrudForm entityId and re-add customer-group picker — by pkarw · merged 2026-12-14 · Must test
- #9482 fix(sales): persist the invoice order relation instead of a nonexistent orderId scalar — by haxiorz · merged 2026-12-13 · CI + smoke only
- #9529 fix(sales): avoid duplicate adjustment list refreshes — by open-mercato-maintenance · merged 2026-12-13 · Must test
- #12110 fix(sales): validate organization ownership before initializing document numbers (10686) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12307 feat(sales): emit order lifecycle events durably on undo, delete and revival — by adeptofvoltron · merged 2026-12-11 · Must test
- #10841 feat(sales): focus the missing order lines alert — by haxiorz · merged 2026-12-11 · Must test

**tooling / docs** (23)

- #10355 fix(auth): bound staff login form parsing (10334) — by pkarw · merged 2026-12-14 · Must test
- #10887 fix(resources): repair historical type references through an agent skill — by pkarw · merged 2026-12-14 · Must test
- #11634 fix(ci): derive required job scope before restoring dependencies — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #10725 fix(auth): improve accessibility of change-password fields — by pkarw · merged 2026-12-14 · Must test
- #9681 fix(customers): preserve company drafts and contain narrow record actions — by pkarw · merged 2026-12-14 · Must test
- #12411 test(ci): fix TC-CRM-8989 timing out when it runs first in its shard — by kmrosiek · merged 2026-12-12 · CI + smoke only
- #12512 test(auth): align login tests with service-unavailable feedback — by patzick · merged 2026-12-14 · CI + smoke only
- #12594 fix(docs): sync lessons catalog count with 208 entries — by patzick · merged 2026-12-14 · CI + smoke only
- #11176 docs(specs): propose channel inbound sources for IMAP folders and Gmail labels (11160) — by mikolajbogusz-they · merged 2026-12-14 · CI + smoke only
- #11924 docs(spec): optional database read replicas (DATABASEREADURL) — by pat-lewczuk · merged 2026-12-14 · CI + smoke only
- #11925 docs(spec): optional global Redis key prefix (REDISKEYPREFIX) — by pat-lewczuk · merged 2026-12-14 · CI + smoke only
- #12199 docs(specs): ElevenLabs voice agents integration + agent orchestrator external runtime — by pat-lewczuk · merged 2026-12-14 · CI + smoke only
- #12310 docs(specs): Enterprise distributed rate-limit providers (AWS, GCP, Azure, Cloudflare, Vercel) — by pkarw · merged 2026-12-12 · CI + smoke only
- #12541 docs(specs): make Attachments optional in the Empty starter — by pkarw · merged 2026-12-14 · CI + smoke only
- #9758 test(api-keys): delete keys created by TC-ADMIN-001 — by haxiorz · merged 2026-12-14 · CI + smoke only
- #11930 test(query): cover encrypted sort candidate scans on PostgreSQL — by haxiorz · merged 2026-12-11 · CI + smoke only
- #12344 test(agentorchestrator): cover provider byte-cap preview (12241) — by open-mercato-maintenance · merged 2026-12-12 · CI + smoke only
- #12361 test(customers): measure advanced-filter request SQL (12231) — by open-mercato-maintenance · merged 2026-12-12 · CI + smoke only
- #12382 docs(search): explain encrypted aggregate fallback (5712) — by open-mercato-maintenance · merged 2026-12-14 · Covered by automatic QA
- #12424 test(customeraccounts): wait for portal redirect before navigating in invite specs — by patzick · merged 2026-12-14 · CI + smoke only
- #12436 docs(telemetry): document measured OTLP runtime overhead (12354) — by kmrosiek · merged 2026-12-13 · CI + smoke only
- #12515 docs(sales): clarify order totals for pending payments — by open-mercato-maintenance · merged 2026-12-14 · Covered by automatic QA
- #12572 test(sales): cover sequence initialization for unknown, foreign and deleted organizations — by kmrosiek · merged 2026-12-14 · CI + smoke only

**security** (4)

- #10833 security(mfa): deny login when policy excludes all enrolled factors — by pkarw · merged 2026-12-12 · Covered by automatic QA
- #10985 fix(security): guard sudo configuration writes against stale versions (10906) — by pkarw · merged 2026-12-12 · Spot check
- #11595 fix(security): validate MFA challenge identifiers (11564) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only
- #12422 fix(security): prevent stale portal MFA challenges (12415) — by open-mercato-maintenance · merged 2026-12-14 · Must test

**query_index** (1)

- #11085 fix(queryindex): allow large customer documents (10957) — by open-mercato-maintenance · merged 2026-12-14 · Must test

**auth** (6)

- #11468 fix(auth): deny namespaced non-user subjects without querying the database — by marcinwadon · merged 2026-12-14 · CI + smoke only
- #12114 fix(auth): honor onboarding flag aliases during demo deactivation (11195) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12266 fix(auth): retire reset links after Core password changes (12265) — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #12427 fix(auth): show service unavailability on failed staff sign-in (12416) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12490 fix(auth): respect tenant selection for staff password resets (12482) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12280 feat(agentorchestrator): agent cockpit and trace explorer, exact run cost with a model price catalog, process goals and KPIs — by pat-lewczuk · merged 2026-12-14 · Must test

**shared** (7)

- #11820 fix(auth): bound work padding for historical password hashes — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12370 fix(ai): preserve API-key identity in internal tool requests (11406) — by open-mercato-maintenance · merged 2026-12-13 · Covered by automatic QA
- #11157 fix(shared): parse the CRUD list query once unless an interceptor rewrote it — by duldul · merged 2026-12-14 · CI + smoke only
- #12404 fix(telemetry): eliminate per-row encryption metric and OTLP PII regex hot-path overhead (12402) — by kmrosiek · merged 2026-12-12 · CI + smoke only
- #12409 fix(shared): centralize bounded response reads (7597) — by open-mercato-maintenance · merged 2026-12-14 · Covered by automatic QA
- #12339 fix(umes): measure and report enricher failures/timeouts, add spans, and clear timers (12334) — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #12489 docs(search): clarify token-index field exclusions (12473) — by open-mercato-maintenance · merged 2026-12-14 · Covered by automatic QA

**ui** (5)

- #11866 fix(webhooks): protect sensitive response fields (7594) — by open-mercato-maintenance · merged 2026-12-13 · Must test
- #9012 fix(ui): keep streamed AI chat content reachable — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12394 fix(ui): open combobox suggestions on click for autofocused fields (12043) — by pkarw · merged 2026-12-14 · Spot check
- #11158 fix(ui): name chart series from categoryLabels so legends match tooltips — by duldul · merged 2026-12-11 · Spot check
- #12540 fix(ui): prevent DataTable resize handle and ContextHelp horizontal overflow (12534) — by kmrosiek · merged 2026-12-14 · Must test

**wms** (13)

- #11913 fix(wms): scope Past Due counts to the lot organization and tenant (11898) — by open-mercato-maintenance · merged 2026-12-13 · Spot check
- #12103 fix(security): enforce tenant scope in warehouse and scheduler commands (10625) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12488 fix(wms): scope inventory lookups to tenant and organization — by kmrosiek · merged 2026-12-14 · CI + smoke only
- #12491 fix(wms): make inventory CSV imports safe to retry and accept semicolons — by pkarw · merged 2026-12-14 · Spot check
- #11473 fix(wms): show warehouse expiry cards beyond the first 100 tenant lots (11338) — by ahksammich · merged 2026-12-13 · CI + smoke only
- #12308 fix(wms): replay a raced reservation insert from a savepoint instead of failing — by adeptofvoltron · merged 2026-12-11 · CI + smoke only
- #12395 fix(wms): enforce location lock ordering, child archive guard, and inactive-location UX — by pkarw · merged 2026-12-12 · Must test
- #10632 fix(wms): stop the putaway assignee suggestions from reloading in a loop — by rafaldev4you · merged 2026-12-14 · Spot check
- #11078 fix(wms): show location codes in the putaway queue for users without catalog access (10083) — by ahksammich · merged 2026-12-14 · Covered by automatic QA
- #12548 fix(wms): bucket operational dashboard trends and sparklines in UTC (12546) — by kmrosiek · merged 2026-12-14 · Covered by automatic QA
- #12577 fix(wms): stop optional catalog variant label lookup from flashing access denied (11551) — by kmrosiek · merged 2026-12-14 · Covered by automatic QA
- #9751 fix(wms): show translated messages for putaway error codes (9742) — by rafaldev4you · merged 2026-12-14 · Spot check
- #12469 fix(wms): localize operational dashboard monthly trend labels (12468) — by kmrosiek · merged 2026-12-14 · Must test

**sso** (1)

- #12026 fix(sso): block self-service email changes into SSO-claimed domains (12017) — by haxiorz · merged 2026-12-12 · CI + smoke only

**onboarding** (2)

- #12048 fix(onboarding): preserve pending signup credentials — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12073 fix(onboarding): authorize verified status polling (10621) — by open-mercato-maintenance · merged 2026-12-14 · Must test

**apps** (13)

- #12212 fix(platform): harden scoped reads and state changes — by pkarw · merged 2026-12-11 · Must test
- #12330 feat(kms): support rotating Vault token files — by pkarw · merged 2026-12-11 · Must test
- #12351 fix(encryption): add dedicated lookup pepper deployment opt-in — by pkarw · merged 2026-12-11 · Must test
- #12367 fix(encryption): bound cached Vault key lifetime — by pkarw · merged 2026-12-12 · Must test
- #12399 security(ci,preview,auth): isolate release and preview credentials and scope local dev login guidance (9109, 10606) — by pkarw · merged 2026-12-12 · Must test
- #9682 feat(attachments): owner-scoped reads for published files and the pay link logo route — by haxiorz · merged 2026-12-14 · Must test
- #12052 feat(auth): redesign the login screen and retire the demo popup — by zielivia · merged 2026-12-14 · Must test
- #12151 feat(access): inert record access extension seams for row and field access providers — by pat-lewczuk · merged 2026-12-12 · Must test
- #12207 feat(content,auth,directory): tenant legal documents and consent versioning (5423) — by pkarw · merged 2026-12-12 · Must test
- #12208 feat(brandingprofiles): per-tenant branding for backend, portal, and login shells (7317) — by pkarw · merged 2026-12-12 · Must test
- #12220 feat(privacy): Enterprise privacy request intake, review inbox, portal, CLI, and MCP (12034) — by pkarw · merged 2026-12-12 · Must test
- #12573 feat(communicationchannels, channel-imap, channel-gmail): ingest only selected IMAP folders / Gmail labels (11160) — by pkarw · merged 2026-12-14 · Must test
- #12341 fix(api): report and record HTTP duration on pre-handler dispatcher exceptions (12332) — by kmrosiek · merged 2026-12-11 · CI + smoke only

**core** (11)

- #12250 fix(customers): enforce attachment owner read permissions — by pkarw · merged 2026-12-11 · Must test
- #12304 feat(dataexit): GDPR subject anonymization and permanent hard deletion — by pkarw · merged 2026-12-12 · Must test
- #12564 feat(promotions): reinstate usage when a cancelled order is revived, and cancel revivals that would exceed a limit — by adeptofvoltron · merged 2026-12-14 · Must test
- #9372 feat(catalog): carry forward Omnibus derogations and sales snapshots — by haxiorz · merged 2026-12-12 · Must test
- #9602 fix(shippingcarriers): preserve delivery during cancellation — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #10682 fix(customers): speed up recent former-employee pages and verify employment-history isolation — by haxiorz · merged 2026-12-14 · Must test
- #12342 fix(queue): defer shared Redis/PG shutdown until worker jobs drain (12336) — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #12388 feat(customergroups): add credit account and ledger tables — by adeptofvoltron · merged 2026-12-12 · Must test
- #10383 feat(customers): make the calendar window limit configurable — by haxiorz · merged 2026-12-11 · Must test
- #11864 fix(checkout): stabilize 18-decimal currency fixtures — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #12322 fix(promotions): clarify error when multiple eligible currencies are selected — by kmrosiek · merged 2026-12-11 · Must test

**channel_gmail** (1)

- #12345 fix(channel-gmail): skip unsent drafts during forward sync (12270) — by open-mercato-maintenance · merged 2026-12-13 · Must test

**staff** (3)

- #12346 fix(staff): scope personal leave requests to the signed-in member (12273) — by open-mercato-maintenance · merged 2026-12-12 · Covered by automatic QA
- #11004 fix(staff): apply the time-entry advanced filter once — by pcbeingused33 · merged 2026-12-14 · CI + smoke only
- #11863 fix(staff): distinguish API keys from timesheet staff identities (11590) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only

**progress** (1)

- #12350 fix(progress): scope top-bar jobs to the signed-in user — by pkarw · merged 2026-12-11 · CI + smoke only

**agent_examples** (1)

- #12398 feat(privacy): complete GDPR subject erasure Phases 3 & 4 (all-module coverage & closure) — by pkarw · merged 2026-12-13 · Must test

**entities** (4)

- #12423 fix(entities): rotate organization-less audit rows (12417) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #12544 fix(entities): rotate tenant tables without an organization column (12543) — by kmrosiek · merged 2026-12-14 · CI + smoke only
- #10770 fix(ui): store numeric custom field rule params as numbers in the field editor (9367) — by zielivia · merged 2026-12-14 · Spot check
- #12408 fix(entities): show error state when custom entity records request fails — by pkarw · merged 2026-12-14 · Spot check

**attachments** (3)

- #12445 fix(attachments): enforce owner permissions on record uploads (12327) — by open-mercato-maintenance · merged 2026-12-13 · Must test
- #12319 fix(attachments): accept domain-named PDFs (12267) — by open-mercato-maintenance · merged 2026-12-14 · Covered by human QA
- #12358 feat(attachments): declare ACL feature dependencies — by open-mercato-maintenance · merged 2026-12-12 · Covered by automatic QA

**inbox_ops** (2)

- #12504 fix(inboxops): isolate authenticated webhook quotas (10689) — by open-mercato-maintenance · merged 2026-12-14 · Must test
- #10873 fix(inboxops): limit log-only email reads to operational fields (4132) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only

**ai_assistant** (1)

- #12519 fix(security): remediate top 10 open security vulnerabilities across core, ai-assistant, checkout, onboarding, and enterprise — by pkarw · merged 2026-12-14 · Must test

**communication_channels** (1)

- #10314 fix(communicationchannels): preserve newer assignments on redo (9045) — by haxiorz · merged 2026-12-11 · CI + smoke only

**example** (3)

- #10660 fix(example): restrict QA event capture to integration tests (3862) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only
- #10902 fix(example): guide Todo showcase organization selection (10871) — by pkarw · merged 2026-12-14 · Spot check
- #12538 fix(example): contain phaseRows grid overflow on /backend/umes-handlers (12535) — by kmrosiek · merged 2026-12-14 · Must test

**Dockerfile** (8)

- #10729 feat(ui): business blocks, spacing standard and component showcase — by zielivia · merged 2026-12-14 · Covered by human QA
- #12162 feat(guidedtours): add guided tours module with embedded protocol and onboarding tours — by pat-lewczuk · merged 2026-12-14 · Must test
- #12297 feat(enterprise): add Enterprise Kafka queue driver (Phase 1) — by pkarw · merged 2026-12-12 · Must test
- #12305 feat(scheduler): add pluggable scheduler trigger providers, PostgreSQL timing, and superadmin trigger health — by pkarw · merged 2026-12-12 · Must test
- #12381 refactor(scheduler): align all scheduler providers to separate `@open-mercato/scheduler-provider-` npm packages — by pkarw · merged 2026-12-12 · Must test
- #12393 feat(enterprise): distributed rate-limit provider contract and 5 Enterprise cloud adapters (AWS, GCP, Azure, Cloudflare, Vercel) — by pkarw · merged 2026-12-14 · Must test
- #12396 feat(enterprise): add native Vercel Firewall SDK rate-limit admission provider — by pkarw · merged 2026-12-14 · Must test
- #12397 feat(kafka,events,scheduler): complete Enterprise Kafka Phases 2-4 and browser event transport seam — by pkarw · merged 2026-12-14 · Must test

**eudr** (1)

- #10761 fix(eudr): revalidate update undos (9132) — by open-mercato-maintenance · merged 2026-12-13 · CI + smoke only

**search-token-provider-postgres** (1)

- #11932 perf(search): page single-token results without aggregate ranking — by haxiorz · merged 2026-12-11 · CI + smoke only

**cart** (3)

- #12309 fix(cart): serialize promotion writes and re-pricing on the cart advisory lock — by adeptofvoltron · merged 2026-12-11 · Must test
- #12389 feat(cart): bounded lock TTL, idempotent extend and session-bound unlock and conversion for checkout — by adeptofvoltron · merged 2026-12-14 · Must test
- #12169 fix(cart): validate scope before recording basket activity (10481) — by open-mercato-maintenance · merged 2026-12-13 · Must test

**catalog** (1)

- #12320 fix(catalog): support search query filtering on catalog prices list — by kmrosiek · merged 2026-12-11 · Must test

**encryption_keys** (1)

- #12338 feat(telemetry): report om.db.pool. saturation for secondary pools and read replicas (12333) — by kmrosiek · merged 2026-12-11 · CI + smoke only

**promotions** (1)

- #12387 feat(promotions): revert promotion and code usage when an order is cancelled or deleted — by adeptofvoltron · merged 2026-12-12 · Must test

**docker** (1)

- #12438 fix(auth): skip unchanged role ACL sync on boot and parallelize multi-tenant sync (12435) — by kmrosiek · merged 2026-12-13 · Must test

**cli** (5)

- #12542 feat(create-app): make Attachments optional in the Empty starter — by pkarw · merged 2026-12-14 · Must test
- #12471 fix(cli): bound startup lock retries (12467) — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #12348 fix(cli): reorder and parallelize ephemeral test environment boot — by kmrosiek · merged 2026-12-12 · Must test
- #12349 feat(cli): add detached mode and stop command for ephemeral test environment — by kmrosiek · merged 2026-12-12 · CI + smoke only
- #12383 fix(cli): guide standalone superadmin configuration (12371) — by open-mercato-maintenance · merged 2026-12-12 · Covered by automatic QA

**customer_groups** (1)

- #12565 feat(customergroups): add the row-locked customer credit service with Money amounts and credit events — by adeptofvoltron · merged 2026-12-14 · Must test

**integrations** (1)

- #12152 fix(integrations): prevent edits while credentials reload (8085) — by open-mercato-maintenance · merged 2026-12-14 · Spot check

**audit_logs** (1)

- #12357 feat(auditlogs): declare ACL feature dependencies — by open-mercato-maintenance · merged 2026-12-12 · Covered by automatic QA

**enterprise** (1)

- #12407 fix(ci): green main — classify customer credit tables and update staff notification test mock — by kmrosiek · merged 2026-12-12 · CI + smoke only

**messages** (1)

- #12259 fix(messages): respect action permissions in message detail — by haxiorz · merged 2026-12-14 · Spot check

**documents** (1)

- #12260 fix(documents): confirm before unlinking related records — by haxiorz · merged 2026-12-14 · Must test

**telemetry** (3)

- #12355 fix(telemetry): collapse $N placeholder lists in sanitizeSqlStatement (12353) — by kmrosiek · merged 2026-12-11 · CI + smoke only
- #12406 fix(telemetry): cut pg instrumentation overhead under OTLP — by kmrosiek · merged 2026-12-12 · CI + smoke only
- #12340 fix(telemetry): redact exception events and status messages on all exported spans (12331) — by kmrosiek · merged 2026-12-11 · CI + smoke only

**create-app** (1)

- #12547 feat(dev): one-click GitHub publish on the dev splash and a clearer ready title — by zielivia · merged 2026-12-14 · Must test

**queue-provider-bullmq** (1)

- #12337 feat(queue): emit per-queue om.queue.job.exhausted counter (12335) — by kmrosiek · merged 2026-12-11 · CI + smoke only

**package.json** (2)

- #11835 fix(deps): patch websocket-driver advisories — by open-mercato-maintenance · merged 2026-12-14 · CI + smoke only
- #5867 feat(scripts): warn before AGENTS.md limits and guard module coverage — by pat-lewczuk · merged 2026-12-14 · CI + smoke only

**forms** (1)

- #12385 fix(forms): downgrade non-inline-safe attachment MIME types on staff download — by pkarw · merged 2026-12-12 · CI + smoke only

- (no PR found) 148039cd1e fix(deps): bump dompurify to 3.5.1 and websocket-driver to 0.8.3 — stabilizer commit on stabilize/qa-2026-12-11 after its QA head 0aaebe6351; reached main inside the 12343 squash, never QA-tested (CI + smoke only)
- Excluded #12343: earlier batch; its PRs were tested in batch 2026-12-11 (STABLE verdict at QA head 0aaebe6351)

</details>

## 🚀 Lifecycle

- **One QA pass** on this batch. Blockers become issues and a comment here mentioning @patzick.
- **Fix forward:** only the stabilizer pushes fix commits onto `stabilize/qa-2026-12-14`. No PR — source or fix — is ever merged into this branch.
- **Green tag:** after a STABLE verdict on a head with a green full suite, tag that head `green/2026-12-14` and push the tag. Never skip it: the next batch's range starts there.
- **Merge back** into `main` with a merge commit only, pinned to the tagged head (after a merge-back conflict: to the resolved head once its full suite is green). Never squash, never rebase.
