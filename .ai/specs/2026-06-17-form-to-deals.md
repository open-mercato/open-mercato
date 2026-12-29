# Form-to-Deals — generic Forms→CRM-deal intake bridge (`form_to_deals` module)

> **Status:** Draft — Q1–Q3 proposed. Forms and Customers approval and readiness re-review are pending. File projection also requires Attachments approval.

## TLDR

> **Positioning:** a thin, generic **Forms→deal bridge** — on `forms.submission.submitted` it creates a CRM `Person` + `Deal` in an admin-configured pipeline, with field mapping, CV/file attachment, consent gating, idempotency, and per-channel source attribution. Recruitment (an ATS-lite candidate funnel) is the lead use case; the same module serves lead/partner/RFP intake by binding a different form to a different pipeline.

## Design decisions for review (Q1, Q2)

### Q1 — Read only the answers named by the binding

**Author's proposed decision, awaiting Forms maintainer approval.** Add a Forms-owned, server-only DI service, `formsProjectionReader`. Its sole authorized caller is the `form_to_deals` persistent subscriber for `forms.submission.submitted`. The erasure subscriber uses the map and CRM links and needs no answers.

- **Caller.** Register and resolve the reader in a private child scope created for that subscriber's queued invocation. The Forms registrar binds the reader to the invocation's submission ID and trusted event scope. Require a system context with explicit `auth: null` and no request. Reject a user, portal or API-key principal, a request context, and an absent subscriber binding before lookup or decryption. Keep the registrar out of root/request DI. Test that only the submitted subscriber calls the registrar and that no HTTP handler, AI tool, MCP tool or command can reach it, directly or through a helper. The consumer literal alone conveys no authority.
- **Scope and inputs.** Using the emitter's trusted tenant and organization as lookup constraints, load the live `FormSubmission` by `(id, tenantId, organizationId)`. Take the projection scope only from that persisted row. Missing scope, wrong tenant, wrong organization and unknown ID yield the same `NOT_FOUND`, without answers or identifying details. The proposed `readSubmissionMetadata()` on that bound reader returns only `{ tenantId, organizationId, formId, distributionId }`: take the form from the scoped pinned version and, for an invitation subject, the optional distribution ID from the same-scope invitation. This read does not decode a revision. Require submitted, non-anonymized data before projecting answers.
- **Answer contract.** Proposed `readProjectedAnswers({ submissionId, tenantId, organizationId, fieldKeys, consumer: 'form_to_deals' }) → Record<string, unknown>`. Match all three IDs to the bound invocation and repeat the scoped row lookup. Resolve its pinned version in that scope and its current revision by revision ID, submission ID and organization. The subscriber derives `fieldKeys` solely from the active binding's `field_map`: mapped identity and custom-field **answer** keys, consent key and file key. Accept only distinct, literal top-level keys declared by that version. Reject wildcards, path expressions and extra arguments such as `auth`, `viewerRole` or `unsliced`. Decode inside Forms and return only present, requested own properties. No full payload, revision, actor list or file bytes crosses this boundary. Today's `getCurrent` returns empty answers without a role or active actor. An explicit `viewerRole` grants a role's visible fields independently of the binding. Keep `unsliced: true` exclusive to the existing consent projector.
- **Audit before disclosure.** Today's `auditAccess` forwards only admin reads with a viewer ID. Add a projection branch through the Forms access-audit logger. For each successful answer read (including an empty selection or a retry), commit one `forms_form_access_audit` row before releasing the result. Use the existing organization, submission, revision, `accessPurpose: 'view'` and UUID `accessedBy` fields. Reserve `daff8850-1541-59a2-a322-0d5b3e45d8ce` as the Forms audit actor for `system:form_to_deals` (`accessed_by` is a UUID column). Add optional `surface` and `fieldKeys` to the audit event and nullable `surface` (text) and `field_keys` (JSON array) columns. Store `surface='projection'` and the sorted keys actually returned, with no answer values, IP or user agent. Use the logger's synchronous persist-and-flush path for this surface even when admin audit batching is enabled. A failed audit write releases no answers and is retryable.

### Q2 — Reserve the deal primary key before any Customers write

**Author's proposed decision, awaiting Customers maintainer approval.** The bridge owns the submission-to-deal map and its immutable planned `deal_id`. Customers owns the deal and its primary key constraint. Today neither `dealCreateSchema` nor the create command accepts a planned ID.

1. For an eligible submission, generate a random UUID and commit the `pending` map as the **first durable projection write**, before creating even a Person. Use `INSERT ... ON CONFLICT (tenant_id, submission_id) DO NOTHING`, then re-read by tenant, organization and submission. Both workers use the stored ID, discarding any losing candidate. A conflict with no row in scope is an error. UUIDv5 over a namespace plus tenant/submission would also converge, but makes the namespace and input encoding a permanent contract. The map already has to persist progress, so store a random ID once.
2. On every pending replay, check the planned ID **before any new Customers write**. A proposed Customers-owned internal lookup returns only `live`, `soft_deleted` or `missing` for `(id, tenantId, organizationId)`, including deleted rows. A live match goes directly to linking. A soft-deleted match also records `linked` as the historical correlation and ends processing without recreation, attachments or a creation event. Only a scoped miss on an eligible submission proceeds to person resolution and deal creation.
3. Add optional UUID `id` to a **command-only** extension of `dealCreateSchema` for `customers.deals.create`. Honor it only under a trusted internal system invocation (`systemActor: true`, `auth: null`, no request, matching tenant and single organization). With no ID, preserve generated IDs. Keep HTTP create `mapInput` on the existing public schema: parsing strips body `id` before dispatch and the write guard records it as an ignored field. Keep OpenAPI on the public schema too. The command inserts the planned PK and commits the deal, stage transition, people/company links and custom fields in its existing `withAtomicFlush(..., { transaction: true })`. The map insert, Customers transaction and map link are **three separate commits**.
4. If two workers both observe a miss, the global PK admits one insert. Recover **only** PostgreSQL `23505` on `customer_deals_pkey` from inserting that specific planned ID. After rollback, use a fresh scoped read. A live/deleted winner follows step 2. A scoped miss, including a collision in another tenant or organization, raises an opaque correlation error with no foreign identifiers. Never inspect a foreign row, link it, or allocate a replacement ID. All other errors follow the normal validation/retry policy. Only the successful command executes the post-commit `customers.deal.created` side effects. The loser and replay never emit them.
5. Link with a conditional `pending → linked` update filtered by tenant, organization, submission and planned ID. An already-linked row with that ID is success. If the process dies after the Customers commit and before this update, the next worker finds the committed PK and finishes the same link.

### Q3 — Serialize projection with erasure and record ownership

**Proposed for Forms, Customers and Attachments owner review.** Erasure wins for a submission regardless of delivery order. The bridge upserts an `erasing` map using the trusted anonymization envelope even if no reservation exists. On conflict, lock the scoped row, retain any planned deal ID and advance any active or skipped state to `erasing`. Commit that fence before cleanup. Duplicate erasures resume cleanup or acknowledge `erased`. Retain the identifier-only terminal row for the lifetime of possible replay.

