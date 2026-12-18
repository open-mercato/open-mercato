# Notify — 2026-12-18-r5-cg8-approval-notifications

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T18:54:50Z — run started
- Brief: step CG8 of the eComm Release 5 re-landing plan — in-app approval.requested notification for merchant deciders, e-mails to buyer deciders and the requester, per-recipient delivery ledger, per-tenant switch. Fixes #8424.
- External skill URLs: none
- Claim run id: cf846f00-395e-4a8a-b3c0-e4613cd5c9c9
- Prerequisites verified on origin/main `76f8fbf1c3`: CG6 #12745 (events with portalBroadcast, CustomerPurchaseApproval amount_gross_ MoneyColumns, ApprovalEventPayload amountGross MoneySnapshot, buildApprovalEvent, getApproval, MAX_PORTAL_APPROVAL_RECIPIENTS, PORTAL_APPROVAL_DECIDE_FEATURE, CUSTOMER_USERS_TABLE), CG7 #12974 (approval ACL features, decide routes), #13000 (creditReinstatementRefusedNotification, notifyCreditReinstatementRefused), shared sendEmail, urlForCustomerOrg, restoreMoney/moneySnapshotSchema, isUniqueViolation, reportTelemetryError, resolveTenantEncryptionService.
- Owner answers (2026-12-18, RL-46/RL-47): D-CG8-1 = C (platform locale + tenant key customer_groups.approval_email_locale), D-CG8-2 = A (ledger in customer_groups.purchase_approvals, deleted on erasure), D-CG8-3 = A (one pending re-read gates e-mails and staff notification).
- Decision: spec wins over the card (R4); differences 1–16 logged in PLAN.md. Every Step runs inline (one module, tightly coupled files).
- notification-delivery.mdx on main already has the customer_groups table with credit.reinstatement_refused and the count at 97 (AV2b #13108 merged); bot PR #13081 still open. CG8 adds one row → 98 (recount at the gate).
- Test id TC-CGRP-038 verified free on origin/main and on CG4's branch (037).

## 2026-12-18T19:10:00Z — draft PR opened and claimed
- PR #13165 opened as draft; claimed with assignee + in-progress + claim comment (run id cf846f00-395e-4a8a-b3c0-e4613cd5c9c9).

## 2026-12-18T19:07:31Z — checkpoint 1
- Steps 1.1–1.5 done; targeted validation green (checkpoint-1-checks.md).
- Decision: `customers` not added to optionalRequires yet; module-coupling will be re-run after Step 2.1 adds the guarded link.
