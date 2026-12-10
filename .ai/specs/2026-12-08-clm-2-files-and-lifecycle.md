# CLM 2: Documents, Versions and Lifecycle

> **Status:** Draft. See spec 1 "Resolved assumptions" and the spec-specific table below
> **Package:** `@open-mercato/clm` · module id `clm` (see spec 1 A3)
> **Depends on:** [`2026-12-08-clm-1-records-and-legal-entities.md`](2026-12-08-clm-1-records-and-legal-entities.md) **must be implemented first**. It owns the architecture, the full data model (`clm_records`, `clm_record_counterparties`, `clm_documents`, `clm_document_versions`, `clm_record_types`, `clm_legal_entities`), encryption, ACL features and event ids this spec uses. This spec adds behaviour only and ships no migration.
> **Series:** spec 2 of 4. Next: [`2026-12-08-clm-3-import-and-search.md`](2026-12-08-clm-3-import-and-search.md), [`2026-12-08-clm-4-crm-tabs.md`](2026-12-08-clm-4-crm-tabs.md).
> **Related:** `2026-10-01-attachment-access-resolvers.md` and `2026-11-03-attachment-direct-reader-owner-access.md` (owner access for module-owned files).

## TLDR

**Key Points:**
- A Contract Record from spec 1 becomes a full workspace: it holds **documents** (the contract, schedules, supporting files), each with **versions** that are never overwritten, and the **Signature Package** (the documents meant to be signed together, in order).
- The record gets its **Contract State** lifecycle: `draft` ↔ `in_review` ↔ `in_signature` → `awaiting_effective_date` → `active` → `expired` / `terminated` → `closed`, plus `cancelled` before signature. Date-driven moves run in a daily job and on every metadata save.
- **Signature Status** is per document. "Record signature" stores the executed file as a signed-copy version with a frozen snapshot of both parties, marks every package document `signed`, and moves the record on. A signed document is immutable; the signed commercial terms change only through an amendment (spec 1 A9). Data recorded wrongly is fixed by an admin Data Correction (spec 1 A39), and a wrongly attached signed file by an admin document correction (B19), both with a mandatory reason and without touching the state.
- **Amendments** (spec 1 A36): a change to a signed contract is its own record linked to the parent, with its own documents, review, signature and Effective Date. On that date its changes reach the parent. **Termination** is a special amendment whose Termination Letter ends the parent on its Effective Date. **Extension** records the unilateral use of an extension option: only the Expiration Date changes, and it is confirmed instead of signed (B17). Applied amendments cannot be deleted; an admin can void one (B18).
- Owner handover and Copy Record (commands in spec 1) get their UI here.

**Scope:**
- Documents and versions on a record through the public `attachmentService` and a contracts-owned attachment access resolver: create, new version, edit, reorder the package, remove, download.
- Transitions through one transition table (`lib/process-flow.ts`): manual moves, record signature, close, cancel; date-driven moves in a scheduler job and on save.
- Amendments: create a `change`, `termination` or `extension` amendment, run it through the same lifecycle (an extension is confirmed instead of signed), apply it to the parent on its Effective Date, void an applied one.
- Corrections: the UI and integration tests of the spec 1 Data Correction, and the document correction (B19).
- The record workspace UI: header with state and allowed actions, Contract Package, Documents and Amendments tabs, dialogs for signature, amendment, closure, handover and copy.

**Concerns:**
- A signed document must never change, through any path.
- Date-driven states must not go stale silently when the job does not run.

## Resolved assumptions specific to this spec

Shared assumptions (A1 to A39) live in spec 1; A5, A7, A8, A9, A15, A19, A20, A23, A33, A36 and A39 there are the decisions this spec implements. Labels as in spec 1.