- **Durable erasure intent.** Both the manual route and retention worker call Forms' anonymization service. In the transaction that sets `anonymized_at` and clears Forms data, the service upserts a Forms-owned outbox row uniquely keyed by tenant, organization and submission. Store only persisted scope, submission ID and delivery state. Rollback removes the intent with the data change. A Forms worker leases committed pending rows, enqueues the scoped erasure for the bridge, and marks delivery only after durable queue acknowledgement. Expired leases retry even when the submission is already anonymized. A crash after enqueue can redeliver the same intent. Q3 handles that duplicate. Monitor pending age and failed cleanup jobs, retain them for retry and replay exhausted jobs using the same scoped ID. The manual route's later audit and the retention scan's eligibility filter have no role in this handoff.
- **Write barrier.** For every Person, deal, mapped field, attachment publication and completion transition, lock the scoped map row with `SELECT … FOR UPDATE` and check its permitted state inside the transaction that commits the write. A prior answer read or pre-command check cannot authorize that transaction. Supply this check as an internal command transaction hook. Record ownership in the same transaction as the affected write, including Person creation before the deal exists. A write that obtains the lock first commits its cleanup identifiers before erasure can proceed. A worker arriving after the fence discards its buffered input. Keep Q2's separate commits and acquire the fence anew in each.
- **Files.** Before copying bytes, register the private destination key against the submission. Serialize the entire external copy and publication with erasure on that map, including confirmation of the storage write. Require storage to fence late uploads after cancellation or worker loss (for example by revoking and draining a per-copy upload before deletion). Retry deletion of every registered destination, including unpublished copies. Attachments owners must confirm this capability or keep file projection disabled until an equivalent protocol is reviewed.
- **Person fields.** Reuse an existing Person as a link only. Do not copy answers into that Person. When the bridge creates a Person, Customers records the originating submission and a per-field write version for each copied value in the create transaction. Any independent edit invalidates that field's ownership, including an edit to the same value. Erasure scrubs only still-owned fields through a Customers-owned redaction operation, comparing versions under a Person row lock. Reuse by another submission grants no ownership or retention right over the first submission's fields. Keep the Person ID and other deal links intact. Customers must approve redacting required identity fields on a still-linked Person and define its supported anonymized representation before implementation.
- **Deals and completion.** Record the target IDs and write versions of projected deal PII, including derived titles and mapped custom fields. Apply the same conditional redaction to those values. Delete only file copies attributed to this submission. Mark `erased` only after all owned values, registered files and submission-specific Person links have been cleaned up and the Customers cleanup receipt below is complete. A crash leaves `erasing` retryable and fenced. Erasure needs no answer access.

#### Customers cleanup receipt (proposed, awaiting owner acceptance)

Customers owns a scoped, identifier-only refresh intent and per-target completion receipts. In the **same transaction** that redacts CRM fields, changes links or invalidates their ownership, advance a monotonic entity generation and record the affected targets under the erasure intent. Capture dependent IDs before unlinking. Include Person entity and profile IDs, affected deals, and dependent records whose search source or presenter incorporates the erased value. Customers search configurations for comments, activities and todo links can reuse the parent's display name. Rebuild only their derived representation and preserve independently authored content. The retry worker leases committed intents, re-reads current scoped CRM data, refreshes surviving records and removes deleted or ineligible entries. A duplicate delivery resumes outstanding targets. The bridge polls or rechecks the durable receipt after a crash. It stays `erasing` on any pending target, unavailable provider or exhausted retry.

- **Derived targets.** Refresh the query-index document and exact-match blind indexes, active/shadow token rows, full-text documents and presenters, vector source, metadata and embeddings. Include retained index generations that can be swapped back into service. Remove obsolete entries before rebuilding where a strategy cannot replace all fields. Force a rebuild of affected children even when their own checksum is unchanged. Register every backend that previously received the record. A disabled backend needs confirmed purge or retirement before its receipt closes. Invalidate scoped Customers detail/list and search-result caches, including warm entries. Require provider confirmation of the applied mutation before marking a target complete.
- **Delayed writers.** Increment and capture a scoped generation for each affected target, including dependents. All writer paths (CRUD indexing, asynchronous events, CLI/full reindex, shadow rebuild, cache fills and embedding callbacks) must compare that generation at publication. Consumers receive IDs and re-read the canonical record after its query-index refresh. Discard obsolete work and stale cached reads. Require conditional replacement/deletion at the sink, or a single fenced writer per target that drains already accepted remote operations before allowing a newer publication. An application-side check before an asynchronous write is insufficient. A new, restored or rolled-back generation starts offline. Customers proposes an identifier-only erasure journal with a committed ordered cursor per scope, retained beyond every usable restore point and independently recoverable from the restored store. Record each committed erasure and its targets even after receipts close. A generation records the journal watermark it covers. At cutover, replay **all** entries after its proven watermark, including completed erasures, confirm every affected target and capture concurrent commits with a write barrier or continuous catch-up plus an atomic watermark check at promotion. Keep old writers fenced across the swap. If the watermark, journal continuity or generation baseline cannot be proven, rebuild offline from a verified current redacted source, catch up changes through the same cutover barrier and only then serve. A restored source database itself must first reconcile against an independently current erasure journal. An unprovable restore remains offline. Forms and Customers owners choose the journal custodian and restore horizon with Search and Audit Logs; a cold rebuild is an alternative only with a verified current source.
- **Recovery authority (proposed prerequisite).** Before Forms commits anonymization from either producer, commit an irreversible, scoped erasure decision to an independently administered, strongly consistent, quorum-durable journal outside the primary database and its restore domain. Authorize the request and verify its scope before recording the decision. Key it by a stable operation ID and persisted tenant, organization and submission. The journal's commit is the authoritative acceptance of the erasure obligation, even if the primary transaction subsequently aborts. The database outbox remains the local delivery mechanism. Forms and Customers mutations require a matching committed journal receipt; no unfenced alternate producer may commit. Before a Customers redaction transaction commits, durably append its identifier-only target manifest (including affected record/log IDs and field-version references) to the same decision. Resolve targets under database locks and retain those locks through manifest acknowledgement and local commit. A retry or restore may find a recorded target whose mutation never committed: recheck its scoped provenance, apply the obligation idempotently and preserve independent edits.
- **Uncertain commits and recovery proof.** A lost acknowledgement triggers a linearizable lookup by the same operation ID; reuse its receipt or retry the same append, never infer failure from a timeout. If the journal cannot confirm durable commitment, defer local mutation and completion. A local commit with a lost response is reconciled from that receipt; never cancel or truncate its decision. After primary loss, fence the former writer epoch and obtain a fresh quorum-certified head for every affected scope from the authoritative journal. Verify continuous decisions and manifests from the restored baseline through that head, including committed entries no local transaction acknowledged. Replay against the restored Forms, Customers and derived stores, verify cleanup receipts, then prove catch-up through the promotion barrier. A lagging replica's locally contiguous prefix, a stale backup or the existence of a newer index does not establish this bound. Missing quorum, epoch proof, manifest, or ability to reconstruct provenance keeps recovery offline. No existing Open Mercato recovery primitive is claimed to supply this contract. Forms, Customers and recovery owners must select and validate a capable backend and define its retention, failover and fencing procedures before enabling projection.
- **Command history.** Customers create/update commands can store before/after and undo snapshots. For bridge writes, persist identifier-only audit metadata and suppress value-bearing undo payloads. For later snapshots containing owned fields, record provenance and scrub those copies under the same intent while preserving independent changes and audit attribution. Undo/redo must check the generation and cannot restore erased values. Audit Logs owns the durable cleanup acknowledgement for each affected log row, including historical or soft-deleted rows accessible on restore. Use scoped provenance (resource, field, originating write version, log ID and representation path) to redact each owned occurrence, even if a later independent edit released ownership of the live field. Cover before/after snapshots, explicit and inferred `changes_json` old/new values, every nested undo payload and the separate redo input in `command_payload`, including legacy envelope shapes. Inspect `context_json`, action labels, correlation keys and derived presentation fields for denormalized owned values. Keep identifiers, actor/on-behalf-of, timestamps, field names and independent values where safe. Encrypt replacements through Audit Logs' service. Missing decryption keys or unclassified legacy payloads keep the receipt pending for scoped remediation. Make action-log persistence check the erasure generation so a delayed ordinary edit cannot append an old snapshot after cleanup. Invalidate affected audit read/export caches. Persist a non-replayable state and revoke undo handles when safe replay is impossible; both replay entry points enforce it.

  Audit Logs and command owners must choose between field-version-aware selective redaction and omitting sensitive representations when logging. For immutable audit storage, a separately keyed encrypted payload with verifiable key destruction is an option only if the owners demonstrate that every retained copy, export managed by the deployment, and restore path loses access while required attribution survives. Forms and Customers must accept the erasure semantics. Do not enable projection under an unresolved retention or recovery policy.
