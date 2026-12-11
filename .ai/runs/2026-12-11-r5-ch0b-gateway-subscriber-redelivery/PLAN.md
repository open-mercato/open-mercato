# Execution plan — r5-ch0b-gateway-subscriber-redelivery

**Date:** 2026-12-11
**Branch:** `fix/r5-ch0b-gateway-subscriber-redelivery`
**Mode:** Spec-implementation run
**Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (§3.2 item 2, §11 last paragraph, §14a row 16, §16, §17 CH0b, D-R5-CH3)
**Re-landing step:** CH0b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (plan file is not in the repository)
**Claim run id:** 37903274-9c0b-408f-be0f-74e93e254ab3

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Add isIdempotentCheckoutTransactionStatusConflict to checkout utils | inline | done | bd37cf9d65 |
| 1 | 1.2 | Add the checkout_transaction_not_found code to the missing-transaction 404 | inline | done | ef65b60824 |
| 1 | 1.3 | Rethrow retryable updateStatus failures in the four gateway payment subscribers | inline | done | fdda754b3b |
| 1 | 1.4 | Record the non-terminal 409 clarification in the spec and add the upgrade note | inline | done | 137c77391d |

## Goal

The four persistent `payment_gateways.payment.{authorized,captured,cancelled,failed}` subscribers stop acknowledging a `checkout.transaction.updateStatus` failure that a retry can fix: such a failure is reported with its own telemetry code and rethrown so the event is redelivered. Every `404` and every `409` whose current status is terminal stays reported/swallowed through `main`'s `reportGatewayStatusSyncFailure`.

## Scope

Paths relative to `packages/checkout/src/modules/checkout/`:

- `lib/utils.ts` — `isIdempotentCheckoutTransactionStatusConflict` (409, code `invalid_status_transition` or `concurrent_status_update`, terminal `currentStatus`), `isCrudHttpError` import.
- `commands/transactions.ts` — additive `code: 'checkout_transaction_not_found'` on the "Transaction not found" 404 only.
- `subscribers/gateway-payment-{authorized,captured,cancelled,failed}.ts` — try/catch classification: `isCrudHttpError` 404 or `isIdempotentCheckoutTransactionStatusConflict` → `reportGatewayStatusSyncFailure(error, context)` and return; anything else → `getTelemetryRuntime()?.reportError` with `checkout.gateway_payment_<event>_update_status_failed` (scope in attributes) and rethrow. In `captured.ts` only the final fall-through after the expired re-check changes; the late-capture refund branches (report + rethrow) stay.
- Tests: `subscribers/__tests__/gateway-payment-status-sync.test.ts`, `lib/__tests__/utils.test.ts`, one added test in `commands/__tests__/update-transaction-status.test.ts`.
- Spec: dated changelog line + §3.2 item 2 (and §17 CH0b) wording — a 404, or a 409 whose current status is terminal.
- `upgrade-notes/unreleased/2026-12-11-checkout-gateway-subscriber-redelivery.md`.

## Non-goals

- `resumeSession`, `createGatewayPaymentSessionResumeHandler`, `lib/gatewayPaymentSessionResume` and resume tests → CH5a.
- Link-less tolerance in `commands/transactions.ts` → CH4; `paymentRecordedAt` clearing → CH5a.
- Transaction-expiry worker and the `refundLateCapture` logic.
- `isCheckoutTransactionNotFound` (404s go to the helper; not added).
- Removing or renaming `reportGatewayStatusSyncFailure`, its import path or `checkout.gateway_status_sync_failed` (shipped in v0.10.0/v0.10.1).

## Card vs spec vs Must keep (R4 log)

