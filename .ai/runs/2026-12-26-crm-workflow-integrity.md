# CRM workflow integrity

Issue #14377 tracks the 20 cases and the acceptance criteria. The changes start from upstream main at 0a137b1fb1.

## Goal

Keep relationships, stored dates, recipient choices and amounts intact when staff perform unrelated CRM edits. Align reports with the saved outcome and preserve provider-owned meeting data.

## Scope

The work covers customers, sales documents, customer accounts, customer groups, communication channels and calendar sync. It uses the actual close date specification at `.ai/specs/2026-11-24-deal-actual-close-date.md`, the customer identity matching contract in SPEC-060, and the calendar sync and B2B terms specifications. No repair of existing customer data, guessed historical dates, live delivery, new exchange-rate policy or provider integration is included.

## Implementation plan

Implement independent workflows together, with tests beside the code. Preserve older payloads and existing permissions. Add a nullable database column and an upgrade migration for the realized close date. Use separate synthetic fixtures for end-to-end testing and fake services for remote delivery.

## Risks

The highest risks are replacing unseen associations, restoring stale snapshots, misaddressing documents, changing the reporting period, and sending stale participants or duplicate messages. Validate scoped writes, stale edits, partial failures, mixed currencies, empty values, and provider replays.

## Verification

The local Node 24 validation sequence passed on `ad9bd9a4b1`. All 137 typecheck tasks and 136 workspace test tasks passed, followed by the production build, template sync and client boundary check. The managed integration run covered 168 cases in 58 specs. One stale-address case passed on its first retry after a timeout. The mobile pipeline check also exercises scrolling the close-date filter trigger out of view. Delivery and calendar sync use controlled test providers.

## Review follow-up

The review of `46c1fc0615` identified replay, conflict and saved-recipient gaps. Commits `6e92914ef2` and `9322efda49` address them. The follow-up managed run passed 43 tests, including populated migration up/down/reapplication, a conflicting rename by a second editor, an out-of-organization link, order and quote replay after restoring a buyer, and persisted recipient details. Four unrelated deal-type upgrade scenarios were skipped by their environment checks. The corrected PostgreSQL timing fixture passed all four cases against a disposable database.

## Browser QA follow-up

Clearing a manual deal amount in Polish on `ef91c02fc8` left the field empty until reload, when the old amount returned. The form now submits a clear only for a previously populated field present in an edit. Regression tests distinguish omitted, cleared and zero values and check that currency and links survive the edit. The calculated amount stays read-only.

## Progress
PR: #14379

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Correct the affected workflows and add regression tests

- [x] 1.1 Preserve links, reversible customer changes and unique account matching (01, 02, 04, 05, 18) — da0cd79936
- [x] 1.2 Keep deal closure, reporting, note restoration and exact duplication consistent (06–09, 19) — da0cd79936
- [x] 1.3 Preserve calendar edits and reconcile guest changes and delivery retries (10–14) — da0cd79936
- [x] 1.4 Protect quote recipients, address edits and handoffs, live references and term explanations (03, 15–17, 20) — da0cd79936

### Phase 2: Verify the grouped change

- [x] 2.1 Exercise the cross-module paths and run the repository validation gate — ad9bd9a4b1