- **Owner gate.** Customers owns completion and retry. Query Index, Search, Cache and command-history owners must confirm their publication, acknowledgement and retention contracts before enabling a deployment that uses those paths. Keep receipt workers available in rollback and reconcile unfinished receipts before projection resumes.

## Scope

**Key Points:**
- Host the intake form natively in OM using the `forms` core module (public token-based distribution, `file` upload field, consent), surfaced from any channel via a link to the hosted form `/f/<slug>` (Webflow page, JustJoin.IT listing, an OM careers/landing page).
- Add a thin module, `form_to_deals`, that subscribes to `forms.submission.submitted`, reads mapped answers through Forms, gates on consent, and projects each submission into a CRM `Person` + `Deal` in the bound pipeline, attaching uploaded files.
- No third party, no exposed API key, no Webflow plan upgrade; all data in-stack, envelope-encrypted.

**Scope (MVP):**
- A `form_to_deals` module: a form→pipeline **binding** (config + UI), a crash-safe idempotent subscriber on `forms.submission.submitted`, consent gating, person-dedupe-by-email, deal creation in the bound pipeline/stage, file-attachment projection, and **per-channel source attribution** (one form, many open distributions, each tagged on the deal).
- GDPR erasure propagation via the Forms anonymization transaction and durable cleanup job.
- en + pl i18n; integration tests; optimistic locking on the binding form.

**Out of scope (deferred):**
- Form capture and studio features (the only Forms changes this bridge needs are specified under Q1 and delivery below).
- AI scoring (emit `form_to_deals.deal.created`; a follow-up spec adds a scoring subscriber on `customers.deal.created`).
- A visual field-mapping editor (MVP uses fixed-core mapping + a small JSON map).
- Full-ATS entities (job requisitions, interviews, scorecards, offers) — see Use Cases / Non-Goals.

**Concerns (verified):**
- `forms` is a **core module** since #6770 merged 2026-10-07: it lives at `packages/core/src/modules/forms`, is enabled by default via `@open-mercato/core` in `apps/mercato/src/modules.ts`, and `official-modules.json` activates nothing. The bridge ships in core and requires a release containing the Q1 and Q2 contracts (see Packaging).
- `forms.submission.submitted` has an id-only payload (`{ submissionId }`). The bridge requires scoped, persistent delivery and tolerates redelivery after enqueue. See Commands & Events for the producer change.
- Public submit is not literally unauthenticated: the route mints/accepts an anonymous-token (or customer-session) principal.

---

## Overview

The `forms` core module provides versioned form definitions, append-only encrypted submissions, a public renderer (distribution/invitation tokens), a `file` upload field, consent fields, and GDPR anonymize/retention. It emits a frozen event contract but ships no CRM integration. This module adds the missing projection: forms submission → CRM `Person` + `Deal`. Because the binding is configurable (which form, which pipeline, which field mapping, which channel labels), the module is generic; recruitment is its first and primary use case.

> **Market Reference:** Greenhouse/Lever model an application as candidate(1):application(N) with the résumé as a first-class attachment; HubSpot Forms→Deal never auto-dedupes deals. Adopt: person-dedupe-by-email + a new deal per submission + file as a native attachment + a persisted submission→deal map for idempotency. Reject: async poll (OM deal create is synchronous) and an admin-editable mapping UI for MVP.

## Problem Statement

Capturing external form submissions into the CRM funnel today needs external glue (Zapier/Basin/forwarder) that routes PII through a third party, holds a standing API key, and degrades the model (deal without a linked person, files as expiring URLs). OM has no public form-capture primitive except the `forms` core module, which already solves anonymous capture, file upload, encryption, and GDPR. The missing piece is the projection from a forms submission into a CRM deal in a chosen pipeline. This module fills exactly that gap, in-stack, for any intake form.

## Use Cases

- **Recruitment (ATS-lite) — primary.** A job-application form (firstName, lastName, email, phone, CV `file`, RODO consent) bound to a recruitment pipeline ("Kandydaci"). The binding's `deal_label` = the open position (one form per role); recruitment answers map to deal custom fields (`cf_seniority`, `cf_expected_salary`, `cf_notice_period`, `cf_linkedin`); a `cf_candidate_score` slot is reserved for the deferred AI-scoring phase. The pipeline's stages ARE the recruitment stages (CRM config; `setup.ts` may seed a default template). This is the intake + pipeline-tracking slice of an ATS — NOT a full ATS (see Non-Goals).
- **Other intakes (same module, different binding).** Lead capture (marketing form → sales pipeline), partner/agency intake, RFP/contact intake — each is a binding of a different form to a different pipeline with its own field map and `source`.

## Proposed Solution (high-level)

1. **Author the form** in the forms studio (separate **firstName** + **lastName** required, email, phone, `file` upload, consent). Publish a version.
2. **Distribute it per channel** as multiple **open** distributions of the SAME form — one per channel — each with its own `https://<host>/f/<slug>`. Each channel links to its own slug; the candidate submits via the forms public renderer (anonymous-token principal); files stored as envelope-encrypted `forms_form_attachment`. (Open submissions mint an implicit `FormInvitation` carrying `distributionId` — the attribution key.)
3. **Bind the form to a pipeline** in the `form_to_deals` admin UI: form (`formId`), target `pipelineId` + `pipelineStageId`, field mapping, consent field, default `source_label`, optional per-distribution `channel_map`, and an optional `deal_label`.
4. **Project on submit.** The subscriber resolves the binding and channel from scoped Forms metadata, reads its mapped keys under Q1 and gates on consent. It reserves a deal ID in the map under Q2, resolves the Person by email and creates the deal at that ID with the bound pipeline, stage, source, label and custom fields. On replay it reconciles the planned ID before creating anything in Customers.
5. **Propagate erasure:** the Forms outbox cleanup consumer fences further writes and cleans up submission-owned CRM values and file copies under Q3.

### Design Decisions
| Decision | Rationale |
|----------|-----------|
| Generic `form_to_deals` module; recruitment is a use case | The connector is use-case-agnostic (form→deal + mapping); naming it after recruitment would under-sell its reuse (lead/partner/RFP intake). |
| Consume the `forms` core module; do not build form capture | Already does anonymous capture, upload, encryption, GDPR. |
| Module-owned reads and commands | Q1 assigns the projection reader to Forms, which already owns file reads. Q2 assigns the scoped deal lookup to Customers alongside its people/deal commands. Attachments owns deal files. |
| forms + form_to_deals + customers run in ONE OM app | Same instance (= Dispatch CRM) → in-process `customers.*` writes; no public CRM API, no cross-system sync. |
| Separate firstName/lastName form fields | `personCreateSchema` requires non-empty first AND last; a single `fullName` split risks an empty lastName → ZodError → no deal. |
| Reserve the deal ID in the first projection write | The map fixes the same PK for every delivery before either Customers command runs (Q2). |
| New deal per submission; dedupe only the Person | Mirrors Greenhouse application(N). |
| `source_label`/`channel_map` configurable; default "Form" | Attribution by per-channel distribution slug (no URL `?source=` param needed). |
| Provenance is server-resolved, allowlisted and bounded | The channel label comes from `channel_map` keyed by `distributionId`; the submitter can only choose among the binding's configured channels by which public slug they use, never supply a label. A submitter-supplied bag would import untrusted PII into the CRM and couple the module to whatever tool wrote it. See Source-attribution contract. |