- **404 (spec wins over card).** The card leaves the 404 case to the audit and the reference silently `return`s on `isCheckoutTransactionNotFound`. The spec (§3.2 item 2) sends every 404 to `reportGatewayStatusSyncFailure` and swallows it: "Transaction not found" stays debug, "Payment link not found" is reported (`checkout.gateway_status_sync_failed`) and acknowledged, not rethrown on every redelivery. No silent `return`, no `isCheckoutTransactionNotFound`.
- **409 deviation from the reference (card + D-R5-CH3).** The reference swallows a terminal/idempotent 409 silently. Here it goes to `reportGatewayStatusSyncFailure`: same-status and unpaid-to-unpaid refusals stay debug, a contradicting terminal status is reported.
- **Non-terminal 409 (Must keep c8b9531a76 over spec wording).** §3.2 said "a 404/409 refusal cannot be fixed by a retry". A `concurrent_status_update` 409 whose `currentStatus` is not terminal (pay route won `pending → processing`) can be fixed by a retry: it is rethrown. The spec's §3.2 item 2 is narrowed to "a 404, or a 409 whose current status is terminal" with a dated changelog line in this PR.
- **Main moved since the card.** #10139 (trusted scope as 2nd argument, missing-scope throw), #11616 (`tenantId` in ctx), #10793 (late-capture refund in `captured.ts`). The reference subscriber files predate all three and are not copied (R1); only each catch on `main` is reworked.
- **Tests.** `subscribers/__tests__/gateway-payment-captured.test.ts` does not exist on `main` and the reference targets the old payload-scope signature; the rethrow/swallow cases go into `main`'s `describe.each` in `gateway-payment-status-sync.test.ts`.
- **Upgrade note.** A fragment under `upgrade-notes/unreleased/` instead of editing `UPGRADE_NOTES.md` (R9).

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-03-19-checkout-simple-checkout-release-5.md` (no step audit `pre-implement-r5-ch0b.md` exists):

- **D3** — keep `main`'s `reportGatewayStatusSyncFailure` for the terminal-409 branch; Ask First (payment state transitions) settled by D-R5-CH3 / RL-8 (owner, 2026-11-19).
- **BC row 8** — `checkout/lib/gateway-status-sync.ts` shipped; keep the export (kept).
- **S23** — Phase A changes recorded in §3.2 / §14a row 16 (already on `main`; this PR narrows §3.2 item 2).
- **R-3** — Ask First recorded as D-R5-CH3.
- **R-4** — every catch that records an error calls `reportError` (the rethrow branch reports before throwing).

The spec-level verdict (no-go) was remediated by spec v2.4; none of its open items block CH0b.

## Prerequisites (verified on `origin/main` 1a34c5b481)

- CH0a (#10035) merged 2026-12-04.
- Spec carries D-R5-CH3 and §3.2 item 2.
- `lib/gateway-status-sync.ts` exports `reportGatewayStatusSyncFailure`.
- The four subscribers take the trusted scope as second argument (#10139).
- `gateway-payment-captured.ts` has `refundLateCapture` (#10793).

## Implementation Plan

### Phase 1 — redelivery on a real failure

#### Step 1.1 — Add isIdempotentCheckoutTransactionStatusConflict to checkout utils
- Port the reference function (diff `b7b5309ccc..bdb747c36a -- lib/utils.ts`), without `isCheckoutTransactionNotFound`; add the `isCrudHttpError` import.
- Port the reference `utils.test.ts` block (terminal 409 both codes, non-terminal 409, 404, generic error).

#### Step 1.2 — Add the checkout_transaction_not_found code to the missing-transaction 404
- `commands/transactions.ts`: additive `code` on the "Transaction not found" 404 only (no link-less branch).
- Port the reference test "a missing transaction is reported with the checkout_transaction_not_found code"; nothing else in that suite changes.

#### Step 1.3 — Rethrow retryable updateStatus failures in the four gateway payment subscribers
- Replace `.catch(reportGatewayStatusSyncFailure)` in authorized/cancelled/failed with try/catch classification; in captured replace only the final fall-through.
- Tests in `gateway-payment-status-sync.test.ts`: the unexpected-failure case becomes a rethrow with the new code; add a 5xx rethrow and a non-terminal `concurrent_status_update` rethrow; add the terminal-409 report-and-swallow (deviation); keep every quiet/report case and the late-capture cases.

#### Step 1.4 — Record the non-terminal 409 clarification in the spec and add the upgrade note
- Spec: §3.2 item 2 wording, §17 CH0b line, dated changelog entry.
- `upgrade-notes/unreleased/2026-12-11-checkout-gateway-subscriber-redelivery.md`.

## Risks

- A poison event (a permanent non-HTTP failure) is now redelivered until the bus gives up instead of being acknowledged once. That is the intended trade (D-R5-CH3): `updateStatus` is idempotent under redelivery (CAS + same-status 409 swallowed).
- The late-capture branch already rethrows refund failures; unchanged.

## Gate

`yarn workspace @open-mercato/checkout test` and `typecheck` (with `update-transaction-status.test.ts` unchanged apart from the added test), then the configured `validation.commands` gate. Playwright TC-CHKT-019 and TC-CHKT-048-late-capture-after-expiry, or a PR-body note that CI is their first run. No real-Postgres suite: no lock or CAS change.

## External References

- None (`--skill-url` not passed). Reference implementation: closed PR #8268 at `bdb747c36a`, fix commits `c8b9531a76`, `f0fadba93d`.
