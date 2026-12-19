# Notify — 2026-12-19-r5-sa4d-order-create-undo-lifecycle

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T15:40:00Z — run started
- Brief: SA4d — create/convert undo emits sales.order.deleted and clears the index; create redo emits sales.order.revived; plus #13306, #13307, #13308 (owner addendum).
- External skill URLs: none
- Prerequisites on origin/main 48868b828d: SA2a emitOrderDeletedEvent (one call, deleteOrderCommand L8430); #12644 restoredFromDeletion (undoOrderGraph only); SA4b markDocumentCreationKeysRemoved in create undo, readDocumentCreateReplay in redo; SA4c applyOrderStatusTransitionState / notifyStaffOfCreatedOrder; consumer subscribers present. No atomicReplay in sales/commands/documents.ts.
- No PR fixing #13306/#13307/#13308 found (gh pr list search, 2026-12-19).

## 2026-12-19T16:08:25Z — checkpoint 1 (Steps 1.1–3.3)
- All Steps done. Targeted validation: see checkpoint-1-checks.md (unit 20/25/213, real-PG 10/10 and 14 suites / 104 tests).
- Decision: the conversion redo emits the initial status's event (#13306); deviation from the part file's "emits nothing", recorded in PLAN.md Deviations and the spec.
- Decision: custom field values are left by the create undo, like the delete (owner rule); commented on #13307.
- Skipped UI pass: API-only change; Playwright spec TC-SALES-R5-SA4d not run locally (no app environment running); CI ephemeral integration runs it.

## 2026-12-19T18:06:00Z — run complete
- Final gate recorded in final-gate-checks.md (pre-existing/environmental failures only); TC-SALES-R5-SA4d passed in an ephemeral env.
- om-auto-review-pr: APPROVED as a comment review (self-approval blocked), one Low pre-existing note (convert undo indexes only the order). No autofix needed.
- PR flipped to ready: https://github.com/open-mercato/open-mercato/pull/13313 — labels review, bug, needs-qa, priority-medium, risk-medium.