### Alternatives Considered
| Alternative | Why Rejected |
|-------------|-------------|
| Webflow form → OM inbound-webhook adapter | More security surface (URL token, SSRF guard, edge idempotency, tenant resolution); files need Basin/uploader. |
| Basin / Zapier → deals API | Third-party PII + files, standing API key, deal without linked person, file as expiring URL. |
| JJIT email-to-mailbox → existing mail intake | JJIT-sanctioned, lighter for the candidate (native apply, better conversion) but less-structured data needing parsing; kept as a quick-start option, not the steady design. |
| Native iframe embed into Webflow | Viable later; needs operator CSP allowlisting; user chose hosted link. |

## Architecture

```
channel (Webflow / JustJoin.IT / OM) ──link──▶ /f/<slug>  (forms public renderer; anonymous-token principal)
                              │ submit (+ file upload, inline-encrypted in forms_form_attachment)
                              ▼
        forms.submission.submitted  { submissionId }     (proposed queued delivery, at-least-once)
                              ▼
   form_to_deals persistent submission subscriber (proposed)
     1. Q1: load scoped submission metadata using the trusted envelope; take scope from the row
        Existing map: erasing/erased/skipped → stop; pending/linked → check planned PK in scope before any Customers write
        Live match → step 8 even if the binding was disabled; deleted match → step 8 and stop
        Linked but missing → stop; pending but missing → check binding and consent
     2. resolve active binding by (tenant, org, formVersion.formId); none/inactive → stop
        resolve channel from invitation distributionId → channel_map (else source_label)
     3. Q1: request only this binding's answer keys; audit the read; absent/false consent → stop
     4. require mapped firstName/lastName/email; missing → record skipped, no CRM writes
     5. Q2: INSERT pending map with planned deal_id ON CONFLICT DO NOTHING; re-read winning ID in scope
        Honor the re-read status as in step 1; proceed to step 6 only for pending + scoped miss
     6. if still missing: find Person by email or customers.people.create → entityId
     7. customers.deals.create(id=planned deal_id); on that PK's 23505, re-read winner in scope (Q2)
     8. conditionally set status='linked' for that same deal_id; already linked is success
     9. for a live deal with outstanding files: use Q1 for any needed answer read, then readUpload and attach
    10. on first completion of the file step (including no files), emit form_to_deals.deal.created

   form_to_deals cleanup consumer of a scoped Forms outbox job { submissionId }
     → Q3: upsert erasing, clean up owned CRM values and file copies, commit erased
```

- **System context.** Use the persisted submission's tenant and organization with `buildTrustedCommandContext` (system actor). Both reconciliation and erasure use scoped identifiers. A previously linked but now missing deal is terminal. A retry never resets a map or changes its planned ID.
- **Answer reads.** Only the queued submission subscriber resolves the proposed Q1 reader. On a recovered link, check the active binding and consent again before reading files. A completed file step or erasure needs no answer read. Scope denial and audit failure release no data.

### Commands & Events
- **Existing contracts.** `customers.people.create` returns `{ entityId, personId }`. Link deals by `entityId`. `findPeopleByAddresses(em, addresses, tenantId, organizationId)` returns matching entity IDs and emails. `customers.deals.create` accepts title, pipeline, stage, source, person IDs and custom fields and returns `{ dealId }`. Forms owns `AttachmentService.readUpload` and `readFileRefs`.
- **Proposed Forms contract (Q1).** `formsProjectionReader` provides scoped binding metadata and `readProjectedAnswers` only inside the submitted subscriber's DI scope. The audit hook and logger gain the projection path described in Q1.
- **Proposed Customers contracts (Q2).** Extend only the internal create input with `id?: UUID`. Add a Customers-owned internal helper, `lookupPlannedDeal({ id, tenantId, organizationId })`, for the scoped live/deleted/missing result. Keep both out of user-facing surfaces.
- **Consumed events.** Both `forms.submission.submitted` and `forms.submission.anonymized` keep their `{ submissionId }` payload. Submit currently supplies persisted scope as emit options. The submit and anonymize emitters currently omit the queue persistence option. For submit with projection enabled, propose `persistent: true` and `skipPersistentSubscribersInline: true` with row-derived scope. Preserve the existing submit behavior when projection is disabled. For anonymization, preserve today's public event and its existing listeners. Deliver the bridge's cleanup job exclusively via the Q3 outbox and a dedicated private queue consumer. Do not register a second bridge handler on the public event. Forms keeps writing and dispatching intents in cleanup-only mode. Test the existing consent projector and public listeners in both modes.
- **New commands:** `form_to_deals.binding.create` / `.update` / `.delete`.
- **New event (stub):** `form_to_deals.deal.created` `{ dealId, submissionId }`.

### Source-attribution contract
Attribution here is provenance, not analytics. A deal's channel label is resolved server-side (`FormSubmission.subjectId` → `FormInvitation.distributionId` → `channel_map`, falling back to `source_label`). The submitter cannot supply a free-form source: the public start route resolves the distribution from a client-supplied `slug` (`forms` `api/public/start/route.ts` → `resolveBySlug`), so a submitter can choose among the binding's configured channels by which public slug they use, but every resulting label is one the binding already allowlists. The contract is provider-neutral: nothing in it names or assumes a particular capture tool.

- **Allowlisted and bounded.** A deal carries one `source` string drawn from the binding's own config. No arbitrary JSON, no free-form key/value bag, no advertising or device identifiers. Binding create/update validators cap `source_label` and every `channel_map` value at **150 characters**, matching `dealCreateSchema.source` (`packages/core/src/modules/customers/data/validators.ts`), so invalid configuration is rejected at save time rather than failing deal creation per submission.
- **Consent-gated.** Provenance is written only on the path that already passed the consent gate; a `skipped` submission writes no deal, and therefore no deal `source`.
- **Indicative, not proof of origin.** Because the submitter picks the public slug they arrive through, the label records which configured channel the submission was started from, not verified referral origin. Downstream attribution adapters MUST treat it as channel-indicative and MUST NOT use it as proof of source for spend or referral decisions.
- **Client-supplied context is untrusted.** Should a later phase accept submitter-visible context (`utm_*`, referrer, landing path), it MUST live under an explicit untrusted namespace, be allowlisted key-by-key, be length-bounded, and never merge into the server-resolved `source`. The MVP accepts none.
- **Visible only through authorized CRM surfaces.** The label reaches the deal record and the existing CRM screens; this module adds no read endpoint and no export path for it.
- **Separate from outcome.** Qualification, stage movement and revenue stay on `customers` events. `form_to_deals` emits intake only (`form_to_deals.deal.created`).
- **No advertising or analytics SDK.** Runtime dependencies stay `customers` + `forms`. An external attribution tool may subscribe to `form_to_deals.deal.created` or the CRM's own outcome events as an adapter living outside this module; no such adapter ships here and none becomes a dependency.

## Data Models

### FormToDealBinding (singular) — table `form_to_deals_bindings`
- `id` uuid PK, `organization_id`, `tenant_id`
- `form_id` uuid (FK id to a forms `Form`; resolution hops submission → `formVersion.formId`)
- `form_label` text nullable (display only)
- `pipeline_id` uuid, `pipeline_stage_id` uuid (validated as a same-tenant pair at save)
- `source_label` text default `'Form'` (fallback when no channel match; validator caps it at 150 characters to match `dealCreateSchema.source`)
- `channel_map` jsonb nullable — `{ [distributionId]: sourceLabel }` (per-channel attribution; resolved via `FormSubmission.subjectId`→`FormInvitation.distributionId`; each value capped at 150 characters like `source_label`)
- `deal_label` text nullable — stamped on the deal title/`cf_label` (recruitment use: the open position)
- `field_map` jsonb — identity core `{ firstName, lastName, email, phone?, fileFieldKey, consentFieldKey }` (separate first/last and required `consentFieldKey`) **plus** optional answer-key→`cf.*` mappings (e.g. recruitment `cf_seniority`, `cf_expected_salary`; `cf_candidate_score` reserved for the scoring phase)
- `is_active` boolean default true; `created_at`, `updated_at` (optimistic locking — list/detail responses MUST return `updatedAt`), `deleted_at`
- Unique `(organization_id, tenant_id, form_id)`.

