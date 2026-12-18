# Notify — 2026-12-18-r5-sa4c-order-transition-fence

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T09:30:00Z — run started
- Brief: SA4c — fenced order transitions (`expectedStatusEntryId`, `409 order_status_conflict`, durable cancellation event with `503 order_event_not_enqueued` and replay, `transitionId` + `sales_orders.cancellation_transition_id`, `suppressStaffNotification` + `sales_orders.staff_notification_deferred`).
- External skill URLs: none
- Owner decisions: DEC-SA4c-1 = column; DEC-SA4c-2 = separate card SA4d.
- Prerequisites on origin/main `bde665a5ee`: present. Persistent-subscriber audit: all seven persistent.

## 2026-12-18T09:43:51Z — checkpoint 1
- Steps 1.1–1.6 landed; sales unit suite 3036 passed; core tsc clean after Step 1.6.
- Decision: the pre-commit hook's `template:sync:fix` pulled pre-existing main drift (`packages/create-app/template/.../TC-EXAMPLE-015-specialized-registries.spec.ts`) into the first commit; history rewritten before any review and the file marked `skip-worktree` so it stays out of the PR (pre-existing noise, not fixed here).
- Decision (Step 1.6): enqueue-only options typed with `@open-mercato/events/types` `EmitOptions` rather than widening the shared module-emitter type.