| # | Question | Chosen answer | Rationale |
|---|----------|---------------|-----------|
| B1 | Transition API style | One route `POST /api/clm/records/:id/transition` with `{ action, … }` for every manual transition, validated against the transition table. Signature recording has its own route `POST /api/clm/records/:id/sign`. **Default.** | A later per-record-type process flow adds or removes actions without new routes or client changes; the UI renders the `allowedActions` the server returns. Signing is different in kind: multipart upload, document and version writes, and its own feature `clm.sign`. |
| B2 | Where do the rules live? | `lib/process-flow.ts` exports the transition table (`action`, `from`, `to` or a derivation, required feature, guard, `undoable`, actor kind) and `deriveDateState(record, today)`. Commands, routes, the date job and `allowedActions` all call it. **Confirmed** (one table in code). | A later spec replaces the single table by a per-type lookup behind the same function signature. |
| B3 | Signature from `draft` or `in_review` | Allowed (`clm.sign`), for contracts signed on paper outside the system (an NDA signed on the spot, a contract that never went through review here). The same completeness guard applies as for entering `in_signature`, except the uploaded signed copy satisfies the primary-document rule. **Default.** | Forcing two empty clicks through review and signature adds nothing and hides that the record skipped them; the History shows the direct move. |
| B4 | Undo of transitions | Undoable (command undo token, only while the record's `updated_at` equals the command's after-state): the pre-signature manual moves (`start_review`, `return_to_draft`, `send_to_signature`, `return_to_review`) and `cancel`. Undo of `cancel` on an amendment also requires the parent's `updated_at` to equal the value the cancel left and that the restored amendment still fits the open-amendment rules (spec 1 A36); it re-sets the parent's `in_amendment`, otherwise `409 clm.errors.amendmentInProgress`. Not undoable: `record_signature`, `confirm_extension`, `close`, amendment apply and date-driven moves. Void, the Data Correction and the document correction have their own undo (B18, B19, spec 1 A39). Creating an amendment is undoable (B14). **Default.** | Nothing legal has happened before signature, so a mistaken click is reversed right away. After signature the record carries facts (an executed document, an applied amendment, a closure); reversing them silently would rewrite history. `cancel` stays terminal for transitions; its undo token is the only way back and is offered only right after the action. |
| B5 | Date-driven transitions | A daily job per organization registered with the scheduler (`schedulerService.register`, cron `15 0 * * *`, timezone UTC, queue `clm-state-sweep`), as `warranty_claims` registers its sweep in `setup.ts` (`seedDefaults` and `onOrganizationCreated`, soft-optional through `hasRegistration('schedulerService')`, stable schedule id per organization). The worker runs `clm.record.apply_date_state` per due record with no user (`auth: null`), so the audit entry shows "System" and the event carries `actor: 'system'`. Metadata saves re-evaluate in the same transaction. List and detail expose `stateSyncPending` when the stored state lags the dates. **Confirmed** (daily job plus re-evaluation on save); the mechanism is a **Default**. | The scheduler is the platform's recurring-job module and is registered in the default app; a contracts-owned timer would duplicate it. `stateSyncPending` makes a missed run visible instead of silent. |
| B6 | Signed copy picked from an existing version | A new version row (`origin = 'signed_copy'`, `is_signed_copy = true`, `signature_snapshot`) referencing the same `attachment_id`, with the source version's text columns copied. The existing version row is not modified. **Default.** | Versions stay strictly immutable, the signed copy is found the same way whichever path created it, and History shows when the signature was recorded. No bytes are duplicated. |
| B7 | Package during signature | While the record is `in_signature`, the Signature Package is frozen: no new package documents, no new versions, edits, removal or reorder of package documents. Other documents stay editable. `return_to_review` unfreezes it. After signature the package is closed: new documents cannot join it. Recording the signature marks **every** package document `signed` with `signed_on`, while only the primary document gets the executed file as a signed-copy version; the Record signature dialog states this in so many words before the user confirms. **Default** (freeze); **Confirmed** (all package documents signed with one signed copy). | The package out for signature must be the one that comes back signed. A paper signature usually comes back as one scan of the whole package, so one signed copy on the primary document is the common case. |
| B8 | Changes to a signed contract | A new agreement goes only through an amendment record (spec 1 A36, B14 to B17). Data that was recorded wrongly goes through a Data Correction (spec 1 A39), and a wrong file on a signed document through a document correction (B19); neither is an amendment. Signature is always recorded for the whole record, never for a single document. **Confirmed.** | An edit in place loses what changed, when and under which signed document; a correction states that nothing was agreed, only fixed, and why. |
| B9 | Who can read a stored contract file? | The resolver for owner `clm:contract_record` allows `read`, `render`, `metadata` and `export` when the caller holds `clm.view` (wildcard-aware) and a non-deleted version of a non-deleted document of a non-deleted record in the caller's tenant and organization references the attachment, with the record id equal to the attachment's owner record id. `reassign` and `delete` (the remaining `AttachmentAccessAction` values, `packages/core/src/modules/attachments/lib/access-types.ts`) and uploads through generic attachment routes are denied. The owner is also declared in `protectedAttachmentTargets`, so the files stay denied when the resolver is missing (module disabled, CLI or worker without the registry), and uploads are refused while `listUnguardedAttachmentReaders()` reports an unguarded direct reader. **Default** (action set). | Files belong to exactly one record; once the record or document is deleted, the file is unreadable through any route. `render` serves inline previews and thumbnails (the signature dialog previews the chosen file) and `export` lets an authorized data-subject export include the files; both are reads with the same rule. Owner restrictions must survive the owner module being disabled (lesson `durable-owner-policies-need-visible-partition-state`). |
| B10 | Expired record whose Expiration Date is extended | An applied `change` or `extension` amendment, an edit while `needs_review`, or a Data Correction (spec 1 A39) re-evaluates the parent: it moves back to `active` (or `awaiting_effective_date` when the Effective Date is in the future). `awaiting_effective_date`, `active` and `expired` are a pure function of the dates; `terminated`, `closed` and `cancelled` never are. **Default.** | An extension recorded a few days late must not leave the contract shown as expired. |
| B11 | Termination rules | A `termination` amendment (B14) needs an Effective Date (the Termination Date) before `send_to_signature` and `record_signature` (`422 clm.errors.terminationDateRequired`), not later than the parent's `expiration_date` when that is set (`422 clm.errors.terminationAfterExpiration`). Signed with a date on or before today, it applies at once and the parent becomes `terminated`; with a later date it waits in `awaiting_effective_date` and the parent shows "Terminates on {date}" until the job applies it. A signed termination cannot be withdrawn; deleting the waiting amendment (`clm.delete`, undoable) is the administrative way out. While it waits, a `change` or `extension` amendment can still be created, signed or confirmed, and applied (spec 1 A36); a change or extension whose Effective Date is on or after the Termination Date finds the parent terminated and is cancelled by the system. If the parent has expired, been closed or been terminated by the time the termination's date comes, the system cancels the termination (B16). **Confirmed** (including change amendments while a signed termination waits). | The Termination Letter is a signed document with its own review and date, like any amendment. A termination after natural expiry has no effect. |
| B12 | `signedOn` rules | Default today; not later than the UTC date plus one day (`422 clm.errors.signedOnInFuture`), so users ahead of UTC can enter their local today (spec 1 A20). **Default.** | No organization timezone exists. |
| B13 | Text status before spec 3 ships | New version rows start `pending`. Nothing processes them until spec 3; the UI in this spec does not show text status. Spec 3 offers "Retry text extraction" for rows left pending. | The column exists from spec 1; no throwaway state is introduced. |
| B14 | Creating an amendment | `POST /api/clm/records/:id/amendments` with `kind` (`change` \| `termination` \| `extension`) on a main record in `awaiting_effective_date`, `active` or `expired` (`termination`: `awaiting_effective_date` or `active`; `extension`: only when the parent has an Expiration Date, otherwise `409 clm.errors.extensionNotApplicable`) that is not `needs_review` (`409 clm.errors.reviewRequired`). The open-amendment rules of spec 1 A36 apply, with an `extension` counted as a `change`: no other open amendment of the same group and no unsigned amendment of any kind, otherwise `409 clm.errors.amendmentInProgress`. A `change` or `extension` is therefore allowed while a signed termination waits. Creates a `draft` record with a new record number, `relation_type = 'amendment'`, `source = 'amendment'`, the parent's record type, links, legal entity and amendable values, an empty Effective Date (the amendment's own date, never the parent's), owner = caller, title "Amendment to {parent number}", "Termination of {parent number}" or "Extension of {parent number}"; sets the parent's `in_amendment`. While the amendment is unsigned (`draft`, `in_review`, `in_signature`), a change of the parent's company, person or deal link or legal entity through `PUT` or a Data Correction is written to it in the same transaction (spec 1 A36); once signed or confirmed it keeps what was signed. Undoable while the amendment is still an untouched `draft`. **Default** (rules confirmed in spec 1 A36). | One open amendment of each kind avoids two changes racing for the same field, and one unsigned amendment at a time keeps negotiation on one document. Seeding from the parent means the user changes only what the amendment is about. |
| B15 | Amendment lifecycle | The same transition table as a main record up to signature (`start_review`, `return_to_draft`, `send_to_signature`, `return_to_review`, `record_signature`, `cancel`); an `extension` replaces `send_to_signature`, `return_to_review` and `record_signature` by `confirm_extension` (B17). After `record_signature` an amendment goes to `awaiting_effective_date` when its Effective Date is after today, otherwise it is applied in the same transaction and goes to `applied`. `close` is not available. `cancel` recomputes the parent's `in_amendment` from its remaining open amendments. An amendment without an Effective Date is applied at signature. Once signed, its amendable fields and Effective Date are frozen (spec 1 A9). **Default.** | An amendment is a contract with a narrower life: it is negotiated and signed like one, then its only job is to change the parent on a date. |
| B16 | Applying an amendment | `clm.amendment.apply` (at signature or by the date job with no user) locks the parent and the amendment. It first checks that the parent accepts the change: a `change` or `extension` needs the parent in `awaiting_effective_date`, `active` or `expired`; a `termination` needs `awaiting_effective_date` or `active`. **Parent accepts:** an `extension` writes the parent's `expiration_date` and re-evaluates; `change` writes each amendable field whose amendment value differs from the parent's current value (the contract value is compared as `Money` with `moneyEquals`, see spec 1 → Data Models → Money), then re-evaluates the parent with `deriveDateState`; `termination` sets the parent's `termination_date` to the amendment's Effective Date and re-evaluates (→ `terminated`). It stores `applied_changes` (`{ field: { from, to } }`) on the amendment, sets it to `applied` with `applied_at`, and recomputes the parent's `in_amendment`. The audit entry (amendment as resource, parent as related resource, spec 1 → Events) holds before and after values and `sourceAmendmentId`, so it shows in both Histories. **Parent no longer accepts** (closed, terminated, or expired for a termination): the system cancels the amendment (`state = 'cancelled'`, `cancel_reason = 'parent_not_accepting'`), recomputes the parent's `in_amendment`, writes one audit entry shown in both Histories ("Not applied: the contract no longer accepts it") and emits `clm.record.state_changed` (`actor: 'system'`); nothing is retried or reported as an error. **Unexpected failure** (database error, lock timeout) in the date job: the amendment stays in `awaiting_effective_date`, the error is reported with `reportError`, the parent shows "Amendment could not be applied" (`applyFailed`) from the day after its Effective Date, and the next daily run retries. On the signature path apply runs inside the sign transaction, so a failure there rolls back the whole signature and the user gets the error; nothing is left half-signed. **Confirmed** (system cancellation when the parent no longer accepts); the rest is a **Default**. | The parent changes only at its Effective Date and always names its source; the amendment's own record keeps the signed evidence and what it changed. An amendment that can never apply ends cleanly instead of waiting and failing every night. |
| B17 | Extension without signature | An `extension` amendment (spec 1 A36) records the unilateral use of an extension option the contract already grants. Only its Expiration Date is editable (`409 clm.errors.amendmentFieldLocked` for the other amendable fields). It needs no Signature Package and no signature: `send_to_signature`, `return_to_review` and `record_signature` are not offered (`409 clm.errors.invalidTransition`). Documents are optional; an Extension Letter can be added as an ordinary document outside the package (kind `supporting`), and the package-only document rules do not apply. From `draft` or `in_review`, `confirm_extension` (`clm.manage`, command `clm.amendment.confirm_extension`) checks that the Expiration Date is set and later than the parent's current Expiration Date (`422 clm.errors.extensionNotLater`) and that the parent still accepts it, then moves the extension to `awaiting_effective_date` when its Effective Date (the day the extension takes effect, optional) is after today, or applies it in the same transaction like a signature does (B15, B16). After confirmation it is frozen like a signed amendment (`409 clm.errors.amendmentSigned`) and follows the same date job, same-day ordering (terminations first), system cancellation, void and delete rules. Confirmation is not undoable, like signature (B4). **Confirmed** (no signature, Expiration Date only, counts as a change for the open-amendment rules); the confirm path is a **Default**. | The option is exercised by one party's notice under the existing contract, so there is nothing to sign; still, it must be a record of its own with a date and an optional letter, so the parent's History names where the new Expiration Date came from. Reusing the amendment record keeps one apply path, one date job and one History pattern. |
| B18 | Voiding an applied amendment | An applied amendment cannot be deleted by anyone (`409 clm.errors.appliedAmendmentNotDeletable`, spec 1 A15). A holder of `clm.correct` voids it in exceptional cases with a mandatory reason (`POST /api/clm/records/:id/void`, command `clm.amendment.void`): it sets `voided_at`, `voided_by_user_id` and `void_reason`, keeps state `applied` and `applied_changes`, leaves its documents readable, and does not touch the parent; the admin corrects the parent through a Data Correction when needed. One audit entry (amendment as resource, parent as related resource) shows in both Histories; emits `clm.amendment.voided` and `clm.record.updated` on the parent. A voided amendment stays listed with a "Voided" chip and its reason, still blocks the parent's delete, and can be corrected (title, description, record type) but not voided again (`409 clm.errors.amendmentAlreadyVoided`). Undoable (clears the columns) while both `updated_at` values match. A main record with any applied amendment cannot be deleted (`409 clm.errors.recordHasAppliedAmendments`). **Confirmed** (void instead of delete, parent untouched); columns instead of a `voided` state and blocking the parent's delete are a **Default**. | The amendment's changes did reach the parent and its signed documents are evidence, so `applied` stays true; void records an exceptional administrative judgement next to that fact, the way `in_amendment` sits next to the state. A separate state would have to be excluded from every open-amendment index, filter and state group for no gain. |
| B19 | Document correction | A wrong version on a signed document (a wrong signed copy, or a wrong version that was in the signed package) is replaced without deleting the record and without changing its state, signature data, amendments or (later) approvals. A holder of `clm.correct` uploads the correct file with a mandatory reason (`POST /api/clm/records/:id/documents/:docId/versions/:versionId/replace`, command `clm.document.correct_version`). The wrong version stays, never hard-deleted, with `voided_at`, `voided_by_user_id`, `void_reason` and `replaced_by_version_id`; the new version (`origin = 'correction'`, next version number) takes its place: it becomes `current_version_id` when the wrong one was current, and the signed copy (`is_signed_copy`, with the wrong version's `signature_snapshot` copied unchanged) when the wrong one was. The document's `signature_status` and `signed_on`, the record's state, dates and amendments stay as they are. Allowed in every state except `cancelled`, only on documents with `signature_status = 'signed'` and only on a live, non-voided version (`409 clm.errors.documentCorrectionNotAllowed`); unsigned documents take a normal new version. Voided versions stay in the versions drawer for `clm.view` holders with a "Voided" chip, the reason and a link to the replacement, and stay downloadable; they are not indexed for search (spec 3). Undoable while the record's `updated_at` matches: soft-deletes the new version, then clears the void columns and pointers (the order the signed-copy unique index requires). A document correction does not invalidate approvals unless a later approvals spec says so (spec 1 Room for later). **Confirmed.** | The signed document must stay trustworthy, but a scanning or attachment mistake must not force a delete and re-create that loses the record's history, number and state. Keeping the wrong version with its reason preserves exactly what happened. |

## Overview

Spec 1 gives every record its metadata, parties, owner and history. This spec makes the record the place where the contract is worked on and lived with. The owner adds the contract document and its schedules to the Signature Package, uploads each new version as it comes back from the counterparty with a note, sends the package for signature, and records the executed copy. The record then waits for its Effective Date, runs, and ends by expiry or termination; closing it is a separate, deliberate step. After signature the contract can still change, but only through an amendment: a linked record with its own Amending Agreement (or Termination Letter), review, signature and Effective Date, whose changes reach the parent on that date. The owner can be handed over, and the History shows every step, including those the system made on a date and the amendment each change came from.

## Problem Statement

1. Contract files are scattered, and the signed copy is the one most often lost.
2. Negotiation produces many versions; nobody knows which one was sent, which came back and which was signed.
3. Signing is treated as the end, so nobody tracks when a contract starts, expires or was terminated.
4. A signed document gets overwritten or "updated" in place.
5. Wrong or obsolete records cannot be removed from the shared list.

## Proposed Solution

- **Documents and versions** through the public `attachmentService` DI contract (`readUploadForm`, `validateUpload`, `createScoped`, `readScoped`) in the private partition, owner `clm:contract_record`, protected by `data/attachment-access.ts`.
- **Lifecycle** through `clm.record.transition`, `clm.record.sign` and the system command `clm.record.apply_date_state`, all driven by `lib/process-flow.ts`.
- **Date job** through the scheduler module and a contracts worker.
- **Workspace UI** on the spec 1 detail page.

### Contract State lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft: create / copy / import
  draft --> in_review: start_review
  in_review --> draft: return_to_draft
  in_review --> in_signature: send_to_signature (guard)
  in_signature --> in_review: return_to_review
  draft --> signed_check: record_signature (paper)
  in_review --> signed_check: record_signature (paper)
  in_signature --> signed_check: record_signature
  state signed_check <<choice>>
  signed_check --> awaiting_effective_date: effective date in future
  signed_check --> active: otherwise
  signed_check --> expired: expiration date passed
  awaiting_effective_date --> active: effective date reached (system)
  awaiting_effective_date --> expired: effective and expiration date passed (system / re-evaluation)
  active --> expired: expiration date passed (system)
  expired --> active: expiration date extended (re-evaluation)
  active --> awaiting_effective_date: effective date moved into the future (re-evaluation: needs review or clm.correct)
  expired --> awaiting_effective_date: effective date moved into the future (re-evaluation: needs review or clm.correct)
  awaiting_effective_date --> terminated: termination amendment applied
  active --> terminated: termination amendment applied
  active --> closed: close
  expired --> closed: close
  terminated --> closed: close
  draft --> cancelled: cancel
  in_review --> cancelled: cancel
  in_signature --> cancelled: cancel
  closed --> [*]
  cancelled --> [*]
```

Takeaway: signing is one step in the middle of the lifecycle. Dates drive the moves between `awaiting_effective_date`, `active` and `expired`; people drive everything else. Expiry never closes a record automatically. Termination always comes from a signed termination amendment.

### Amendment lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft: create amendment (parent gets in_amendment)
  draft --> in_review: start_review
  in_review --> draft: return_to_draft
  in_review --> in_signature: send_to_signature (guard)
  in_signature --> in_review: return_to_review
  draft --> signed_check: record_signature (paper; not extension)
  in_review --> signed_check: record_signature (paper; not extension)
  in_signature --> signed_check: record_signature
  draft --> signed_check: confirm_extension (extension only)
  in_review --> signed_check: confirm_extension (extension only)
  state signed_check <<choice>>
  signed_check --> awaiting_effective_date: effective date in future
  signed_check --> applied: otherwise (apply to parent now)
  awaiting_effective_date --> applied: effective date reached (system, apply to parent)
  applied --> applied: void (clm.correct; flag, state unchanged)
  awaiting_effective_date --> cancelled: parent no longer accepts (system)
  draft --> cancelled: cancel
  in_review --> cancelled: cancel
  in_signature --> cancelled: cancel
  applied --> [*]
  cancelled --> [*]
```

Takeaway: an amendment is negotiated and signed like a contract (an extension is confirmed instead, B17; it never enters `in_signature`); its only post-signature step is to change its parent on its Effective Date, or to be cancelled by the system when the parent can no longer take the change. An applied amendment can only be voided, never deleted or reverted (B18). `applied` and `cancelled` recompute the parent's `in_amendment` (it stays true while another amendment is open).

### Transition table (`lib/process-flow.ts`)

| Action | From | To | Feature | Guard | Undo | Actor |
|--------|------|----|---------|-------|------|-------|
| `start_review` | `draft` | `in_review` | `clm.manage` | none | yes | user |
| `return_to_draft` | `in_review` | `draft` | `clm.manage` | none | yes | user |
| `send_to_signature` | `in_review` (not on extensions) | `in_signature` | `clm.manage` | completeness (spec 1 A19) | yes | user |
| `return_to_review` | `in_signature` | `in_review` | `clm.manage` | none | yes | user |
| `record_signature` | `draft`, `in_review`, `in_signature` (not on extensions) | main record: `deriveDateState`; amendment: `awaiting_effective_date` or `applied` (B15) | `clm.sign` | completeness, signed copy, `signedOn` (B3, B12); termination amendment: B11 | no | user |
| `confirm_extension` | extension in `draft`, `in_review` | `awaiting_effective_date` or `applied` (B17) | `clm.manage` | Expiration Date set and later than the parent's; parent accepts (B16) | no | user |
| `close` | main record in `active`, `expired`, `terminated` | `closed` | `clm.manage` | optional `closureReason` (≤ 2,000) | no | user |
| `cancel` | `draft`, `in_review`, `in_signature` | `cancelled` | `clm.manage` | none | yes | user |
| `apply_dates` | main record in `awaiting_effective_date`, `active`, `expired` | `deriveDateState` | none | due by date | no | system |
| `apply_amendment` | amendment in `awaiting_effective_date` | `applied`, or `cancelled` with `cancel_reason = 'parent_not_accepting'` (B16) | none | Effective Date reached | no | system |

Amendments are created through their own route (B14), not through this table. The table holds the same rows for both kinds of record; `close` and `apply_dates` are offered only on main records, `apply_amendment` only on amendments and `confirm_extension` only on extensions. Manual actions run through `clm.record.transition`, which hands `confirm_extension` to `clm.amendment.confirm_extension`, and `record_signature` through `clm.record.sign`; voiding (B18) and corrections (spec 1 A39, B19) are not transitions and have their own routes; the system actions map to their commands: `apply_dates` → `clm.record.apply_date_state`, `apply_amendment` → `clm.amendment.apply`. The module also exports `SIGNED_STATES` (spec 1 A9) and the open-amendment predicates (spec 1 A36), so commands, routes and `allowedActions` share one definition.

`deriveDateState(record, today)`, with `today` the UTC date, for main records: a `termination_date` on or before today → `terminated` (only from `active` and `awaiting_effective_date`); else an `effective_date` after today → `awaiting_effective_date`; else an `expiration_date` before today → `expired`; else `active`. The last day of a contract is still `active`.

Completeness guard (`send_to_signature`, `record_signature`): title, record type, owner, company or person, an active non-deleted legal entity of ours with `legal_name` and `address_country`, a primary `contract` document with at least one version (for `record_signature`, the uploaded signed copy counts), and at least one version on every other package document. On an amendment, the parent must still accept it (B16) and a termination amendment needs its Termination Date (B11). An extension is not checked by this guard; `confirm_extension` has its own (B17). Unmet items return `422` with one field error each.

### Alternatives considered

| Alternative | Why rejected |
|-------------|--------------|
| One record per revision, "Create copy" to revise | See spec 1 Alternatives: versions belong inside the record. |
| Signature status as the record status (`finalized`, `signed`) | The lifecycle continues after signature (spec 1 A7). |
| One route per transition action | Every new action in a per-type flow would need a new route and client change (B1). |
| Flag the picked version as the signed copy | Breaks version immutability (B6). |
| Automatic closure on expiry | Expiry does not mean settlement; closure stays a deliberate step. |
| A contracts-owned timer or cron outside the scheduler | Duplicates the platform scheduler and its operational visibility (B5). |
| Undo of signature, an applied amendment or closure | Rewrites recorded facts (B4). |
| Editing the active record's terms plus a signed amendment document | B8: no record of what changed under which signed document. |
| Termination as a direct action on the record | The Termination Letter needs its own document, review and signature; as an amendment it gets them for free (B11). |

## User Stories / Use Cases

- **An account executive** adds the contract document and a price schedule to the Signature Package, orders them, and uploads each version that comes back from the customer with a note.
- **The same account executive** starts review, sends the package for signature after the guard confirms parties and documents, and records the executed scan; the record shows Active (or Awaiting Effective Date) and both package documents show Signed.
- **An office manager** records an NDA signed on paper straight from a draft.
- **A sales manager** starts an amendment of an active contract, changes the value and Expiration Date in it, uploads the Amending Agreement, gets it signed with an Effective Date next month; on that day the parent shows the new value, and its History names the amendment.
- **A sales manager** starts a termination of an active contract, uploads the Termination Letter, records its signature with a Termination Date at the end of next month; the parent shows "Terminates on {date}" and becomes Terminated on that day without anyone touching it.
- **A sales manager** records that the customer used its one-year extension option: starts an extension, sets the new Expiration Date, attaches the notice letter and confirms it without any signature; on its Effective Date the parent shows the new Expiration Date and names the extension in History.
- **An admin** finds that the signed copy recorded on a contract is the scan of another contract, replaces it with the right scan and a reason; the wrong file stays visible as voided, the contract stays Active.
- **An admin** voids an applied amendment that was entered against the wrong contract, with a reason, and then corrects the affected contract's values through a Data Correction.
- **A finance user** closes an expired contract after final settlement, with a closure reason.
- **A sales manager** hands a contract over to a colleague with a note on what is still open; the new owner reads the History.
- **An admin** deletes a record that was imported twice; the action can be undone.

## Architecture

Adds to spec 1's picture:

```mermaid
flowchart LR
  subgraph clm["@open-mercato/clm"]
    API["document, version, transition,<br/>sign, amendment, void,<br/>version replace routes"] --> CMD["commands<br/>document.*, record.transition,<br/>record.sign, amendment.create,<br/>amendment.confirm_extension, amendment.apply,<br/>amendment.void, record.apply_date_state"]
    CMD --> PF["lib/process-flow.ts"]
    CMD --> DB[("clm_records<br/>clm_documents<br/>clm_document_versions")]
    RES["attachment access resolver"]
    W["worker clm-state-sweep"] --> CMD
  end
  subgraph core["@open-mercato/core (unchanged)"]
    ATT["attachmentService"]
  end
  subgraph sched["@open-mercato/scheduler (unchanged, optional)"]
    SCH["schedulerService<br/>daily cron per organization"]
  end
  API -->|store / read| ATT
  CMD -->|persistLink in same tx| ATT
  ATT -. asks .-> RES
  SCH -->|enqueue| W
```

### Commands

Every user command on documents and versions checks the record's `updatedAt` (lock header) and bumps it, so a document change and a transition cannot both succeed against the same state.

| Command | Effect | Undo |
|---------|--------|------|
| `clm.document.create` | Refuses the upload with `503 clm.errors.attachmentGuardUnavailable` while `listUnguardedAttachmentReaders()` is not empty (B9; the same check in `add_version`, `sign` and import). Stores the first file through `attachmentService.createScoped` (owner `clm:contract_record` / record id); its `persistLink` callback, inside the attachment transaction, re-checks the record's expected `updatedAt` and the write rules below, inserts the document and version 1 (`origin = 'upload'`, `text_status = 'pending'`), sets `current_version_id` and bumps the record. The first `contract` document added to the package becomes primary, with `package_order` 0. Emits `clm.document.created` and `clm.document.version_added`. | Soft-deletes the document and version (freshness rule). The stored file is kept. |
| `clm.document.add_version` | Same storage path; locks the document row, inserts version `max + 1` over all its versions (deleted ones included, so numbers are never reused) on an unsigned document and moves `current_version_id`. Emits `clm.document.version_added`. | Soft-deletes the version and points `current_version_id` back at the previous version while it is live, otherwise at the highest live version. |
| `clm.document.update` | Changes `title`, `kind`, `in_signature_package`, `is_primary` of an unsigned document. Promoting demotes the previous primary in its own flushed phase before the promote, because the primary-document partial unique index cannot be deferred. | Restores the before snapshot, demote first. |
| `clm.document.reorder` | Sets `package_order` for the full ordered list of package documents (`422 clm.errors.packageOrderMismatch` when the list differs from the package). | Restores the previous order. |
| `clm.document.delete` | Soft-deletes an unsigned document and its versions. | Restores them. |
| `clm.document.correct_version` | Per B19: requires `clm.correct` and a reason (1 to 2,000 characters, `422 clm.errors.correctionReasonRequired`); the document must be `signed` and the version live and not voided (`409 clm.errors.documentCorrectionNotAllowed`); refused in `cancelled` (`409 clm.errors.recordReadOnly`). Stores the file through `createScoped`; in `persistLink`, with the document row locked, generates the new version's id, then in a first flushed phase sets the void columns and `replaced_by_version_id` (that id) on the wrong version, and in the next phase inserts version `max + 1` with that id (`origin = 'correction'`, `text_status = 'pending'`), copying `is_signed_copy` and `signature_snapshot` from the wrong version, moves `current_version_id` when it pointed at the wrong version, and bumps the record. The void must reach the database before the insert, because the signed-copy partial unique index cannot be deferred. Leaves the document's signature status and `signed_on`, the record's state and every other version unchanged. Emits `clm.document.version_added` and `clm.document.version_replaced`. | Soft-deletes the new version in a first flushed phase, then clears the void columns and `replaced_by_version_id` on the wrong version and points `current_version_id` back, while the record's `updated_at` equals the command's after-state; otherwise 409. The stored file is kept. |
| `clm.record.transition` | Applies one manual action from the table: checks the action is allowed from the current state and the caller holds its feature (`409 clm.errors.invalidTransition`, `403`), runs the guard, writes `state`, `state_changed_at` or `closure_reason` as the action defines. `cancel` on an amendment also recomputes the parent's `in_amendment` (bumping the parent's `updated_at` and emitting `clm.record.updated` on it). Emits `clm.record.state_changed` (`actor: 'user'`) when the state changes. | Per the table's `undoable` column (B4): restores the previous state and fields; for an amendment `cancel`, re-sets the parent's flag under the B4 parent checks. |
| `clm.record.sign` | From `draft`, `in_review` or `in_signature`, runs the completeness guard. With an upload, everything below runs inside `createScoped`'s `persistLink(tx, attachmentId)` callback, in the attachment's transaction (`packages/core/src/modules/attachments/lib/scoped-upload-service.ts`), including `clm.amendment.apply` with its parent lock; with a picked version it runs in one `withAtomicFlush(..., { transaction: true })`. It stores the uploaded executed file as a new version on the primary document (creating the primary `contract` package document when none exists), or creates a signed-copy version referencing the picked version's attachment (B6); writes `signature_snapshot` from the live legal entity and counterparty; sets every package document to `signature_status = 'signed'` with `signed_on`. A main record moves to `deriveDateState`. An amendment moves to `awaiting_effective_date`, or runs `clm.amendment.apply` in the same transaction when its Effective Date is today or earlier or empty (B15). Emits `clm.document.version_added`, `clm.document.created` when a primary was created, `clm.document.signed` per document and `clm.record.state_changed`. | Not undoable (B4). |
| `clm.amendment.create` | Per B14: checks the open-amendment rules with the parent row locked (the partial unique indexes of spec 1 are the backstop), claims a record number, creates the amendment `draft` seeded from the parent, with copies of the parent's counterparty rows (spec 1 A16), sets the parent's `in_amendment` and bumps it. Requires the parent's `updatedAt` (lock header). Emits `clm.record.created` (with `parentRecordId`) and `clm.record.updated` on the parent. | Soft-deletes the amendment and recomputes the flag, only while the amendment is an untouched `draft` and the parent's `updated_at` equals the command's after-state. |
| `clm.amendment.confirm_extension` | Per B17, through the transition route: on an extension in `draft` or `in_review`, checks the Expiration Date and that the parent accepts it with the parent row locked, then moves it to `awaiting_effective_date` or runs `clm.amendment.apply` in the same transaction. Emits `clm.record.state_changed` (`actor: 'user'`). | Not undoable (B4). |
| `clm.amendment.void` | Per B18: requires `clm.correct`, an amendment in `applied` that is not voided, and a reason (1 to 2,000 characters, `422 clm.errors.correctionReasonRequired`). Locks the amendment and the parent, sets the void columns on the amendment and bumps both `updated_at` values (the parent's values do not change). Emits `clm.amendment.voided` and `clm.record.updated` on the parent. | Clears the void columns while both `updated_at` values equal the command's after-state; otherwise 409. |
| `clm.amendment.apply` | Per B16, called by `clm.record.sign`, `clm.amendment.confirm_extension` or by the date job with `auth: null`. Locks parent and amendment rows (scope in the `where`). When the parent accepts: writes the parent, re-evaluates its state, stores `applied_changes`, sets the amendment to `applied`; audit entry on the parent with `sourceAmendmentId`, before and after values and the A38 stamp; emits `clm.amendment.applied`, `clm.record.updated` for the parent, `clm.record.state_changed` for the amendment and, when the parent's state changes, for the parent. When the parent no longer accepts: cancels the amendment with `cancel_reason = 'parent_not_accepting'`, recomputes the parent's flag, emits `clm.record.state_changed` for the amendment (`actor: 'system'`) and `clm.record.updated` for the parent. | Not undoable. |
| `clm.record.apply_date_state` | System command used by the date job: loads the main record with a row lock, computes `deriveDateState`, writes the state and bumps `updated_at` only when it differs. Emits `clm.record.state_changed` (`actor: 'system'`). | Not undoable. |
| `clm.record.update` (spec 1, extended) | After applying the fields, a main record in `awaiting_effective_date`, `active` or `expired` is re-evaluated with `deriveDateState` in the same transaction. On a signed main record the dates can change through `PUT` only while `needs_review` (spec 1 A9), so this re-evaluation happens only during the first review of a signed import; a change emits `clm.record.state_changed` (`actor: 'user'`). Link and legal-entity changes reach the record's unsigned amendments (spec 1 A36). | Restores fields and state, and the propagated amendments' previous values (spec 1 rule). |
| `clm.record.correct` (spec 1 A39) | Re-evaluates a corrected main record in `awaiting_effective_date`, `active` or `expired` with `deriveDateState` in the same transaction, like `update`; a change emits `clm.record.state_changed` (`actor: 'user'`). Waiting amendments are not touched: they apply on their own Effective Date against the corrected values. Corrected links and legal entity reach the record's unsigned amendments (spec 1 A36). | Restores fields and state, and the propagated amendments' previous values (spec 1 rule). |
| `clm.record.reassign_owner`, `clm.record.copy`, `clm.record.delete` (spec 1) | Unchanged; reachable from the workspace UI here. Delete also soft-deletes documents and versions, and refuses applied amendments and their parents (spec 1 A15). | Spec 1. |

Document write rules (one function used by every document command): record `closed` or `cancelled` → `409 clm.errors.recordReadOnly`; document `signed` → `409 clm.errors.documentSigned`; record `in_signature` and the write touches a package document or the package composition → `409 clm.errors.packageFrozen` (B7); record past signature and the write puts a document into the package → `422 clm.errors.packageClosed`; a primary document must stay kind `contract` and in the package (`422`). On an extension amendment the package rules do not apply and no document is required (B17). `clm.document.correct_version` is the only write on a signed document and has its own rules (B19); it runs the same unguarded-reader check before storing.

If `createScoped`'s transaction fails after bytes were stored, it compensates the stored object and rethrows the callback's HTTP error (409/422) unchanged, so there are no rows without files and no files without rows.

Every command above that inserts, soft-deletes or restores a version emits the `clm:contract_document_version` index side effect for it after commit (spec 1 → Events): `document.create`, `add_version`, `correct_version` (the new and the voided version), `document.delete`, `sign` and their undos.

### Date job (`workers/clm-state-sweep.ts`)

- Registration: `setup.ts` `seedDefaults` and `onOrganizationCreated` call `schedulerService.register` with a stable id derived from `clm:state-sweep:<organizationId>` as an RFC 4122 version 5 UUID (version and variant bits set, so the scheduler's `z.uuid()` validators accept it; unit test round-trips the id through them, lesson `deterministic-schedule-ids-must-pass-scheduler-validators`), `scopeType: 'organization'`, `scheduleType: 'cron'`, `scheduleValue: '15 0 * * *'`, `timezone: 'UTC'`, `targetType: 'queue'`, `targetQueue: 'clm-state-sweep'`, payload `{ scope: { tenantId, organizationId } }`, `sourceType: 'module'`, `sourceModule: 'clm'`. Skipped with an info log when `schedulerService` is not registered; registration errors are logged and reported, never fail setup. The target queue is served by the `clm` worker below, so the schedule's `sourceModule` matches the worker's module (the scheduler refuses cross-module queue targets); the worker reads its scope from the scheduler's own scope, not from custom payload keys.
- Worker (`queue: 'clm-state-sweep'`, concurrency 1): first runs `clm.amendment.apply` on due amendments in scope (`relation_type = 'amendment'`, `awaiting_effective_date`, `effective_date <= today`), oldest Effective Date first and, on the same date, terminations before changes and extensions (so a change or extension dated on the Termination Date finds the parent terminated, spec 1 A36), which applies them or cancels those whose parent no longer accepts them; then selects due main records, 100 at a time (`awaiting_effective_date` with `effective_date <= today`; `active` with `expiration_date < today`), and runs `clm.record.apply_date_state` for each, all with `auth: null`. Amendments go first so that a parent extended on the day it would expire stays `active`. A failure on one record is logged with `reportError` and does not stop the batch. Idempotent: a second run finds nothing due.
- `today` comes from one clock provider in `lib/process-flow.ts`, injectable in unit tests.

### Attachment access resolver (`data/attachment-access.ts`)

Exports both `attachmentAccessResolvers` (one resolver, `targetPartition: 'privateAttachments'`, `targetEntity: 'clm:contract_record'`) and `protectedAttachmentTargets` (the same resolver id, partition and entity), as `packages/documents/src/modules/documents/data/attachment-access.ts` does; the attachments generator reads both (`packages/core/src/modules/attachments/generators.ts`). Policy per B9. The generic attachments library and direct-reader routes therefore deny contract files to users without `clm.view`, to every user once the record or document is deleted, and to everyone when the resolver is not registered (protected target without its resolver). Deletes and reassignment through generic routes are denied; contract files change only through `clm` routes, which refuse to store a file while `listUnguardedAttachmentReaders()` (`packages/core/src/modules/attachments/lib/access-readers.ts`) reports an unguarded direct reader.

## Data Models

No changes. Uses `clm_records.state`, `state_changed_at`, `termination_date`, `closure_reason`, `cancel_reason`, the amendment columns (`parent_record_id`, `relation_type`, `amendment_kind` including `extension`, `in_amendment`, `applied_at`, `applied_changes`, the void columns) and the open-amendment indexes, and the whole `clm_documents` and `clm_document_versions` tables (including the version void columns, `replaced_by_version_id` and `origin = 'correction'`) defined in spec 1.

## API Contracts

Conventions as in spec 1 (zod, `openApi`, `requireFeatures`, `runRouteMutationGuards` with `result.runAfterSuccess(id)` after commit, lock header with the **record's** `updatedAt` on every document, version, transition and sign write, `clm.errors.*`). Every route answers `404` when the record (or document, or version) is not in the caller's scope, without revealing existence.

### `GET /api/clm/records` (extension)

Items add `stateSyncPending` (only for main records in `awaiting_effective_date`, `active` or `expired`, whose stored state differs from `deriveDateState` today; always false for other states and for amendments; computed in `hooks.afterList`, no write), `signedOn` (the primary document's), `pendingTermination` (the Effective Date of a signed termination amendment of the record still in `awaiting_effective_date`, else `null`) `applyFailed` (an amendment of the record still in `awaiting_effective_date` with an Effective Date before today, so the daily run of its date has passed without applying it, B16) and `deletable` (false for an applied amendment and for a main record with an applied amendment, voided or not, spec 1 A15; otherwise true). `signedOn`, `pendingTermination`, `applyFailed` and `deletable` come from one grouped query each per page. Detail (`?id=`) also returns `allowedActions` (actions from the table allowed from the current state for the caller's features, including `record_signature` and `confirm_extension`, plus `create_amendment`, `create_termination` and `create_extension` on main records that accept them per B14, `correct` for holders of `clm.correct` on signed records, `void` on applied, unvoided amendments for holders of `clm.correct`, and `delete` for holders of `clm.delete` when `deletable` is true), `openAmendments` on main records (up to two items `{ id, recordNumber, kind, state, effectiveDate }`, oldest first; empty when none), and on amendments `parent` (`{ id, recordNumber, title, state }`), `voided` (`{ at, byUserId, byName, reason }` or `null`; the reason only for `clm.view` holders, who all may see the record) and `proposedChanges`: before apply, on a `change` the amendable fields whose value differs from the parent's current value, on an `extension` only `expirationDate`, on a `termination` only the Termination Date (`terminationDate: { from: parent's terminationDate, to: the amendment's Effective Date }`); after apply, the stored `applied_changes`. The contract value appears in both as `MoneyInput` (`serializeMoney`) or `null`.

### `POST /api/clm/records/:id/amendments` (`clm.manage`)

JSON `{ kind: 'change' | 'termination' | 'extension' }`. Lock header with the **parent's** `updatedAt`. `409 clm.errors.amendmentInProgress` when the open-amendment rules (spec 1 A36) forbid it: another open amendment of the same group (`change` and `extension` together, `termination` alone), or any unsigned amendment; `409 clm.errors.extensionNotApplicable` for an extension of a parent without an Expiration Date; `409 clm.errors.invalidTransition` when the parent's state or kind does not accept it; `409 clm.errors.reviewRequired` when the parent is `needs_review`; `422` when the record is itself an amendment. Response `201 { id, recordNumber, updatedAt, parentUpdatedAt }`.

### `GET /api/clm/records/:id/amendments` (`clm.view`)

The main record's amendments in any state, newest first: `id`, `recordNumber`, `title`, `kind`, `state`, `cancelReason`, `effectiveDate`, `appliedAt`, `voidedAt`, `changedFields`, `ownerName`, `updatedAt`. `changedFields` lists the field names of `applied_changes` for applied amendments and of the current proposed changes for open ones. Same as `GET /api/clm/records?parentRecordId=…` with a narrower item; paged at 100.

### `GET /api/clm/records/:id/documents` (`clm.view`)

Items: `id`, `title`, `kind`, `inSignaturePackage`, `isPrimary`, `packageOrder`, `signatureStatus`, `signedOn`, `currentVersion` (`{ id, versionNumber, fileName, mimeType, fileSize, origin, isSignedCopy, uploadedByUserId, createdAt }`), `versionCount`, `createdAt`. Package documents first in `package_order`, then the others by `createdAt`. Paged at 100.

### `POST /api/clm/records/:id/documents` (`clm.manage`)

Multipart `file` (PDF, DOCX, PNG or JPEG by sniffed type and extension), `kind`, `inSignaturePackage?` (default true for `contract` and `schedule`), `title?` (default: file name without extension), `note?` (≤ 2,000). Lock header. Write rules above. Response `201 { documentId, versionId, isPrimary, updatedAt }`. Upload limits from `attachmentService.validateUpload` (413/422 with translated message). `503 clm.errors.attachmentGuardUnavailable` while an unguarded attachment reader exists (B9); the same applies to the version, sign and import uploads.

### `PUT /api/clm/records/:id/documents/:docId` (`clm.manage`)

JSON `title?`, `kind?`, `inSignaturePackage?`, `isPrimary?`. Lock header. Response `{ updatedAt }`.

### `PUT /api/clm/records/:id/documents/order` (`clm.manage`)

JSON `{ documentIds: uuid[] }`, the full package in the new order. Lock header. Response `{ updatedAt }`. The static `order` segment takes precedence over `[docId]`; document ids are uuids.

### `DELETE /api/clm/records/:id/documents/:docId` (`clm.manage`)

Lock header. Unsigned documents only. Response `{ updatedAt }`.

### `GET /api/clm/records/:id/documents/:docId/versions` (`clm.view`)

Items: `id`, `versionNumber`, `fileName`, `mimeType`, `fileSize`, `note`, `origin`, `isSignedCopy`, `signatureSnapshot` (signed copies only; its counterparty names follow the visibility rule of spec 1 A16), `uploadedByUserId`, `uploadedByName`, `createdAt`, `voided` (`{ at, byUserId, byName, reason, replacedByVersionId }` or `null`); newest first, voided versions included; spec 3 adds the text fields. Never returns `search_text`.

### `POST /api/clm/records/:id/documents/:docId/versions` (`clm.manage`)

Multipart `file` (types as above), `note?`. Lock header. Response `201 { versionId, versionNumber, updatedAt }`.

### `GET /api/clm/records/:id/documents/:docId/versions/:versionId/download` (`clm.view`)

Streams through `attachmentService.readScoped({ expectedOwner: { entityId: 'clm:contract_record', recordId: record.id }, requirePrivatePartition: true, forceDownload: true })`. Voided versions download the same way.

### `POST /api/clm/records/:id/documents/:docId/versions/:versionId/replace` (`clm.correct`)

Document correction (B19). Multipart `file` (types as above), `reason` (1 to 2,000 characters), `note?`. Lock header with the record's `updatedAt`. `403` without `clm.correct`; `404` out of scope; `409 clm.errors.documentCorrectionNotAllowed` when the document is not signed or the version is deleted or already voided; `409 clm.errors.recordReadOnly` in `cancelled`; `422 clm.errors.correctionReasonRequired`; upload limits and `503 clm.errors.attachmentGuardUnavailable` as for other uploads. Response `201 { versionId, versionNumber, replacedVersionId, isSignedCopy, updatedAt }`.

### `POST /api/clm/records/:id/void` (`clm.correct`)

Voids an applied amendment (B18). JSON `{ reason }` (1 to 2,000 characters). Lock header with the amendment's `updatedAt`. `403` without `clm.correct`; `404` out of scope; `409 clm.errors.invalidTransition` when the record is not an amendment in `applied`; `409 clm.errors.amendmentAlreadyVoided`; `422 clm.errors.correctionReasonRequired`. Response `{ id, voidedAt, updatedAt, parentUpdatedAt }`.

### `POST /api/clm/records/:id/transition` (`clm.manage`)

JSON `{ action, closureReason? }` with `action` one of `start_review`, `return_to_draft`, `send_to_signature`, `return_to_review`, `confirm_extension`, `close`, `cancel`. Lock header. `409 clm.errors.invalidTransition` when not allowed from the current state or kind of record (including `send_to_signature` on an extension); `422` field errors from guards (`clm.errors.legalEntityRequired`, `legalEntityInactive`, `counterpartyRequired`, `primaryDocumentRequired`, `packageDocumentEmpty`, `terminationDateRequired`, `terminationAfterExpiration`, `extensionNotLater`, `parentNotAccepting`). For `confirm_extension` the response adds `applied` (true when the extension reached its parent in the same request) and `parentUpdatedAt`. Response `{ state, stateChangedAt, updatedAt }`.

### `POST /api/clm/records/:id/sign` (`clm.sign`)

Multipart `file` (PDF, PNG, JPEG) + `signedOn?` + `note?`, or JSON `{ versionId, signedOn? }` with `versionId` a version of the primary document. Works the same on main records and amendments other than extensions. Lock header. `409 clm.errors.invalidTransition` when not allowed in the current state or on an extension; `409 clm.errors.documentSigned` when the record is already signed; `422` guard errors as above and `clm.errors.signedOnInFuture`. Response `{ state, documentId, versionId, signedDocumentIds, applied, updatedAt }`; `applied` is true when an amendment reached its parent in the same request.

## Internationalization (i18n)

Adds under `clm.*` in all locales: document kinds, signature statuses (`clm.signatureStatus.not_signed|signed`), version origins, tab titles (Details, Contract Package, Documents, History), upload and version texts, action labels (`clm.action.start_review|return_to_draft|send_to_signature|return_to_review|record_signature|confirm_extension|close|cancel|create_amendment|create_termination|create_extension|correct|void|replace_version`, Hand over, Copy, Delete), amendment kinds (`clm.amendmentKind.change|termination|extension`), the extension texts (`clm.extension.start` "Start extension", `clm.extension.help` "Records the use of an extension option in the contract. Only the Expiration Date changes; no signature is needed.", `clm.extension.confirm` "Confirm extension", `clm.extension.confirmHelp` "The new Expiration Date reaches the contract on the extension's Effective Date."), the void dialog (`clm.void.title`, `clm.void.help` "The amendment stays applied and its documents stay available. The contract's values do not change; use Correct data on the contract if they must.", `clm.void.reasonLabel`, `clm.void.chip` "Voided", `clm.void.history` "Voided: {reason}"), the document correction dialog (`clm.versionCorrection.title` "Replace a wrong version", `clm.versionCorrection.help` "The wrong version stays visible as voided. The contract's state, signature and amendments do not change.", `clm.versionCorrection.reasonLabel`, `clm.versionCorrection.voidedChip` "Voided", `clm.versionCorrection.replacedBy` "Replaced by version {number}", `clm.versionCorrection.history` "Version {number} replaced: {reason}"), version origin `clm.versionOrigin.correction`, the Amendments tab, dialog texts (signature summary naming both parties and the package, `clm.signature.packageMarkedSigned` ("All {count} documents of the package will be marked as signed. The file you upload is stored as the signed copy of {primary}."), "Signed documents cannot be changed afterwards", amendment start ("Changes reach the contract on the amendment's Effective Date"), termination letter and date, closure reason, cancel confirmation, handover note help, copy carried / not carried), banners ("Amendment to {number}", "Termination of {number}", "Applied to {number} on {date}", "Not applied: {number} no longer accepts this change"), chips ("Terminates on {date}", "In amendment", "Amendment could not be applied", "State update pending", "Primary", "Signed"), "Legal entity replaced by the default", History labels "System" and "From amendment {number}", and errors `invalidTransition`, `documentSigned`, `packageFrozen`, `packageClosed`, `packageOrderMismatch`, `packageDocumentEmpty`, `primaryDocumentRequired`, `counterpartyRequired`, `legalEntityRequired`, `legalEntityInactive`, `signedOnInFuture`, `terminationDateRequired`, `reviewRequired`, `parentNotAccepting`, `attachmentGuardUnavailable`, `extensionNotApplicable`, `extensionNotLater`, `amendmentAlreadyVoided`, `documentCorrectionNotAllowed` (`amendmentInProgress`, `terminationAfterExpiration` and the correction errors are declared in spec 1).

## UI/UX

Design-system rules as in spec 1. Signature status uses `StatusBadge` (`not_signed` neutral, `signed` success).

### Record workspace (`/backend/clm/records/[id]`)

- **Header**: record number, title, record type, Contract State badge, owner; chips "In amendment" (linking to the open amendment, or to the Amendments tab when two are open), "Terminates on {date}" (pending termination), "Amendment could not be applied" (`applyFailed`) and "State update pending" (`stateSyncPending`, with a tooltip explaining the daily job). Action buttons rendered from `allowedActions`, including "Start amendment", "Start extension" and "Terminate" (all open the amendment dialog with the kind preselected), "Confirm extension" on an extension, "Correct data" and, on an applied amendment, "Void" (both `clm.correct`); "Hand over" (`clm.manage`, every state except `cancelled`), "Copy" (`clm.manage`, main records only), History, "Delete" (shown when `allowedActions` contains `delete`, `useConfirmDialog` naming the state, undo flash; so hidden on applied amendments and on main records with an applied amendment).
- **On an amendment**: a banner "Amendment to {number}", "Termination of {number}" or "Extension of {number}" linking to the parent; after apply "Applied to {number} on {date}"; after a system cancellation "Not applied: {number} no longer accepts this change"; when voided, a "Voided" banner with who, when and the reason.
- **Details** tab (spec 1): editable with the rules of spec 1 A9 (read-only in `cancelled`; only title and description in `closed` and `applied`). On a signed main record the amendable fields are read-only with a "Start amendment" link, and the Effective Date is read-only (both editable while the record needs review); holders of `clm.correct` get "Correct data" (spec 1 A39). On an amendment the counterparty, deal, legal entity and record type are read-only, and a "Proposed changes" panel lists each amendable field whose value differs from the parent (current → new). On a termination amendment the amendable fields are read-only and the panel shows only the Termination Date, entered as its Effective Date. On an extension only the Expiration Date is editable, the panel shows only that, and the Signature Package section is replaced by a note that no signature is needed. Once an amendment is signed or confirmed, its amendable fields and Effective Date are read-only.
- **Amendments** tab (`RecordAmendmentsSection`, main records): every amendment with number, kind, state (with the cancel reason when the system cancelled it, and a "Voided" chip when voided), Effective Date, applied on, changed fields and owner; each row opens the amendment's workspace, where applied amendments show the stored old and new values.
- **Contract Package** tab (`ContractPackageSection`): package documents in order with move up/down buttons (keyboard accessible; reorder sends the full list), each row with title, kind, "Primary" chip, signature status, signed on, current version (number, file, size, uploader, date) and actions: download, upload new version (with note), versions drawer, edit, remove. Actions hide for signed documents and, while `in_signature`, for every package document, with a notice "The package is out for signature. Return it to review to change it." "Add document" is hidden after signature.
- **Documents** tab (`RecordDocumentsSection`): other documents grouped by kind, same row actions.
- **Versions drawer** (`DocumentVersionsDrawer`): every version newest first with number, origin, note, uploader, date, "Signed copy" marker with the frozen party snapshot, download; voided versions stay listed with a "Voided" chip, the reason, who and when, and "Replaced by version {number}". On a signed document, holders of `clm.correct` get "Replace version" on each live, non-voided version.
- **History** tab (spec 1): includes document, version, state, handover and amendment entries; date-driven entries show "System"; changes written by an amendment show "From amendment {number}" with a link.

Dialogs (all `Cmd/Ctrl+Enter` to confirm, `Escape` to cancel):
- **Send for signature**: our legal entity (name, form, registration and tax ids, address), the counterparty, and the package list; unmet guard items listed with links to the field or tab.
- **Record signature** (`RecordSignatureDialog`): upload the executed file or pick a version of the primary document, with an inline preview of the chosen file; signed-on date (default today); note; summary of both parties and the package documents that will become signed, with the explicit statement `clm.signature.packageMarkedSigned` that every package document is marked signed while only the primary document receives the signed copy (B7); the resulting state ("Active" or "Awaiting Effective Date" from the dates; on an amendment "Applied now" or "Applies on {date}", with the proposed changes); warning that signed documents cannot be changed.
- **Start amendment / Start extension / Terminate** (`AmendmentCreateDialog`): kind (preselected by the button), a short explanation of what happens on the Effective Date (for an extension, that only the Expiration Date changes and no signature is needed); on success navigates to the new amendment's workspace, where the user edits the proposed values (or the Termination Date, or the new Expiration Date) and uploads the Amending Agreement, Termination Letter or an optional Extension Letter.
- **Confirm extension** (`ExtensionConfirmDialog`): the parent's current and the new Expiration Date, the Effective Date, and the result ("Applied now" or "Applies on {date}").
- **Correct data** (`RecordCorrectionDialog`, spec 1 UI).
- **Void** (`AmendmentVoidDialog`): the void help text, mandatory reason.
- **Replace version** (`VersionCorrectionDialog`): the version being replaced (number, file, whether it is the signed copy), upload of the correct file with preview, mandatory reason, the help text that the state, signature and amendments do not change.
- **Close**: optional closure reason.
- **Cancel**: confirmation naming the record.
- **Hand over** (`OwnerHandoverDialog`): user picker fed by `GET /api/clm/owners` (spec 1), optional note visible in History.
- **Copy** (`CopyRecordDialog`): what is and is not carried (spec 1 A35), record type override when the source's type is inactive; on success navigates to the new draft with a flash and, when `legalEntityReplaced`, a notice.

All writes go through `useGuardedMutation(...).runMutation(...)` with the record's lock header and `surfaceRecordConflict`.

### Records list (extension)

Main records only (spec 1). State filter covers all nine states of a main record; "State update pending" and "In amendment" chips; row actions add "Copy" and "Hand over" (`clm.manage`); delete in every state, shown only on rows with `deletable` true (spec 1 A15).

### Frontend Architecture Contract

| Route / surface | Server root | Client islands | Data owner |
|-----------------|-------------|----------------|------------|
| `/backend/clm/records/[id]` | `page.tsx` | `RecordWorkspaceClient` and `RecordCorrectionDialog` (spec 1), `ContractPackageSection`, `RecordDocumentsSection`, `RecordAmendmentsSection`, `DocumentVersionsDrawer`, `RecordStateActions`, `RecordSignatureDialog`, `AmendmentCreateDialog`, `ExtensionConfirmDialog`, `AmendmentVoidDialog`, `VersionCorrectionDialog`, `OwnerHandoverDialog`, `CopyRecordDialog` | record, document, version, version replace, transition, sign, amendment, void, correct, reassign-owner, copy routes |

`"use client"` ledger: the twelve new islands above (action state, dialogs, upload, ordering). Each under 300 lines; no editor, chart or browser SDK; ordering uses buttons, not a drag-and-drop library. Budgets as in spec 1.

## Configuration

No new environment variables. Uses existing attachment upload limits. The date job needs the scheduler module (registered in the default app); without it, states move only on metadata save and `stateSyncPending` shows the lag.

## Migration & Compatibility

No migration. New API routes, the attachment resolver and protected-target registration, the queue `clm-state-sweep` and the per-organization schedule registration are additive and become STABLE on release. Event ids `clm.record.state_changed`, `clm.document.*` were declared in spec 1 and are first emitted here. Organizations that existed before the module was enabled get the schedule through `yarn mercato seed:defaults --module clm` (spec 1 → Migration & Compatibility); new organizations get it through `onOrganizationCreated`. The schedule id is stable, so re-runs upsert.

## Implementation Plan

1. `lib/process-flow.ts` (table, `deriveDateState`, guard, clock provider) with exhaustive unit tests for every action from every state and every date combination.
2. `data/attachment-access.ts` resolver and protected target per B9; the unguarded-reader check before uploads. Test: unit tests that a user without `clm.view` is denied, a holder is allowed `read`, `render`, `metadata` and `export`, a file of a deleted record or document is denied, `reassign` and `delete` are denied; with the resolver unregistered and the protected target registered, every action is denied; an upload is refused while `listUnguardedAttachmentReaders()` returns a module.
3. Document commands and routes. Test: TC-CLM-011.
4. `clm.record.transition` and route; `allowedActions`; update re-evaluation. Test: TC-CLM-012, TC-CLM-015.
5. `clm.record.sign` and route. Test: TC-CLM-013.
6. `clm.amendment.create`, `clm.amendment.apply`, the amendments routes, amendment rules in `lib/process-flow.ts`, the amendable-field lock in `clm.record.update`. Test: unit tests for apply (each amendable field, termination, parent no longer accepting), the open-amendment rules (each combination of kind and signed or unsigned state), the `in_amendment` recompute on apply, cancel and delete, and the same-day ordering of a termination and a change; TC-CLM-023, TC-CLM-024.
7. Date job: worker (amendments first, then main records), `apply_date_state`, scheduler registration, `stateSyncPending`. Test: worker unit tests with an injected clock (each due case, an extension applied on the expiry day keeps the parent `active`, idempotency, a failing record does not stop the batch, `auth: null` audit entry; a parent closed or expired before a termination's date gets the termination cancelled by the system with `cancelReason = 'parent_not_accepting'`, `inAmendment` recomputed, one audit entry visible in both Histories and no error report, and a second run changes nothing; a change dated on the Termination Date is cancelled after the termination applies; a simulated database failure during apply leaves the amendment waiting, sets `applyFailed` from the next day, and the next run retries; `stateSyncPending` only on main records in date-driven states); TC-CLM-014.
8. Delete through the UI, with the applied-amendment exceptions (spec 1 A15); resolver behaviour after delete. Test: TC-CLM-016.
9. Extensions: kind, `confirm_extension`, `clm.amendment.confirm_extension`, the field locks. Test: unit tests for the extension guard and its place in the open-amendment rules and the same-day ordering; TC-CLM-027.
10. Void of applied amendments: route, `clm.amendment.void`, undo. Test: TC-CLM-028.
11. Document correction: route, `clm.document.correct_version`, undo, voided versions in lists and the resolver. Test: TC-CLM-029.
12. Data Correction end to end (route, command and dialog from spec 1) on signed fixtures. Test: TC-CLM-026.
13. Workspace tabs (including Amendments), dialogs and list extensions; i18n. Test: TC-CLM-017.

### Integration test coverage (Playwright, `packages/clm/src/modules/clm/__integration__/`)

Self-contained as in spec 1 (own record types, legal entities, CRM records, users, records, small generated PDF/DOCX/PNG fixtures, cleanup in `finally`). Date-driven moves that need time to pass are covered by worker unit tests with an injected clock. This spec owns TC-CLM-011 to 017, 023, 024 and 026 to 029 (026 and 028 test spec 1's Data Correction and delete exceptions, first testable here).

| Id | Covers |
|----|--------|
| TC-CLM-011 | Documents and versions API: create a `contract` package document (PDF) that becomes primary, a `schedule` (DOCX) and a `supporting` document outside the package; promoting another primary demotes the first; add a version with a note (number 2, `currentVersion` moves); list documents in package order then others; list versions; reorder the package, mismatched list → 422; edit kind and title; undo of a document create removes the document and its version; undo of an add-version points `currentVersion` back at version 1; delete an unsigned document and undo; other file types → 422; stale lock → 409; download as a `clm.view` holder, 403 for a user without `clm.view` and 404 for a user of another organization; generic attachment routes deny the user without `clm.view` too; every document and version route (list, create, edit, order, delete, versions) on a record of another organization → 404. |
| TC-CLM-012 | `POST /api/clm/records/:id/transition` pre-signature: `start_review`, `return_to_draft`; `send_to_signature` → 422 per missing item (no legal entity, inactive entity, no counterparty, no primary document, empty package document) and success when complete; while `in_signature` a new version, edit, reorder or removal of a package document → 409 `packageFrozen`, a non-package document still accepts versions; `return_to_review` unfreezes; undo of `send_to_signature`; `cancel` from `in_signature`; cancelled record: `PUT`, document writes and reassign-owner → 409 `recordReadOnly`; undo of `cancel` restores the state; invalid actions → 409; user without `clm.manage` → 403; a transition on a record of another organization → 404; `clm.record.state_changed` carries `from`, `to`, `actor: 'user'`. |
| TC-CLM-013 | `POST /api/clm/records/:id/sign`: from `in_signature` with an uploaded scan and no Effective Date → `active`, the primary gets a `signed_copy` version with `signatureSnapshot`, every package document is `signed` with `signedOn` while only the primary has a signed-copy version; afterwards the Effective Date cannot be changed (409 `effectiveDateLocked`); with a future Effective Date → `awaiting_effective_date`; with a past Expiration Date → `expired`; picking an existing version creates a new signed-copy version on the same attachment; from `draft` with no documents creates the primary document (paper path); guard failures → 422; future `signedOn` (beyond UTC today + 1) → 422; second record signature → 409; on a signed document new version, edit and delete → 409 `documentSigned`; editing the legal entity afterwards leaves the snapshot unchanged; user without `clm.sign` → 403; signing a record of another organization → 404. |
| TC-CLM-014 | Date-driven state: the per-organization schedule is registered in the scheduler (listed by its jobs API with queue `clm-state-sweep`) and can be triggered through the scheduler API with its generated id; triggering it on current fixtures changes nothing (idempotent) and leaves `stateSyncPending` false, also on `draft`, `closed` and amendment records; on a signed, reviewed `active` record, `PUT` moving the Effective Date → 409 `effectiveDateLocked` and the state is unchanged; a record signed with a past Expiration Date is `expired` and an applied extension amendment brings it back to `active` (covered with TC-CLM-023); a `closed` record's dates do not change its state. Re-evaluation after a direct date edit on a signed record that still needs review is covered by spec 3 (TC-CLM-019), where such records first exist. |
| TC-CLM-015 | Post-signature editing and closing: on a reviewed active record `PUT` changing the value (amount or currency), Expiration Date or notice period → 409 `amendmentRequired` and the Effective Date → 409 `effectiveDateLocked`, while title and description change and History shows before and after; a record type change after signature → 409; `close` from `active`, `expired` and `terminated` with a reason; from `in_review` → 409; a closed record accepts a `PUT` of title and description, rejects a `PUT` of any other field and document writes (409), and accepts reassign-owner and copy. |
| TC-CLM-016 | `DELETE /api/clm/records` on active and closed records: requires `clm.delete` (403 otherwise), stale lock → 409, the record disappears from list and detail, undo restores it with its state, documents and versions; after delete the version download route → 404 and the generic attachment route denies the file. |
| TC-CLM-017 | UI: workspace tabs; add the contract document and a schedule to the package and reorder them; upload a new version with a note and see it in the versions drawer; start review, open Send for signature and see the unmet items, complete them and send; record the signature through the dialog and see the Active badge and Signed chips with no upload action left on signed documents; the value field is read-only with a "Start amendment" link; start an amendment, change the value, upload the Amending Agreement, record its signature and see the parent's new value, the Amendments tab row and "From amendment" in History; hand over with a note and see it in History; copy the record and land on the new draft; start a termination with a future date, record its signature and see the "Terminates on" chip; close an expired fixture; delete with confirmation and undo. |
| TC-CLM-023 | Change amendment API: `POST /api/clm/records/:id/amendments` on an active record creates a `draft` amendment with a new record number, the parent's links, type, legal entity and values, and sets the parent's `inAmendment`; a second change, or a termination while the change is unsigned → 409 `amendmentInProgress`; on a `draft` parent or on an amendment → 409/422; on a `needs_review` parent → 409; a create on a parent of another organization → 404; changing counterparty or legal entity on the amendment → 409 `amendmentFieldLocked`; changing the parent's company through `PUT` while the draft amendment is open gives the amendment the new `companyId` and counterparty name with an entry in its History, and undo of that `PUT` restores the old company on both, while a signed amendment waiting for its date keeps the old company; detail returns `parent`, `proposedChanges`, and on the parent `openAmendments`; a change signed with a future Effective Date rejects a `PUT` of its value or Effective Date with 409 `amendmentSigned`, and a termination can then be created next to it; signing with a past Effective Date applies it at once (`applied: true`): the parent gets the new value and Expiration Date, `inAmendment` is false, the amendment is `applied`, `clm.amendment.applied` carries the changed field names, the parent's audit entry names the amendment, and the amendment's detail and the amendments list still show the old and new values (`applied_changes`); a value-only amendment of an `expired` parent with an Effective Date after the parent's Expiration Date saves and applies (no date-range error); an amendment Expiration Date before the parent's Effective Date → 422 `dateRangeInvalid`; undo of an amendment `cancel` after a new amendment was created → 409 `amendmentInProgress`; undo of the parent's delete restores only the amendments that delete removed; signing with a future Effective Date leaves it `awaiting_effective_date` and the parent unchanged; an amendment extending an expired parent brings it back to `active`; `cancel` of the only open amendment clears the flag; undo of create on an untouched draft removes it; `GET /api/clm/records` without `relationType` does not list amendments and `parentRecordId` does; deleting a parent whose amendments are not applied deletes them with it; copying an amendment → 422. |
| TC-CLM-024 | Termination amendment API: create with `kind: 'termination'` on an active record; a `PUT` changing its value or Expiration Date → 409 `amendmentFieldLocked`, and `proposedChanges` lists only `terminationDate`; `send_to_signature` without a Termination Date → 422 `terminationDateRequired`; a date after the parent's Expiration Date → 422; signed with today's date the parent becomes `terminated` with `terminationDate` set and a `state_changed` event; signed with a future date the parent shows `pendingTermination` and stays `active`, its Termination Date can no longer be changed (409 `amendmentSigned`), and a `change` amendment can now be created, signed with an earlier Effective Date and applied while the termination keeps waiting (`inAmendment` stays true until both are closed); deleting that waiting amendment clears `pendingTermination` and, with no other open amendment, `inAmendment`; on an `expired` parent the termination kind → 409; the records list returns `pendingTermination` for the parent. The date-dependent cases (system cancellation, same-day ordering, failure and retry) are worker unit tests in step 7. |
| TC-CLM-026 | Data Correction (spec 1 A39): on a signed, reviewed `active` record, `POST /api/clm/records/:id/correct` as a default employee → 403; as an admin without `reason` or with a blank reason → 422 `correctionReasonRequired`; as an admin with a reason correcting several fields at once (value, Expiration Date, deal, record type, description) → 200 with `changedFields` listing them, the new values in detail, an audit entry with the reason and before and after values of each field, `clm.record.corrected`, and the counterparty rows refreshed; a future Effective Date in a correction → `state: 'awaiting_effective_date'` with a `state_changed` event (`actor: 'user'`); values equal to the stored ones → 422 `correctionNoChanges`; an inactive currency or a too-precise amount → 422 as on update; a stale lock → 409; on a `draft` or `cancelled` record → 409 `correctionNotAllowed`; on a `closed` record the Expiration Date and the Termination Date of a terminated-then-closed record are corrected; on an applied amendment title and record type are corrected while its value → 422 `correctionFieldNotAllowed`, and the parent is unchanged; a record of another organization → 404; undo restores every corrected field and the previous state. UI: the admin sees "Correct data" on the Details tab, changes two fields, submits with a reason and sees the new values and the History entry with the reason and both fields; the employee does not see the action. |
| TC-CLM-027 | Extension amendment: on an active parent with an Expiration Date, `POST /api/clm/records/:id/amendments` with `kind: 'extension'` creates a `draft` "Extension of {number}"; on a parent without an Expiration Date → 409 `extensionNotApplicable`; a second extension, or a change while it is open → 409 `amendmentInProgress`, while a termination waiting with its signature does not block it; a `PUT` of its value or notice period → 409 `amendmentFieldLocked`, of its Expiration Date succeeds and `proposedChanges` lists only `expirationDate`; `send_to_signature` → 409 `invalidTransition` and `POST /sign` → 409; `confirm_extension` with an Expiration Date not later than the parent's → 422 `extensionNotLater`; `confirm_extension` by a user without `clm.manage` → 403; confirmed without any document and with a past Effective Date it applies at once (`applied: true`): the parent gets the new Expiration Date, an `expired` parent becomes `active`, the History of both names the extension; confirmed with a future Effective Date it waits in `awaiting_effective_date` and a `PUT` of its Expiration Date → 409 `amendmentSigned`; an Extension Letter can be added as a `supporting` document before and after confirmation; a confirm on a record of another organization → 404. |
| TC-CLM-028 | Applied amendments and delete: `DELETE` of an applied amendment → 409 `appliedAmendmentNotDeletable` for an admin and for a test role holding `clm.delete` without `clm.correct`, and 403 for the default employee (no `clm.delete`); `DELETE` of its parent → 409 `recordHasAppliedAmendments`; `DELETE` of an amendment waiting in `awaiting_effective_date` still succeeds and undo restores it. Void: `POST /api/clm/records/:id/void` as an employee → 403; without a reason → 422 `correctionReasonRequired`; on a `draft` or `awaiting_effective_date` amendment → 409; as an admin with a reason → 200, the amendment stays `applied` with `voided` set, its documents still download, the parent's values and state are unchanged, both Histories show the entry, `clm.amendment.voided` is emitted; a second void → 409 `amendmentAlreadyVoided`; the parent's delete is still refused; a stale lock → 409; another organization → 404; undo clears the void. |
| TC-CLM-029 | Document correction: on a signed record whose primary document has a signed copy, `POST .../versions/:versionId/replace` as an employee → 403; without a reason → 422; on an unsigned document → 409 `documentCorrectionNotAllowed`; as an admin with a reason and the correct PDF → 201: the new version (`origin: 'correction'`) is the signed copy with the same `signatureSnapshot` and the document's current version; the wrong version is listed with `voided` (reason, replacement id) and still downloads for a `clm.view` holder; the record's state, `signedOn`, signature status and amendments are unchanged; replacing the already voided version → 409; a stale lock → 409; another organization → 404; undo removes the new version and restores the wrong one as signed copy and current. UI: the admin replaces a version from the versions drawer and sees the "Voided" chip and the History entry with the reason. |

## Edge Cases & Failure Scenarios

| Scenario | What the user sees |
|----------|-------------------|
| Send for signature without an active legal entity | Field error on "Our legal entity" with a link to settings for admins. |
| Legal entity deactivated between opening the dialog and confirming | 422 `legalEntityInactive`; the dialog stays open with the error. |
| A document is uploaded while another user sends the package for signature | One of the two writes gets 409 (both carry the record `updatedAt`; uploads re-check inside `persistLink`). |
| A version must be added to a package document while out for signature | 409 `packageFrozen`; the UI explains to return the record to review. |
| Mistaken pre-signature move or cancel | Undo from the flash right after the action. |
| Wrong executed file recorded, or a wrong version in the signed package | Sign has no undo. A holder of `clm.correct` replaces the version with the right file and a reason (B19); the wrong version stays visible as voided, the record keeps its state, signature data and amendments. |
| Signature recorded with a wrong Effective Date or other wrong data | `PUT` cannot change it (spec 1 A9) and no amendment can change the Effective Date. A holder of `clm.correct` (admins by default) uses "Correct data" with a mandatory reason (spec 1 A39); the state is re-evaluated, History shows the reason and the fields, and undo is available. |
| Date job did not run (scheduler disabled, worker down) | Records keep their stored state; list and header show "State update pending"; the next run or the next metadata save fixes it. |
| User edits a record while the job moves it | The user's save gets the conflict dialog and reloads the new state. |
| A second amendment is needed while one is open | Allowed when the open one is a signed termination waiting for its date and the new one is a `change` or `extension`, or when the open one is a signed change or confirmed extension and the new one is a termination. Otherwise 409 `amendmentInProgress`: the header links to the open amendment, which must be signed, applied or cancelled first (spec 1 A36). |
| A change is signed while a termination waits, with an Effective Date on or after the Termination Date | On that date the termination applies first and the change is cancelled by the system ("Not applied"). |
| Terms edited on a signed amendment | 409 `amendmentSigned`; what the parent receives is exactly what was signed. |
| Parent's company, person, deal or legal entity changed (edit or Data Correction) while an amendment is open | An unsigned amendment takes the new value in the same save, and its History shows the entry; an amendment already signed or confirmed keeps the parties it was signed with (spec 1 A36). |
| Signed termination must be called off | Not possible as an action; an admin deletes the waiting amendment (undoable), and the History keeps both steps. |
| Parent closed, terminated, or (for a termination) expired before an amendment's Effective Date | On that date the system cancels the amendment ("Not applied: the contract no longer accepts it" in both histories); the parent's "In amendment" chip disappears. |
| Parent deleted while an amendment waits | The amendment is deleted with it; undo of the delete restores both. A parent that has an applied amendment cannot be deleted (409 `recordHasAppliedAmendments`). |
| Applied amendment entered against the wrong contract or by mistake | It cannot be deleted (409 `appliedAmendmentNotDeletable`). An admin voids it with a reason (B18) and corrects the parent's values with a Data Correction; both steps show in History. |
| Customer exercises an extension option | "Start extension", set the new Expiration Date, optionally attach the notice letter, "Confirm extension"; no signature or package (B17). |
| Extension confirmed with the wrong Expiration Date | Frozen after confirmation (409 `amendmentSigned`). Before its Effective Date an admin deletes the waiting extension and a new one is started; after it applied, a Data Correction fixes the parent and, if needed, the extension is voided. |
| Apply fails for a technical reason | The amendment keeps waiting, the error is reported, the parent shows "Amendment could not be applied", and the next daily run retries. |
| Typo in a signed record's value or Expiration Date | A Data Correction by a holder of `clm.correct` (spec 1 A39); an amendment is for new agreements only. |
| Extension applied on the day the parent would expire | The job applies amendments before date moves, so the parent stays `active`. |
| Closed record needs a new owner or a better title | "Hand over" works, and title and description stay editable; other fields only through a Data Correction. |
| Copy of a record whose company is no longer visible | The link id is carried; the snapshot falls back to the source's snapshot name. |
| Delete undone after the record was changed again | 409 with an explanation. |
| Upload exceeds limits or wrong type | 413 or 422 with a translated message; nothing stored. |
| Encrypted (password-protected) PDF | Stored and downloadable; text handling in spec 3. |

## Risks & Impact Review

### Data integrity failures

Document and version writes go through `createScoped`, whose `persistLink` runs in the same transaction as the attachment row and re-checks the record's `updatedAt`, state and write rules, so an upload and a transition cannot both succeed against the same state. Sign is one transaction covering the version, every package document and the state. `apply_date_state` locks the record row and writes only on change. The partial unique indexes on the primary document and the signed copy are the backstop.

### Cascading failures and side effects

Nothing subscribes to the lifecycle events yet. Attachment storage errors fail the request without partial rows. Scheduler outages delay date-driven moves but never block user actions.

### Tenant and data isolation

Every route checks the record, document and version in the caller's tenant and organization. The resolver evaluates references in the caller's scope only. The date job carries its scope in the payload and processes only that organization.

### Migration and deployment

No migration. Disabling the module leaves stored files, rows and the schedule registration in place (the schedule's queue then has no consumer); the README documents unregistering it.

### Operational

Storage grows because files are never hard-deleted; a signed copy picked from a version adds no bytes. The date job touches only due records, typically a handful per organization per day.

### Risk register

#### Signed-copy immutability bypass
- **Scenario:** A signed document or one of its versions changes after signature through an API, a generic attachment route, an undo or a bug in a new code path.
- **Severity:** High
- **Affected area:** Legal integrity of the record.
- **Mitigation:** One write-rule function used by every document command; versions are insert-only (text and void columns excepted); the only write on a signed document is the document correction, which needs `clm.correct` and a reason, never removes or changes the wrong version's file or metadata, and is audited (B19); sign is not undoable; generic attachment write actions are denied by the resolver; partial unique index on the live signed copy; TC-CLM-013 and TC-CLM-029 check every write path against a signed document.
- **Residual risk:** Database-level edits by administrators remain possible; a holder of `clm.correct` can replace a signed file, visibly.

#### Date-job failures leaving stale states
- **Scenario:** The scheduler is disabled or the worker fails; records stay `awaiting_effective_date` or `active` after their dates, and lists and CRM tabs show the wrong state.
- **Severity:** Medium
- **Affected area:** Lists, filters, CRM tabs, later reminders.
- **Mitigation:** Daily idempotent job per organization; per-record failures do not stop the batch and are reported; re-evaluation on every metadata save; `stateSyncPending` in list and detail makes the lag visible.
- **Residual risk:** Filters by state can be off by up to a day, or longer while the scheduler is down.

#### Amendment applied to the wrong state of the parent
- **Scenario:** Two changes race for the same field, or an amendment overwrites a value that changed after it was created.
- **Severity:** Medium
- **Affected area:** Accuracy of the parent's commercial terms.
- **Mitigation:** At most one open change or extension, one open termination and one unsigned amendment per parent (three partial unique indexes); the parent's amendable fields are locked outside amendments and corrections, and a signed or confirmed amendment's terms are frozen (spec 1 A9); apply locks both rows and writes only fields that differ; same-day amendments apply terminations first; History on the parent names the amendment.
- **Residual risk:** Fields that are not amendable (title, description, links) can still change on the parent while an amendment is open, by design.

#### Amendment never applied
- **Scenario:** The scheduler is down or apply fails for a technical reason, and a signed amendment stays waiting.
- **Severity:** Medium
- **Affected area:** Parent terms, termination.
- **Mitigation:** The job retries every day; technical failures are reported; `applyFailed` and the "Amendment could not be applied" chip make it visible. An amendment whose parent can no longer take it is cancelled by the system instead of being retried (B16).
- **Residual risk:** Until the job succeeds, the parent shows the old terms.

#### Contract files exposed beyond record viewers
- **Scenario:** Files become readable through generic attachment routes or survive deletion.
- **Severity:** High
- **Affected area:** Attachments library, direct-reader routes.
- **Mitigation:** Owner resolver plus protected target, so files stay denied when the resolver is missing; uploads refused while an unguarded direct reader exists (B9); contracts-only write paths; TC-CLM-011 and TC-CLM-016.
- **Residual risk:** Organization-wide visibility for `clm.view` holders (spec 1 A6, confirmed). The attachments row keeps the original file name in plaintext (`attachments.file_name` is not in the attachments encryption map), and when OCR is enabled for the `privateAttachments` partition (`requiresOcr`, default from the attachments OCR setting) the attachments module stores extracted content under its own encryption rules. Contract file names should not carry personal data; operators who need it encrypted end to end extend the attachments encryption map.

#### Package changed while out for signature
- **Scenario:** A version is replaced after the package was sent, and the signed file no longer matches what the system holds.
- **Severity:** Medium
- **Affected area:** Signature accuracy.
- **Mitigation:** Package freeze in `in_signature` (B7); the signature dialog shows the package that will be marked signed.
- **Residual risk:** Paper signatures recorded from `draft` or `in_review` skip the freeze by design (B3).

#### Wrong signed file or date recorded
- **Scenario:** The wrong scan is recorded as the executed copy.
- **Severity:** Medium
- **Affected area:** User experience, record accuracy.
- **Mitigation:** The dialog previews the chosen file, summarizes the parties and states which documents become signed. A wrong signed copy is replaced through the document correction (B19) and wrong data through the Data Correction (spec 1 A39), both admin-only with a reason, without touching the state.
- **Residual risk:** The wrong file stays in the record as a voided version, by design.

#### Applied amendment removed or reverted
- **Scenario:** An applied amendment is deleted (alone or with its parent) or silently changed, so the parent's current terms lose their source.
- **Severity:** High
- **Affected area:** Legal traceability of the parent's terms.
- **Mitigation:** Delete refuses applied amendments and parents that have one, for every user (spec 1 A15); a signed or confirmed amendment's terms are frozen; void keeps the amendment, its documents and `applied_changes` and only adds who, when and why (B18); a correction of an applied amendment is limited to title, description and record type (spec 1 A39); TC-CLM-028.
- **Residual risk:** A contract with an applied amendment can never be deleted in the product; erasure of personal data waits for the retention capability (spec 1 Risks).

#### Extension confirmed without authority
- **Scenario:** A user confirms an extension the customer never exercised; nothing is signed to show it.
- **Severity:** Medium
- **Affected area:** Contract end date, renewals.
- **Mitigation:** `confirm_extension` needs `clm.manage` and an Expiration Date later than the parent's; the confirming user, time and values are in both Histories; an optional Extension Letter can carry the notice; the extension is frozen after confirmation.
- **Residual risk:** No evidence is required by the system; per-type rules can later require a document before confirmation.

## Final Compliance Report — 2026-12-09

### AGENTS.md files reviewed
- `AGENTS.md` (root), `packages/core/AGENTS.md`, `packages/core/src/modules/attachments/AGENTS.md`, `packages/queue/AGENTS.md`, `packages/scheduler` (registration API), `packages/core/src/modules/warranty_claims` (sweep precedent), `packages/ui/AGENTS.md`, `.ai/specs/AGENTS.md`, `.ai/qa/AGENTS.md`, `packages/documents` (resolver precedent).

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Optimistic locking on writes | Compliant | Record lock header on every document, version, version replace, transition, sign, void and correction write; the system command locks the row. |
| root AGENTS.md | Tenant and organization scoping | Compliant | Routes, resolver, commands, job payload. |
| root AGENTS.md | Integration tests ship with the feature | Compliant | TC-CLM-011..017, 023, 024, 026..029 (026 and 028 cover spec 1's Data Correction and delete exceptions, first testable with signed records and applied amendments); time-dependent moves in unit tests. |
| root AGENTS.md | Non-`CrudForm` writes via `useGuardedMutation` + `surfaceRecordConflict` | Compliant | Workspace sections and dialogs. |
| root AGENTS.md | Error reporting in catches that record errors | Compliant | Job per-record failures and schedule registration call `reportError`. |
| packages/core AGENTS.md | Writes through commands; side effects after commit | Compliant | Including the system command. |
| packages/core AGENTS.md | Custom write routes use `runRouteMutationGuards` | Compliant | All action routes. |
| packages/core AGENTS.md | Soft-optional peers | Compliant | Scheduler via `hasRegistration`. |
| packages/queue AGENTS.md | Workers idempotent | Compliant | The sweep writes only on change. |
| attachments AGENTS.md | Use the `attachmentService` DI contract, no direct Attachment reads | Compliant | |
| attachments AGENTS.md | Owner access for module-owned files; owner modules check `listUnguardedAttachmentReaders()` before storing | Compliant | B9: resolver, protected target, unguarded-reader check. |
| packages/core AGENTS.md | Index side effects on every write path | Compliant | Version side effects on create, add version, delete, sign and undos. |
| DS rules | Semantic status tokens, dialogs with keyboard handling | Compliant | |

### Internal consistency check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Uses spec 1 columns only. |
| API contracts match UI/UX | Pass | `allowedActions` drives the header. |
| Commands defined for all mutations | Pass | |
| Risks cover all write operations | Pass | |

### Non-compliant items

None against repository rules. Decisions marked "Default" (B1, B3, B4, B5 mechanism, B6, the B7 freeze, the B9 action set, B10, B12, B14, B15, B16 apart from the confirmed system cancellation, the B17 confirm path, and void as columns plus the blocked parent delete in B18) are open to change.

### Verdict

Approved for implementation after spec 1, once the defaults are confirmed or adjusted.

## Changelog

### 2026-12-09
- Specification, spec 2 of 4.