### FormToDealSubmissionMap (singular) — table `form_to_deals_submission_map` — idempotency + state
- `id` uuid PK, `organization_id`, `tenant_id`
- `submission_id` uuid required, `deal_id` uuid reserved on insertion and immutable. Require it for `pending` and `linked` with a CHECK constraint. A preflight skip or erasure before reservation may have NULL here. After reservation a failed attempt retains the planned ID for reconciliation.
- `status` text — `pending` (reserved), `linked` (Customers committed, possibly since deleted), `skipped` (no projection), `erasing` or `erased` (Q3). Only a pending map can become linked. Insert a preflight skip with conflict-do-nothing so an invalid delivery cannot overwrite a reservation or link.
- `cv_attached` boolean default false, `attempt_count` int default 0, `created_at`, `updated_at`
- Unique `(tenant_id, submission_id)` arbitrates reservations. A unique index on non-null `deal_id` prevents two maps claiming the same planned ID. Re-reads and conditional updates also require `organization_id`. The Customers PK arbitrates deal inserts across separate transactions.

No PII on either entity (ids/config only) → no `encryption.ts` map required. Person/Deal PII is encrypted by `customers`; uploaded files by forms + the attachments store.

## API Contracts
CRUD for bindings via `makeCrudRoute` (entity `form_to_deals_bindings`); **every route file exports `openApi`** (`api/openapi.ts` via `buildModuleCrudOpenApi`). No public route added (capture is forms' `/api/forms/public/*`).
- `GET /api/form_to_deals/bindings` — `requireFeatures: ['form_to_deals.view']`; response includes `updatedAt`.
- `POST/PUT/DELETE /api/form_to_deals/bindings` — `requireFeatures: ['form_to_deals.manage']`; zod-validated; optimistic-locked.

## Internationalization (i18n)
- en + pl; UI labels + `t('form_to_deals.errors.*')`; internal-only throws prefixed `[internal]`.

## UI/UX
- One backend settings page: a `DataTable` of bindings + a `CrudForm` (form picker, pipeline + stage pickers, field-map fields incl. consent + `cf.*`, `source_label`, `deal_label`, channel map, active toggle). Shared primitives + semantic tokens; dialog `Cmd/Ctrl+Enter` / `Escape`; optimistic locking (`initialValues.updatedAt`, response returns `updatedAt`).
- Files appear on the existing customers deal **Files** tab (attachment `entityId = E.customers.customer_deal`, `recordId = dealId`).

## Migration & Backward Compatibility

Under `BACKWARD_COMPATIBILITY.md`, the proposed changes are additive. Q1 adds a scoped DI key (§9), optional audit-event fields (§§2–3) and nullable columns defaulting to NULL on the Forms audit table (§8). Existing audit rows remain valid. Q2 adds an optional command-only input and an internal lookup (§§2–3). Existing callers that omit the ID keep today's create behavior. The public validator, HTTP/OpenAPI input and response (§7), event IDs and payloads (§5) retain their contracts. Q2 alone requires no Customers schema change. Q3 adds a Forms-owned outbox, bridge map states/file manifest, and Customers-owned scoped ownership records for projected Person and deal fields. Ship migrations and snapshots before enabling writes. Customers maintains write versions and invalidates ownership on every change to a tracked field, including API, command, import, worker and bulk/direct ORM updates. Require a common database enforcement path, including an explicit write marker for same-value edits, or block activation until uncovered write paths are closed. The version check and redaction run in one transaction. Public Customers DTOs and ordinary create/edit validation retain their contracts. Customers must approve how read surfaces represent an anonymized required identity and test existing consumers.

Existing CRM records have no implied ownership. Never backfill ownership from email or matching values. For upgrades with prior projection, inventory scoped maps and file manifests, reconcile them against Forms' anonymized IDs and enqueue cleanup even for already-anonymized submissions. Backfill ownership only from auditable write provenance. Route ambiguous prior copies to a scoped manual remediation list and require owner disposition before enabling projection. Fresh installations start with empty ownership and outbox tables.

### Non-Goals / scope-outs
- **Supersedes** the Webflow inbound-webhook adapter approach (no provider token, no SSRF-guarded fetch).
- Does not build a forms/form-builder module (that is the `forms` core module).
- No advertising/analytics SDK dependency and no submitter-supplied provenance bag on the deal — see Architecture / Source-attribution contract.
- **ATS-lite only** for the recruitment use case: NO job-requisition/opening entities, candidate↔many-applications, interview scheduling, scorecards, offer management, hiring-team roles, or EEO/compliance reporting. Candidates are CRM people + deals (diverges from ANALYSIS-004-bamboohr's `hr.candidate` by design). High-volume/multi-requisition recruiting → a separate `recruitment` module (larger spec).

### Packaging
- Ships as a **core module** `form_to_deals` (`packages/core/src/modules/form_to_deals`), alongside the `forms` core module it consumes. It is a **module**, NOT an integration-provider (no external service, credentials, or health check — it bridges the internal `forms` and `customers` modules via the event + command buses).
- **Why core (not official):** `forms` became a core module in #6770, so the earlier "a core module cannot hard-depend on an optional official module" rationale no longer applies. The bridge is a thin, generic consumer of core contracts, and core placement removes the separate publish and `official-modules.json` activation workflow entirely.
- `requires: ['customers', 'forms', 'attachments']` (all core). Attribution consumes Forms and Customers. File projection also requires Attachments. Enable the bridge only in a release with the proposed Forms reader/audit support and Customers planned-ID create/lookup. Forms and Customers each own their prerequisite PR. No `official-modules.json` entry or package peer dependency is needed.

### Dependency, placement & rollout
- Hard dependency: the `forms` core module enabled in the SAME OM app as the CRM, via a release that includes it (`apps/mercato/src/modules.ts` already enables `forms` from `@open-mercato/core`). **Placement: this spec stays OSS `.ai/specs/` — NOT enterprise.**
- **Same-app deployment:** forms + `form_to_deals` + `customers` (Dispatch CRM) in ONE OM instance → in-process writes, no public CRM API / no sync. Confirm the CRM release includes `forms` and it is enabled.
- `forms` is a hard `requires` dependency (it is core), so the subscriber module is only registered when `forms` is present; confirm `yarn generate` resolves both modules and the generated registries pick up the new module.
- Migrate the Forms audit table before enabling the reader. Ship the bridge's two new tables, constraints and snapshots before enabling the subscriber. Rollback switches off new projection, including queued submit jobs and in-flight writes (drain workers before declaring the cutover complete). Keep the Forms outbox/dispatcher, cleanup consumer, compatible Customers redaction code, storage cleanup and their schemas deployed while any projected copy remains. A full binary rollback below these prerequisites is unsupported while copies exist. On reactivation reconcile scoped maps against Forms anonymization, drain pending intents and failed cleanup jobs, and resolve legacy ownership exceptions before re-enabling submit. Preserve terminal fences.
- ACL: adding `form_to_deals.view`/`.manage` + `setup.ts` defaultRoleFeatures requires `yarn mercato auth sync-role-acls` for existing tenants.

## Implementation Plan

Start implementation after Forms and Customers approve Q1–Q3 and readiness re-review accepts the design. Keep file projection disabled until Attachments approves and tests late-upload fencing.

### Phase 0: Owner-reviewed prerequisite PRs

1. **Forms PR (Q1).** Add the subscriber-only reader, metadata lookup, scoped projection audit branch and nullable audit columns with a migration and snapshot. Implement durable Q3 handoff in the common anonymization transaction and ship its dispatcher before enabling projection. Land the Q1 boundary and audit tests below, including real queued delivery and the existing consent-projector regression.
2. **Customers PR (Q2).** Add the trusted command-only input and scoped lookup including deleted deals. Keep HTTP create on the public schema and cover injected IDs, unchanged ID generation, cross-scope collisions and rollback of a failed command transaction. Add Q3 provenance storage, universal edit invalidation and an approved representation for redacted required fields. Both PRs must land before enabling the bridge.

### Phase 1: Module skeleton + binding config
1. Scaffold `form_to_deals` in `packages/core/src/modules/form_to_deals`: `index.ts` (`requires: ['customers', 'forms', 'attachments']`), `acl.ts`, `setup.ts`, `di.ts`, i18n. `yarn generate` + `yarn mercato auth sync-role-acls`. → verify: typecheck.
2. `FormToDealBinding` entity + zod validators + `makeCrudRoute` + `api/openapi.ts` + binding commands; migration + snapshot. → verify: CRUD test (response returns `updatedAt`).
3. Binding settings page (`DataTable` + `CrudForm`, form/pipeline/stage/consent pickers, optimistic locking). → verify: UI test + ds-guardian.

### Phase 2: Submission → deal subscriber
4. Create the bridge-owned map, both uniqueness constraints and the required-ID check. Test competing reservation inserts on separate database connections and verify both re-read the same committed ID.
5. Wire the persistent submitted subscriber to the Q1 reader and Q2 command/lookup. Implement the consent and required-field gates, reservation, scoped recovery and conditional link in Architecture steps 1–8. Prove the crash and two-worker cases against real Customers transactions before enabling projection.
6. For a live linked deal, serialize the outstanding file step on the scoped map row and recheck `cv_attached`. Extract `FileAttachmentRef[]` from the projected file key via `readFileRefs`. For each ref, use `AttachmentService.readUpload` and the private attachment write pattern in `createSyncExcelUploadAttachment`. Check for an existing copy by source ref and deal, and apply `assertAttachmentScopeInvariant` before persisting. Set `cv_attached=true` after all refs (also for an empty list). Only the worker that commits this transition emits `form_to_deals.deal.created`. Verify the Files tab and replay after partial failure.

### Phase 3: GDPR + hardening + docs
7. Erasure consumer of the durable Forms intent: implement Q3, including durable cleanup for a pending map, partially copied files and Person creation before deal commit. Forms already clears its own inline file bytes. Test erasure without resolving the Q1 reader.
8. **Error policy.** Acknowledge an inactive/missing binding or failed consent gate without new CRM writes. Record invalid required fields as a preflight skip. Reject invalid binding config (including a source over 150 characters) at save time. A command validation error ends that attempt without retrying invalid input. Keep the reservation pending so a concurrent successful command or a later repaired input can reconcile it. Rethrow transient audit, storage, database and command failures for queue retry. A scoped miss after the exact PK conflict is an operator-visible collision: retain the reservation and do not link or retry under another ID. Other constraints never count as a successful creation. Document channel setup, flooding mitigations and the recruitment walkthrough.

### Testing Strategy

Use self-contained tenant, organization, form, binding and CRM fixtures. Exercise the normal worker, command bus and HTTP entry points.

| Contract | Required evidence |
|---|---|
| Q1 caller | Request containers (including anonymous), HTTP, AI, MCP and command paths cannot obtain the reader or its registrar. Test an authenticated invocation and forged consumer/viewer arguments: reject before decrypting. An allowlist test permits only the submitted subscriber's production call site. The erasure subscriber reads no answers. |
| Q1 isolation | Independently substitute a wrong tenant, a wrong organization in the same tenant, and an unknown submission ID. All yield identical `NOT_FOUND`, no keys/values or foreign-scope audit row. Test an absent envelope scope and an attempt to switch submission ID on a bound reader. |
| Q1 selection and audit | A submission with mapped and unmapped sensitive fields returns exactly the requested present keys (including consent/file). A successful empty result and a repeat each add one audit row. Check system UUID, submission/organization/revision, surface, purpose and actual key names only. With audit batching on or off, a failed durable insert yields no answers. Verify role-less `getCurrent` still yields `{}` and only the consent projector sets `unsliced: true` and receives signature answers. |
| Q2 crash | Stop after a real Customers commit and before the map UPDATE. On redelivery assert one deal with the originally reserved ID, intact links and custom fields, the same map now `linked`, and no second create or CRM creation event. |
| Q2 concurrency | Use two connections and a barrier so both workers see the same planned ID as missing before either inserts. Observe the losing `customer_deals_pkey` violation and fresh scoped read. Both handlers finish with the map `linked` to that ID, one deal and one winning command's creation side effects/event. Inject an unrelated unique violation and verify it is propagated. |
| Q3 outbox delivery | Exercise the manual route and retention worker separately. Kill after anonymization commit before enqueue (including before manual audit), fail the first enqueue, restart, and verify cleanup finishes without a fresh anonymization or retention scan. Roll back anonymization and verify no intent is visible. Kill after enqueue before marking delivery and verify duplicate cleanup converges. |
| Q3 rollback and upgrade | Project, disable submit, then anonymize via each producer. Assert the CRM copies are cleaned and new submissions create none. Restart with an undelivered intent, drain it before reopening submit, and replay an old submit against the terminal fence. Cover fresh schema, proven legacy ownership and ambiguous/independently edited CRM data. Exercise same-value updates through supported write paths and existing Customers read clients on a redacted Person. |
| Q3 journal durability | For manual and retention anonymization, withhold quorum durability and assert neither Forms nor CRM can commit or acknowledge the mutation. Lose the append acknowledgement, repeat the operation ID, and verify one decision. Lose the primary immediately after CRM commit but before asynchronous replication of its local outbox; restore an older source and indexes and verify recovery uses the independently committed decision and target manifest. Also lose the primary after journal commit but before the local mutation and require replay. Offer a contiguous but lagging journal replica or withhold the quorum head; assert no store serves and no receipt closes. Restore quorum, fence the old writer and verify catch-up through cutover. |
| Q3 restore cutover | Complete an erasure, close its receipts, restore an index snapshot taken before it, and attempt promotion. Block reads until replay covers that completed intent and another erasure racing cutover. Corrupt the watermark or truncate the journal and require a verified cold rebuild or refusal to serve. Reopen search and audit read surfaces only after validating their respective coverage. |
| Q3 audit and replay | Project a unique value, then change it through an ordinary Customers command with an independent replacement. Inspect a fixture with owned values in the old snapshot, inferred or explicit changes and replay envelope; include rows reached via a related resource and a later same-value independent edit. Pause one log append, crash cleanup after redaction of the CRM row, fail an audit key lookup, then resume both workers. Confirm the receipt remains pending until every representation is sanitized. Query authorized action list/detail, history and export, inspect decrypted stored representations, and invoke undo and redo. None reveals or restores the erased version. Verify the independent edit, actor, timestamps and unrelated tenant's history survive. Repeat cleanup and restore a pre-erasure audit backup under the cutover gate. |
| Q3 search recovery | Index a projected Person with a unique marker, a deal and a dependent activity. Warm detail/search caches. Pause an old embedding, cache fill and bulk reindex, commit CRM redaction and kill the worker before dispatch. Restart from the durable intent. Fail one provider acknowledgement and assert the map stays erasing. Release stale writers on both sides of the refresh, retry, and confirm the old marker is absent in queries, presenters, token/blind-index matches, query documents, vector source and old embedding version. Verify fresh authorized results for unrelated scoped records and edited shared fields. Exercise shadow-index promotion and stale undo/redo; receipts converge on duplicate delivery. |
| Q3 erasure ordering | On separate connections, pause after reading answers, finish erasure on an absent map, then resume submit. Repeat before Person, deal and attachment writes. Assert no later write survives. Reverse lock order so erasure waits on an uncommitted write, then assert cleanup sees it. Crash after Person creation, during upload and after fencing. Replay both events and verify no copied PII or bytes remain. |
| Q3 shared Person | Project two submissions onto a pre-existing CRM Person, erase each in turn, and preserve its fields, unrelated attachments and the other deal. Repeat with a Person created by the first submission, edit one owned field independently, and erase in both orders. Verify version-checked redaction of untouched owned fields, retention of the edit, and no removal of another submission's links or files. |
| Q2 deletion and collision | Soft-delete a committed planned deal with the map still pending. Redelivery records the historical link and creates no deal, attachment or event. Force the planned ID to exist only in another tenant, then only in another organization. Both produce the opaque collision error, leave the map unlinked, and disclose no foreign row. |
| Q2 public boundary | POST a valid deal with a body `id` to `/api/customers/deals` and verify the returned ID is generated and differs. An authenticated direct command cannot choose an ID. A normal command without `id` still allocates one. |
| End to end | Submit via a recruitment binding and a lead binding. Assert pipeline/stage, mapped `cf.*`, channel, person entity ID, and files, including replay. A profile `personId` cannot be linked. False consent produces the Q1 audit but no projection writes. Missing names/email create no partial deal. Cover binding CRUD, optimistic-lock conflict, and erasure of CRM copies. |

## Risks & Impact Review

#### Crash or concurrent redelivery during deal creation
- **High.** Q2 reserves one immutable PK before Customers writes. The deal transaction admits one winner. A fresh scoped lookup and conditional link recover the commit even when the map is still pending. A soft-deleted match stays terminal.
- **Residual.** A PK collision outside scope requires operator investigation. The guarantee applies to the deal row. The winning command emits after commit, and the bridge emits after completing the file step. A process death in either post-commit window can lose that notification. The bridge event is best-effort. Recovery does not repeat Customers creation effects. Forms also emits after submission commit, so a failure before enqueue needs operational replay.

#### Unmapped answers or an unaudited read escape Forms
- **High.** Q1 restricts invocation to the submission subscriber, rechecks both scope IDs, returns selected top-level keys and commits the audit first. An unavailable audit store delays projection until retry. The binding's maintainer controls which keys the bridge can request.

#### Consent not given but deal created
- **Scenario**: forms `submit()` does no consent validation and emits unconditionally; the consent projector handles only SIGNATURE fields, so a boolean consent yields no record/gate.
- **Severity**: Critical (legal) — The binding requires `consentFieldKey`. An absent or false consent answer ends projection after the Q1 audit, before map reservation or CRM writes. Correct field selection depends on the binding configuration.

#### GDPR erasure does not propagate
- **Severity**: Critical (legal) — Forms tombstones revisions and clears its attachment bytes. CRM copies persist until the erasure subscriber processes the scoped map. Test the pending-map recovery case. Q3 requires transaction fences, ownership records and the race tests below. Q2 guarantees deal identity only.

#### Dedupe misses returning people → duplicates
- **Medium.** `findPeopleByAddresses` uses the scoped email blind index, normalized plaintext equality and a bounded fallback of 500 recent records. Legacy rows awaiting hash backfill can be missed. Concurrent lookup-then-create can still create duplicate people. Q2 avoids repeating person resolution when the planned deal already exists.

#### Spam / pipeline-flooding amplification
- **Medium.** The Forms public limiter defaults to 30 requests per minute per bucket and fails closed on limiter failure. A successful submission can still create CRM records and a second file copy. Require captcha for the bound distribution. A distributed submitter can use multiple buckets.

#### JustJoin.IT channel — confirmed supported (conversion trade-off)
- **Confirmed**: JJIT KB lets a listing point "Apply" to an external URL (`/f/<jjit-slug>`) or an email address. No JJIT API needed.
- **Severity**: Low (trade-off) — **Note**: the redirect makes the candidate leave JJIT → some conversion loss (keep the form short); native JJIT form converts better but strands data in JJIT. Attribution via the per-channel slug (no URL param). — **Residual**: none material.

#### Reopen → resubmit dropped; repeat submissions → many deals
- **Medium.** A resubmission with the same ID retains the original deal. Updating mapped CRM fields after a reopen is outside MVP. A new submission ID reserves a new deal even when it matches the same Person.

#### Cross-tenant leak via mis-scoped ctx
- **Critical.** Use tenant and organization from the persisted submission for every read and write. Q1 scope mismatches return indistinguishable misses. Q2 accepts a PK-conflict winner only after a same-scope re-read. The Customers person-link check and attachment scope invariant also apply.

#### Partial file-attachment failure
- **Severity**: Medium — **Mitigation**: the file step is gated on `cv_attached=false` and re-runs on retry WITHOUT recreating the deal; attachment-exists check prevents dupes. — **Residual**: deal exists briefly without the file until retry.

## Design compliance review — 2026-12-09

### AGENTS.md Files Reviewed
- Root `AGENTS.md`, `.ai/specs/AGENTS.md`, `packages/core/AGENTS.md`, and the Customers and Attachments module guides. The core guide covers Forms. The existing UI, events and queue guidance applies to the implementation phases.

### Compliance Matrix
| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root | No cross-module ORM relationships | Compliant | Forms via service, customers/attachments via commands; FK ids only |
| root | Filter by organization_id | Compliant | Scope from submission row, passed everywhere |
| root | Optimistic locking on new editable entities | Compliant | Binding exposes `updatedAt` to CrudForm. The internal map uses conditional state transitions. |
| core | Export `openApi` from every API route | Compliant | `api/openapi.ts` + export from `bindings/route.ts` |
| core | ACL grant sync for new features | Compliant | `yarn mercato auth sync-role-acls` in Phase 1 |
| attachments | `assertAttachmentScopeInvariant` before persist | Compliant | In the file write step |
| core | zod validation | Compliant | Binding schemas; `consentFieldKey` required |
| forms | Privileged answer reads | Proposed, pending Forms approval | Q1 confines the reader to the submitted subscriber, selects mapped keys and audits each read. |
| events / customers | Idempotent deal creation on redelivery | Proposed, pending Customers approval | Q2 reserves the PK, reconciles it in scope and tests both the crash window and the losing insert. |
| root | Encryption maps for PII | Compliant (N/A) | Module stores ids/config only |
| root | No hardcoded UI strings / status colors | Compliant | i18n en/pl; semantic tokens |
| .ai/specs taxonomy | OSS vs enterprise placement | Resolved | Stays OSS in `core`; `forms` is a core module since #6770 |

### Internal Consistency Check
| Check | Status | Notes |
|-------|--------|-------|
| Data models ↔ API contracts | Pass | Bindings CRUD ↔ entity; map internal |
| API ↔ UI/UX | Pass | Settings page = bindings CRUD; no public route |
| Risks cover all writes | Pass | Deal/person/attachment/map + erasure |
| Answer-read boundary ↔ audit | Pending Q1 approval | Forms owns the reader, scoped lookup and durable keys-only audit. |
| Map ↔ Customers transaction | Pending Q2 approval | Every pending row has its planned ID. Replays and racing workers converge on the same scoped deal. |
| Erasure delivery, rollback and ownership | Pending Q3 approval | Forms owns durable intent and replay, Customers owns field versions and redaction, and Attachments must approve file fencing. Exercise both producers through rollback. |

### Verdict
**Draft.** Readiness requires explicit Forms acceptance of Q1 and durable erasure delivery, Customers acceptance of Q2 and Q3 ownership, invalidation and redaction, and a reviewed cleanup-only rollout and upgrade plan, including durable receipts and stale-writer fencing for all derived targets. Attachments acceptance of the storage fence gates file projection. Record each owner's decision and corresponding acceptance tests before enabling the affected path.

## References (verified file:line)

Paths beginning with a module name are relative to `packages/core/src/modules/`. These references describe the current implementation.

- **Q1 scope and slicing.** Submit passes persisted scope at `forms/services/submission-service.ts:807`. The consent subscriber checks the envelope, row and submitted state at `forms/subscribers/forms-consent-projector.ts:53`. See the parent/version/revision filters at `forms/services/submission-service.ts:930`, role fallback at `forms/services/submission-service.ts:983`, and consent-only opt-in at `forms/services/submission-service.ts:201` and `forms/di.ts:205`.
- **Q1 audit.** Hook signature and call at `forms/services/submission-service.ts:237` and `forms/services/submission-service.ts:1004`. Admin/viewer filtering and logger selection at `forms/di.ts:133` and `forms/di.ts:67`. Event fields, batching and synchronous implementation at `forms/services/access-audit-logger.ts:29`, `forms/services/access-audit-logger.ts:108` and `forms/services/access-audit-logger.ts:249`. UUID actor and persisted columns at `forms/data/entities.ts:337`. The audit response documents UUID and purpose at `forms/api/submissions/[submissionId]/access-audit/route.ts:73`.
- **Delivery.** Id-only schemas at `forms/events-payloads.ts:55` and `forms/events-payloads.ts:62`. Anonymize producers at `forms/api/submissions/[submissionId]/anonymize/route.ts:96` and `forms/workers/retention-purge.ts:145`. Emit forwarding at `packages/shared/src/modules/events/factory.ts:436`. Persistent dispatch controls and enqueue at `packages/events/src/bus.ts:741` and `packages/events/src/bus.ts:758`. Submit's post-commit emit error handling at `forms/services/submission-service.ts:1155`.
- **Q2 create boundary.** Public input and source length at `customers/data/validators.ts:193` and `customers/data/validators.ts:206`. HTTP create mapping and OpenAPI at `customers/api/deals/route.ts:576` and `customers/api/deals/route.ts:863`. System command context at `packages/shared/src/lib/commands/trusted-context.ts:121`.
- **Q2 persistence.** Generated PK and soft deletion at `customers/data/entities.ts:369` and `customers/data/entities.ts:432`. Global constraint at `customers/migrations/Migration20251030150038.ts:6`. The ordinary snapshot excludes deleted rows at `customers/commands/deals.ts:378`. Command input, transaction, insert, link/custom-field phases and post-commit effects at `customers/commands/deals.ts:629`, `customers/commands/deals.ts:651`, `customers/commands/deals.ts:678`, `customers/commands/deals.ts:713` and `customers/commands/deals.ts:728`. Event ID at `customers/events.ts:38`.
- **Capture and files.** Core activation at `apps/mercato/src/modules.ts:193`, license at `forms/index.ts:10`, hosted page at `forms/frontend/f/[slug]/page.tsx:6`. Slug resolution at `forms/api/public/start/route.ts:111` and `forms/services/distribution-service.ts:179`, invitation attribution at `forms/services/distribution-service.ts:303` and `forms/services/distribution-service.ts:328`. Public principal at `forms/api/public/submissions/[id]/submit/route.ts:71`. Limiter at `forms/api/public/rate-limit.ts:47`. File refs, scoped bytes and erasure at `forms/schema/file-field.ts:55`, `forms/services/attachment-service.ts:178` and `forms/services/anonymize-service.ts:128`.
- **People and attachments.** Name requirements at `customers/data/validators.ts:131` and `customers/data/validators.ts:153`. Person result and scoped link at `customers/commands/people.ts:959` and `customers/commands/deals.ts:575`. Email matching, blind index and fallback cap at `customers/lib/findPeopleByAddresses.ts:46`, `customers/encryption.ts:26` and `customers/lib/findBlindIndexMatches.ts:8`. Attachment pattern at `sync_excel/lib/upload-storage.ts:22`, partition at `attachments/lib/partitions.ts:25`, scope invariant at `attachments/lib/access.ts:26` and `attachments/AGENTS.md:53`, deal Files tab at `customers/backend/customers/deals/[id]/page.tsx:650`.
- **Compatibility and related specs.** Types, signatures, events, HTTP, schema and DI at `BACKWARD_COMPATIBILITY.md:74`, `BACKWARD_COMPATIBILITY.md:127`, `BACKWARD_COMPATIBILITY.md:187`, `BACKWARD_COMPATIBILITY.md:210`, `BACKWARD_COMPATIBILITY.md:222` and `BACKWARD_COMPATIBILITY.md:237`. See `.ai/specs/2026-06-08-deals-list-redesign.md`, `.ai/specs/2026-06-09-attachments-scope-invariant.md`, `.ai/specs/2026-04-03-customers-lead-funnel.md` and `.ai/specs/analysis/ANALYSIS-004-bamboohr-integration.md`.

## Changelog

### 2026-12-09

- Proposed Q1's subscriber-only, mapped-key Forms reader and durable UUID-attributed audit. Proposed Q2's map-reserved deal PK, command-only create input and recovery from a crash or competing delivery. Added owner PRs, compatibility implications and acceptance tests. Both decisions await maintainer approval and readiness re-review.
- Refreshed source references and corrected current behavior for event delivery, Forms file erasure, public rate limiting and Customers email lookup.

### 2026-11-16
- Corrected the stale role-less answer-read claim and removed false crash-safety/readiness claims. Recorded Q1–Q2 as explicit implementation blockers without widening the consent-projector trust boundary or choosing a new persistence contract.

### 2026-11-13
- **Dependency refresh for `forms` in core.** `forms` moved into `packages/core/src/modules/forms` in #6770 (2026-10-07) and is enabled by default from `@open-mercato/core`; the separate npm publish, `official-modules.json` activation, and peer-dependency steps are removed. `form_to_deals` now ships as a **core module** (`packages/core/src/modules/form_to_deals`) with `requires: ['customers', 'forms', 'attachments']`; the old "core cannot depend on an optional official module" rationale is dropped. References point at the core `forms` module (`license: 'MIT'`).
- **Source-attribution trust wording.** Reworded the contract to say the submitter can only choose among the binding's configured channels by which public slug they use, never supply a free-form value; added a residual-risk note that the label is channel-indicative, not proof of origin.
- **Binding length bound.** `source_label` and every `channel_map` value are capped at 150 characters in binding create/update validation, matching `dealCreateSchema.source`; a deal-create validation error is treated as terminal (`skipped`) instead of retried.
- **Terminology.** A `skipped` submission writes no deal, and therefore no deal `source` (the design has no separate attribution row).

### 2026-08-26
- Added **Architecture / Source-attribution contract**: server-resolved and allowlisted provenance, bounded strings, consent-gated, untrusted client context quarantined, visible only through authorized CRM surfaces, separate from outcome events, and no advertising/analytics SDK dependency. This codifies what the MVP already does and constrains later phases. Prompted by external review feedback on issue #3211.
- Blocker cleared: official-modules PR #23 merged 2026-06-24, so the "not yet on `develop`" concern is stale. The remaining precondition is a published `@open-mercato/forms` installed and activated in the CRM instance.

### 2026-06-17
- Renamed/generalized from `candidate_intake` to **`form_to_deals`** — a generic Forms→CRM-deal bridge; recruitment (ATS-lite) is now the primary documented use case, not the module identity (also serves lead/partner/RFP intake).
- Packaging decision: ships as an **official module** `@open-mercato/form-to-deals` (a module, NOT an integration-provider), tracking `forms` (dependency direction forces official, not core, while forms is official). Single official-modules PR after forms #23 publishes.
- (Earlier same day) re-pointed from a Webflow inbound-webhook adapter to `@open-mercato/forms`; applied 8 adversarial-review must-fixes (`findPeopleByAddresses` not a fabricated helper; CV read/write split; consent gate; erasure propagation; crash-safe first-write idempotency map; openApi/ACL-sync; clarified anonymous-token principal); added multi-channel attribution (JustJoin.IT/Webflow/OM); resolved placement (OSS, forms→core per OM team); confirmed JJIT external apply URL; reaffirmed ATS Non-Goals.
