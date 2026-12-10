# CLM 1: Contract Records, Record Types and Legal Entities

> **Status:** Draft. Open decisions are marked "Default" (see "Resolved assumptions")
> **Package:** `@open-mercato/clm` (new workspace package) · module id `clm`
> **Series:** spec 1 of 4. This spec is the foundation and owns the shared architecture, the full data model, encryption, ACL and events for the whole series. Later specs add behaviour only and ship no migrations.
> 1. **`2026-12-08-clm-1-records-and-legal-entities.md`** (this spec): Contract Records (metadata, CRM links, record number, owner handover, Copy Record, delete), Contract Record Types, our legal entities, list filters and sort.
> 2. [`2026-12-08-clm-2-files-and-lifecycle.md`](2026-12-08-clm-2-files-and-lifecycle.md): documents and versions inside the record, Signature Package, Contract State lifecycle, signature recording, date-driven transitions, the record workspace UI.
> 3. [`2026-12-08-clm-3-import-and-search.md`](2026-12-08-clm-3-import-and-search.md): import, text extraction per document version, search.
> 4. [`2026-12-08-clm-4-crm-tabs.md`](2026-12-08-clm-4-crm-tabs.md): Contracts tab on CRM detail pages.
>
> **Related:** `2026-07-08-documents-collaborative-editor.md` (workspace-package precedent), `2026-08-18-tenant-legal-documents-and-consent-versioning.md` (proposed single `legal_entity` configuration in `directory`, see A29), `2026-05-28-optimistic-locking-coverage-completion.md` (locking contract), `2026-09-15-fulltext-driver-list-document-ids.md` (list search contract used by spec 3).

## TLDR

**Key Points:**
- Sales teams keep their contracts in mailboxes and shared drives, outside the CRM that already holds the companies, people and deals those contracts belong to. Nobody can answer quickly "where is the signed copy, who owns it, what state is it in, and which of our companies signed it".
- This series proposes (future behavior) a contract lifecycle module built around the **Contract Record**: the workspace that represents one contract for its whole life. The record holds the metadata, both parties, the owner, the documents with all their versions, the Contract State and the history. The contract document is one element of the record, not the record itself.
- This first spec delivers the record with a human-readable record number, its metadata and CRM links, editing in every state except closed and cancelled, owner handover, Copy Record, delete, list filters and sorting, change history, and two settings pages: **Contract Record Types** (the configuration anchor for later per-type fields, templates and process flows) and **our legal entities** (the companies through which the organization signs).
- It also defines, once, the data model, encryption, ACL and events that specs 2 to 4 build on, so the first migration creates every table of the series.

**Scope (this spec):**
- Contract Record: record number, title, description, Contract Record Type (required), counterparty (company and/or person), optional deal, our legal entity, owner, value and currency (from the `currencies` module), Effective Date, Expiration Date, notice period. Every record created in this spec is in Contract State `draft`; the lifecycle arrives in spec 2.
- The amendment relation on the same table (A36): an amendment is a Contract Record linked to its parent, never an edit of the signed contract. Columns here, behaviour in spec 2.
- A configuration version stamp on every audit entry (A38).
- Create, edit (every state except `closed` and `cancelled`), owner handover, Copy Record, soft delete (any state, undoable), all through commands with audit log.
- Records list with filters (including state, record type and our legal entity) and sorting; detail page with the Details and History sections of the record workspace.
- Contract Record Types: admin-managed per organization, seeded with a short default list, required on every record, deactivatable, not deletable while in use.
- Our legal entities: CRUD API, a settings page, exactly one default per organization, preselected on new records.

**Concerns:**
- Contract metadata is sensitive. Titles, descriptions, display snapshots and closure reasons are encrypted.
- The model must let specs 2 to 4 and later slices (per-type configuration, templates and editor, e-signature, hierarchies, team, tasks, approvals) add tables and columns, never rebuild.

## Resolved assumptions

The brief's own resolved unknowns (sales contracts first, own MIT module in the main repository, no counterparty login, no changes to `documents`, search/filter/sort required, no renewal reminders, room for later growth) are honoured and not repeated. Specs 2 to 4 list only the assumptions specific to them and refer here for everything else.

Labels: **Confirmed** (decided), **Default** (chosen to keep the design consistent; open to change before implementation).

| # | Question | Chosen answer | Rationale |
|---|----------|---------------|-----------|
| A1 | One spec or several? | Four specs, each shipped as its own PR in order: 1 records, record types and legal entities; 2 documents, versions and lifecycle; 3 import and search; 4 CRM tabs. **Confirmed.** | Each part works without the later ones. Spec 1 holds the full data model so the later PRs add behaviour without migrations. |
| A2 | Package placement | New workspace package `packages/clm` (`@open-mercato/clm`, MIT, published), registered in `apps/mercato/src/modules.ts` and the create-app template like `documents`. | Follows the `documents` precedent. Keeps `@open-mercato/core` free of the editor dependencies a later slice brings. An optional business module that apps enable explicitly. |
| A3 | Package, module id and entity ids | Package `@open-mercato/clm`, module id `clm` (**Confirmed**); entities `clm:contract_record`, `clm:record_type`, `clm:contract_document`, `clm:document_version`, `clm:legal_entity`. Every module-owned id uses `clm`: ACL features, event and command ids, i18n keys, table and widget ids, queue names, API URLs (`/api/clm/...`) and backend pages (`/backend/clm/...`, `/backend/config/clm/...`). Table names keep the word "contract". | Module id, event ids, ACL feature ids, API URLs and widget ids become FROZEN or STABLE contracts once released (`BACKWARD_COMPATIBILITY.md`), so they are fixed before any code exists. `clm` follows the package-suffix = module-id convention. Like `auth`, it is a deliberate exception to plural module names: an acronym, not a noun to pluralize. |
| A4 | What is a Contract Record? | The workspace that represents one contract through its whole lifecycle, from first draft to closure: metadata, parties, owner, documents and their versions, Contract State and history. The contract document is one element of the record. One record keeps one id and one history for life. **Confirmed.** | A record that equals one document state cannot carry negotiation rounds, post-signature changes or a handover without splitting the contract across several ids. |
| A5 | How are document revisions modelled? | As versions inside the same record: `contract_documents` (one row per logical document) and `contract_document_versions` (1..n immutable versions per document). No record is created per revision. Behaviour in spec 2. **Confirmed.** | The record keeps its id, links and history while the document goes back and forth with the counterparty. A record per revision splits one contract into many rows that lists, CRM tabs and reports would have to stitch back together. |
| A6 | Record-level visibility | Organization-scoped and feature-gated: every user with `clm.view` in the organization sees every record of that organization. No per-record sharing. **Confirmed.** | Platform norm, no new access-control surface. A record team with view and edit rights is a later slice (see "Room for later"). |
| A7 | Contract State vs Signature Status | Two separate concepts. **Contract State** (`contract_records.state`) is the lifecycle of the record. **Signature Status** (`contract_documents.signature_status`) belongs to each document. Recording a signature sets the package documents to `signed` and moves the record to `awaiting_effective_date` or `active`; the lifecycle continues after that. Behaviour in spec 2. **Confirmed.** | Signing a document does not end a contract's life: it still waits for its Effective Date, runs, expires, is terminated and closed. |
| A8 | Contract State codes | `draft`, `in_review`, `in_signature`, `awaiting_effective_date`, `active`, `expired`, `terminated`, `closed`, `cancelled`, plus `applied` for amendment records only (A36); labels from i18n. `closed`, `cancelled` and `applied` are terminal in this series (no transition leaves them; only the immediate undo of `cancel` restores the previous state, spec 2 B4). Transitions in spec 2, in one transition table in code (`lib/process-flow.ts`). **Confirmed**; `applied` is a **Default**. | en-US code identifiers, localized labels. One table lets a later spec make the flow per record type without touching callers. An amendment has done its job once its changes reach the parent; it never runs, expires or closes on its own. |
| A9 | Editing a record after signature | Record metadata stays editable in every state except `closed`, `cancelled` and `applied` (`clm.manage`), with full before/after history in the command audit log, with one exception: once a main record is signed, its **amendable fields** (A36) change only through an amendment. A `PUT` that changes them answers `409 clm.errors.amendmentRequired`, except while `needs_review` is true (an import or copy not yet confirmed, spec 3). Signed documents are immutable (spec 2). Field-level editability per state is later per-record-type configuration. **Confirmed.** | The signed document is the evidence and stays frozen; a change to the signed commercial terms is itself a contract and needs its own document, approvals and Effective Date. Title, description, links and owner are not terms and stay editable for corrections. |
| A10 | Record type changes | `record_type_id` can be changed before signature (`draft`, `in_review`, `in_signature`) and, in any editable state, while `needs_review` is true (an import or copy not yet confirmed, spec 3); otherwise `409 clm.errors.recordTypeLocked`. **Default.** | The type will drive fields, templates and the process flow of the record. Changing it on a running contract would re-map its configuration under it; a signed import with the wrong batch type must still be correctable during its first review. |
| A11 | Owner after signature | Changeable in every state except `cancelled`, including `closed`, through a dedicated command `clm.record.reassign_owner` with an optional handover note. The new owner must be an active user of the organization holding `clm.view`. Not changeable through the generic update. **Confirmed**; allowing `closed` is a **Default**. | Handing over an active contract is a core use case (an owner leaves, a portfolio moves). Closed records still answer audit and settlement questions and need an accountable owner; cancelled records never came into force. A dedicated command gives every handover its own audit entry, event and note. |
| A12 | Contract Record Type | A module-owned configuration entity `contract_record_types` (`clm:record_type`), managed per organization on a settings page: immutable `code`, `name`, `description`, `is_active`, `sort_order`. Seeded with NDA, Master Service Agreement, Sales Contract and Other. Required on every record; cannot be deleted while referenced (`409`); can be deactivated (not offered for new records or type changes). **Confirmed.** | The type is the anchor that later per-type configuration hangs on (fields, templates, process flow, workflows, team, document placeholders, notifications, allowed child types, amendment field rules). A dictionary value has no id to hang configuration on, no lifecycle and no place to grow. |
| A13 | Per-type fields path | Custom fields support fieldsets per entity (`CustomFieldEntityConfig.fieldsets`, field `configJson.fieldset`, `singleFieldsetPerRecord`), and catalog products already pick a fieldset per record through a `custom_fieldset_code` column. A later spec enables custom fields on `clm:contract_record` (`ce.ts`) with one fieldset per record type and an additive `custom_fieldset_code` on `contract_record_types`. Not in this series. | Reuses an existing primitive instead of a contracts-owned field engine. Limit to note: the entity config allows at most 20 fieldsets, so organizations with more types share fieldsets. |
| A14 | Record number | `record_number`, generated at create as `CR-` plus a zero-padded per-organization sequence (`CR-000123`), unique per organization, increasing, immutable, never reused (deleted records keep theirs). Gaps are allowed: a create that fails or rolls back after claiming a number skips it. The number is claimed from a per-organization counter table `contract_record_sequences` with one atomic upsert on its own connection, outside the create transaction, the pattern `warranty_claims` uses (`services/claimNumberGenerator.ts`, `warranty_claim_sequences`, `em.getConnection().execute`). The integer is also stored as `record_sequence` for sorting. The sales generator is not reused. **Confirmed** (gaps allowed). | `SalesDocumentNumberGenerator` is bound to `SalesSettings`, sales document kinds and per-scope Postgres sequences, and lives inside `core/sales`; calling it from `clm` would couple the module to sales internals. Claiming outside the transaction holds the counter row lock only for the upsert itself, so parallel creates and imports never wait for each other's commit. |
| A15 | Editing, deletion and retention | Records in any state can be deleted: soft delete (`deleted_at`) of the record, its documents and versions, undoable, audited, gated by `clm.delete`. Stored files are never hard-deleted by this module. **Confirmed.** | Soft delete keeps undo and the audit trail working. In-product erasure of personal data still needs a later retention capability (see Risks). |
| A16 | Counterparty model | Nullable `company_id`, `person_id` (both `customers:customer_entity`, kind-checked) and `deal_id`, plus an encrypted display snapshot refreshed on every metadata save. A draft needs none; entering `in_signature` or recording a signature needs company or person (spec 2). The UI prefills company and person from a selected deal. The counterparty is always a CRM record; there is no separate Counterparty Profile entity. **Confirmed.** | FK id plus snapshot is the sanctioned cross-module pattern. The snapshot is for display when the CRM record is not visible; what was signed is frozen on the signed copy (A33). |
| A17 | Change history | Command audit log (`audit_logs` module, `action_logs` table) and the shared version history UI (`VersionHistoryPanel` / `VersionHistoryAction` from `@open-mercato/ui/backend/version-history`), covering metadata, owner handovers (with the note), state changes, documents and versions. Date-driven transitions run as commands with no user (`auth: null`, the pattern of `warranty_claims` sweeps), so their entries have `actorUserId = null` and show as "System". Every entry carries the configuration version it ran under (A38). No contracts-owned history table. | Every write is already a command with before/after snapshots; a handover reads the same trail. |
| A18 | Notice period | `notice_period_value` (int) plus `notice_period_unit` (`days`, `weeks`, `months`). | Later renewal reminders need calendar months. |
| A19 | Minimum data per state | Create: title and an active record type. Enter `in_signature`: title, record type, owner, company or person, an active legal entity of ours with `legal_name` and `address_country`, a primary `contract` document with at least one version, and at least one version on every other package document. Record signature: the same, except that the uploaded signed copy satisfies the document rule; plus `signedOn`. Terminate: `terminationDate`. Enforced in spec 2. **Confirmed.** | Lets a record start with almost nothing and still blocks sending an incomplete one for signature. |
| A20 | Dates and "today" | `effective_date`, `expiration_date`, `termination_date`. Date comparisons use the UTC calendar date: the platform has no organization timezone setting (none in `directory` or `auth`). The date job runs shortly after UTC midnight (spec 2). **Default.** | One unambiguous rule for the job, the commands and the tests. A per-organization timezone is "Room for later". |
| A21 | Where extracted text lives and how it is searched | Encrypted column `contract_document_versions.search_text` (≤ 500,000 characters), searched only through the `tokens` strategy. Behaviour in spec 3. | Self-contained, encrypted at rest, no plaintext egress. Text belongs to the exact version it came from. |
| A22 | How is extraction observed? | A contracts-owned polling job over the public `attachmentDocumentStructureService`. Behaviour in spec 3. | The attachments module emits no extraction-completed event; adding one is outside this series. |
| A23 | Which attachment partition? | The existing private `privateAttachments` partition, owner `entityId = 'clm:contract_record'`, record id = the record, protected by a contracts-owned access resolver. Behaviour in spec 2. | A peer module must not create partition rows. `documents` uses the same partition with its own resolver. |
| A24 | Metadata prefill on import | Record type chosen once for the batch (required), title from the file name, everything else filled or confirmed by the user; `needs_review` until saved once. No AI extraction of metadata in the MVP. Spec 3. **Confirmed.** | No AI provider dependency in this slice. |
| A25 | Bulk import | One file per request; the import page sends up to 20 files one by one. Spec 3. | Least new surface; each request is a normal undoable command. |
| A26 | CRM placement | Tabs on the v2 CRM detail pages. Spec 4. | Same spots `documents` uses. |
| A27 | ACL granularity | Five features: `clm.view`, `clm.manage` (edit metadata, documents, manual transitions, handover, copy), `clm.sign` (record a signature), `clm.delete`, `clm.settings.manage` (legal entities and record types). **Confirmed.** | Separates editing, signing, deleting and administering configuration. Feature ids are FROZEN, so the set stays small. |
| A28 | Global search | Records appear in global search through the `tokens` strategy for `clm.view` holders. Spec 3. | Same visibility rule as the list. |
| A29 | Who owns our legal entities? | The contracts module, in its own table `contract_legal_entities`, scoped by organization, several per organization with exactly one default. Could later be promoted to shared master data in `directory`. **Confirmed.** | `2026-08-18-tenant-legal-documents-and-consent-versioning.md` proposes a single `legal_entity` configuration owned by `directory` (`module_configs`, key `legal_entity`, value `{ name, email?, address?, registration? }`), keyed on the tenant alone and used as the data-controller identity on legal pages. A search of `packages/core/src/modules/directory` finds no legal-entity code, so it is not implemented. Contracts need several signing entities per organization (for example a Polish sp. z o.o. and an English Ltd), a default, an active flag, structured registration, tax and address fields, and a stable id that records reference and signed copies snapshot. Promoting it to `directory` later is a data move plus a deprecation bridge for the API. |
| A30 | Default legal entity rules | The first entity created in an organization becomes the default. Setting another as default demotes the current one in the same transaction. The default cannot be unset directly, deactivated or deleted while other entities exist; another entity must be made default first. Deleting the only remaining entity is allowed when no record references it. | Guarantees "exactly one default" whenever at least one entity exists. Mirrors the base-currency invariant in `currencies` (`commands/currencies.ts`: scope lock, demote on promote, cannot clear or delete the base). |
| A31 | Legal entity on new records | `POST /api/clm/records` without `ourLegalEntityId` assigns the organization's default entity; an explicit `null` leaves it empty. The create form preselects the default. Import (spec 3) and Copy Record follow the same rule when the carried entity is missing or inactive. | One server rule for every entry point. |
| A32 | Legal entity in use | An entity referenced by any non-deleted record cannot be deleted (`409`); it can be deactivated. Inactive entities are not offered for new records, cannot be newly chosen on an existing record, and block entering `in_signature` and recording a signature; records that reference one keep it and show a warning. | Deactivation is the reversible way to retire an entity. |
| A33 | Legal entity and counterparty snapshot | When a version becomes the signed copy (spec 2), its `signature_snapshot` freezes our legal entity's legal name, form, registration number, tax id, address and contact email plus the counterparty names at that moment. The record itself shows the live entity, because record metadata stays editable (A9). **Confirmed.** | What was signed is a fact about the signed document, not about the record, whose metadata may legitimately change later. |
| A34 | Scope of legal entities and record types | Per organization (`organization_id`, `tenant_id`), like every other contracts row. **Confirmed** (legal entities). | "Exactly one default per organization"; record types follow the same scope so configuration and records never cross organizations. |
| A35 | Copy Record | Allowed from any state (`clm.manage`). Creates a new, fully separate `draft` record with a new record number: metadata, CRM links, record type, value, dates, notice period, our legal entity (the organization default when the source's is inactive or deleted), owner = caller, `source = 'copy'`, `needs_review = true` so the copied dates and terms are verified. Not carried: documents, versions, signatures, state, termination date, closure reason, cancel reason, history, and the amendment columns (`parent_record_id`, `relation_type`, `amendment_kind`, `in_amendment`, `applied_at`, `applied_changes`), which are reset so the copy is always a plain main record. No lineage column; the audit entry records the source id. **Confirmed**; copying dates with `needs_review` is a **Default**. | Copy only speeds up filling in a new record; it is neither a revision nor an amendment, and a lineage link would read as a hierarchy. Dates are often similar (a renewal of the same terms), so copying them and forcing review saves typing without trusting stale values. |
| A36 | Amendments | An amendment is a Contract Record of its own with `relation_type = 'amendment'`, `parent_record_id` pointing at a signed main record, and `amendment_kind` `change` or `termination`. It has its own record number, owner, documents (its primary package document is the Amending Agreement or the Termination Letter), lifecycle and Effective Date. It is created with the parent's values; its **amendable fields** hold the proposed new values: `value` (the contract value, amount and currency together), `expiration_date`, `notice_period_value`, `notice_period_unit`. Counterparty, deal, our legal entity, record type and the parent's Effective Date cannot change through an amendment. When the signed amendment reaches its Effective Date, its changed amendable fields are written to the parent (a `termination` amendment instead sets the parent's `termination_date` to its Effective Date), the amendment moves to `applied` and keeps the applied changes (`applied_changes`, old and new value per field), and the parent's history shows the old value, the new value and the amendment as the source. If the parent can no longer accept the change when the amendment's date comes (closed, terminated, or expired for a termination), the amendment is cancelled by the system with `cancel_reason = 'parent_not_accepting'` instead of waiting forever. One open amendment per parent at a time; while it is open the parent carries `in_amendment = true` next to its state, which stays `active` (or `awaiting_effective_date`, `expired`). Amendments are never parents themselves and cannot be copied. Behaviour in spec 2. **Confirmed**, including the system cancellation of an amendment whose parent no longer accepts it; `applied` and the amendable field list are a **Default**. | Editing a signed contract in place loses the evidence of what changed, when and under which signed document, and makes "an amendment updates a field on the parent once activated" a rebuild later. A related record reuses the record's documents, versions, lifecycle and signature without a second model. The amendable list is the commercial terms; it becomes per-record-type configuration later. |
| A37 | Contract value and currency | The contract value is a platform Money value (`@open-mercato/shared/lib/money`, see "Money" under Data Models): an exact amount in one currency of the record's organization. The currency must be an active currency of that organization in the `currencies` module (any currency there, not a fixed list); `resolveMoney` rejects anything else, answered as `422 clm.errors.currencyInvalid`. The amount must fit the currency's minor units (`fitsCurrencyPrecision`, otherwise `422 clm.errors.amountPrecision`). A record keeps a stored value whose currency is later deactivated, because stored money restores from its own columns; choosing that currency anew is rejected. When the `currencies` module is not registered, no value can be set (`422 clm.errors.currencyInvalid`); records without a value still save. No conversion to a reference currency in this series. **Confirmed.** | One list of currencies per organization, kept where the rest of the platform keeps it, and one money type across the platform. Open for the approvals slice: how value thresholds compare contracts in different currencies (Room for later). |
| A38 | Configuration version on history | `contract_record_types.config_version` (int, starts at 1) increases on every record type update. `lib/process-flow.ts` exports `PROCESS_FLOW_VERSION`, raised whenever the transition table or `deriveDateState` changes. Every `clm` command writes `{ clmConfig: { processFlowVersion, recordTypeId, recordTypeConfigVersion } }` into the action log context (`CommandLogMetadata.context`, stored in `action_logs.context_json`). Later configuration (fields, templates, workflows, approval rules) adds its own version keys to the same object. **Confirmed**; the shape is a **Default**. | The question "under which rules did this step happen" cannot be answered for entries written before the stamp exists, so the stamp ships with the first command. The audit log already stores a context per entry, so no new table is needed. |

## Overview

The CLM module gives an Open Mercato organization one place for its sales (after MVP also procurement and other) contracts, tied to the CRM records they concern. Each contract lives in a **Contract Record**: a workspace that keeps the commercial facts (who signs on each side, what, how much, from when to when, how long the notice period is, who owns it, what state it is in), the documents and every version of them (spec 2), and the full history, from the first draft to closure.

A contract has two sides. The counterparty is the CRM company and/or person (optionally a deal). Our side is one of the organization's own legal entities: the company running Open Mercato often signs through more than one registered company. An admin keeps that list on a settings page, marks one as default, and every new record starts with the default.

Every record has a **Contract Record Type** (NDA, Master Service Agreement, Sales Contract and so on). In this series the type classifies records and drives filters; its real job is to be the anchor for later per-type configuration, so it is an entity of its own from day one.

> **Market reference:** SuiteCRM's open-source contracts module (AOS Contracts) models a contract as a record linked to an account, a contact and an opportunity, with a contract manager, value and currency, start and end dates, a type and a status. Adopted: the CRM-linked record, a responsible user, value with currency, dates and type. Not adopted: line items (quotes and orders own lines), status as a single flat field mixing signature and lifecycle, and renewal reminder dates on the base record (a later slice). Dedicated CLM products treat the record as a workspace with versioned documents, a lifecycle that continues after signature, and record types as the root of configuration; adopted here. ERP suites such as Odoo keep several "companies" per database and stamp the issuing company on each commercial document; adopted as our legal entity with a default and a frozen snapshot on the signed copy.

## Problem Statement

1. **No home for contracts.** Contracts live in mailboxes, shared drives and desktops. Finding the signed version depends on who remembers where it went.
2. **No state.** Nobody can see whether a contract is being drafted, out for signature, waiting to start, running, expired or terminated.
3. **Legacy files are unsearchable.** Existing contracts are scanned PDFs and Word files (spec 3).
4. **No link to the customer.** From a company or a deal, a user cannot see which contracts exist (spec 4).
5. **No trace of changes.** Nobody knows who changed a value or an expiration date, and when, or who handed a contract to whom.
6. **Unclear signing party on our side.** When an organization trades through several registered companies, nobody records which one signed, with which registered details at the time.
7. **No handover.** When an owner leaves, their contracts have no accountable person and no trail the next owner can read.

## Proposed Solution

A new module `clm` in a new workspace package, built on existing platform primitives:

- **Records** through the CRUD factory (`makeCrudRoute`) and commands for every write, with a per-organization record number.
- **Record types** and **our legal entities** as contracts-owned configuration tables with their own CRUD routes, commands and settings pages.
- **CRM context** through FK ids plus encrypted display snapshots, validated with the query engine.
- **History** through the command audit log and the shared `VersionHistoryPanel`.
- Specs 2 to 4 add documents, versions and the lifecycle, import with text extraction and search, and the CRM tabs on top of the same tables.

### Design decisions

| Decision | Rationale |
|----------|-----------|
| The record is the contract's workspace for life; documents and versions live inside it (A4, A5) | One id, one history, one row in lists and CRM tabs for each contract, whatever happens to its documents. |
| Contract State on the record, Signature Status on documents (A7) | Signing is one event in the lifecycle, not its end. |
| Metadata editable in every non-terminal state, except signed commercial terms; signed documents immutable (A9) | Corrections stay cheap; the signed document stays the evidence of what was agreed. |
| Amendments as linked records on the same table (A36) | A change to signed terms has its own document, lifecycle and Effective Date, and the parent's history names its source. |
| Configuration version on every audit entry (A38) | History can always say which rules a step ran under; this cannot be filled in later. |
| Owner handover as its own command (A11) | Each handover has an audit entry, an event and a note the next owner can read. |
| Record type as an entity with an immutable code (A12) | A stable id and code for later configuration and integrations; names stay editable. |
| Current metadata on `contract_records`; snapshots only where data lives outside the row (counterparty for display, our legal entity and counterparty frozen on the signed copy) | One source of truth for list, filter and sort; the signed copy keeps what was signed. |
| Legal entities owned by contracts (A29) | Self-contained module; no dependency on an unimplemented `directory` configuration with a different shape. |
| Default entity invariant enforced in commands with a scope lock and a partial unique index (A30) | Two admins promoting different entities at once cannot leave zero or two defaults. Same approach as the base currency. |
| Record number from a counter table claimed by atomic upsert outside the create transaction (A14) | Unique and increasing per organization under concurrency, without depending on sales internals and without making creates wait for each other; gaps are accepted. |

### Alternatives considered

| Alternative | Why rejected |
|-------------|--------------|
| Extend the `documents` module | Another team's module whose non-goals (approvals, task assignment, external access) are core to contracts. |
| Module inside `@open-mercato/core` | Later editor dependencies would add weight to every app. |
| One record per revision (a frozen row per agreement state; "Create copy" to revise) | The record is the contract's workspace, not one document state. Revisions as copies split one contract across several ids and histories, block editing an active contract, block owner handover after signature, and make lists and CRM tabs show several rows for one contract. |
| A single `status` field mixing signature and lifecycle (`draft`, `finalized`, `signed`) | Signing does not end the lifecycle; the contract still waits, runs, expires, is terminated and closed (A7). |
| Contract type as a dictionary value | The type is the foundation of configuration that later links fields, conditions, templates, workflows and process flows. A dictionary value has no id to attach configuration to and no lifecycle (A12). |
| Reuse the sales document number generator | Bound to sales settings, document kinds and core internals (A14). |
| Use the `directory` `legal_entity` configuration from the legal-documents spec | Not implemented; one value per tenant; no id to reference, no default, no active flag, no structured tax and address fields. See A29. |
| Our legal entity as free-text fields on each record | No consistency, no default, no filter by entity, and every record re-typed by hand. |
| Our legal entity as a CRM company record | Mixes our own companies with customers in CRM lists, search and pipelines, and gives `clm` a hard dependency on `customers` for its core rule. |

## User Stories / Use Cases

- **An admin** adds the organization's two registered companies with their registration numbers, tax ids and registered addresses, and marks one as default. (Legal entities settings.)
- **An admin** renames the seeded "Sales Contract" type, adds "Framework Agreement" and deactivates "Other". (Record types settings.)
- **An account executive** creates a record for a deal, picks the record type, and gets record number `CR-000124`; our legal entity is already set to the default. (Create, number, preselect.)
- **A sales operations analyst** filters active records of type Master Service Agreement signed through one of our legal entities that expire in the next 90 days, sorted by expiration date. (Filters, sort.)
- **A sales manager** corrects the description of an active contract and later reviews who changed it and when; a new price goes through an amendment (spec 2). (Edit after signature, history.)
- **A sales manager** hands the contracts of a departing colleague to a new owner with a short note on open points. (Owner handover.)
- **An account executive** starts a new record for a similar customer by copying an existing one and checks the copied dates. (Copy Record.)
- **An admin** deactivates a legal entity that no longer trades; existing records keep it, new records cannot choose it. (Deactivate in use.)

## Architecture

```mermaid
flowchart LR
  subgraph clm["@open-mercato/clm (new)"]
    API["API routes<br/>records, record-types, legal-entities"] --> CMD["commands<br/>clm.*"]
    CMD --> DB[("contract_records<br/>contract_record_sequences<br/>contract_record_types<br/>contract_documents<br/>contract_document_versions<br/>contract_legal_entities")]
    SET["settings pages<br/>record types, legal entities"] --> API
    UI["records pages"] --> API
  end
  subgraph core["@open-mercato/core (existing, unchanged)"]
    QE["queryEngine<br/>(customers, auth users)"]
    RBAC["rbacService"]
    AUD["audit_logs"]
    QI["query index"]
  end
  CMD -->|validate links, snapshots| QE
  CMD -->|owner holds clm.view| RBAC
  CMD --> AUD
  CMD -->|side effects| QI
```

Takeaway: everything new lives in `@open-mercato/clm`; it reads CRM and user data only through the query engine and RBAC service and changes no core module. Specs 2 to 4 add the attachments, scheduler, search and widget-injection edges to this picture.

### Module files

`packages/clm/src/modules/clm/`: `index.ts`, `acl.ts`, `setup.ts`, `di.ts`, `events.ts`, `encryption.ts`, `data/entities.ts`, `data/validators.ts`, `lib/record-number.ts`, `commands/records.ts`, `commands/record-types.ts`, `commands/legal-entities.ts`, `api/openapi.ts`, `api/records/route.ts` (`/api/clm/records`), `api/records/[id]/reassign-owner/route.ts`, `api/records/[id]/copy/route.ts`, `api/record-types/route.ts` (`/api/clm/record-types`), `api/legal-entities/route.ts` (`/api/clm/legal-entities`), `backend/clm/records/**`, `backend/config/clm/record-types/**`, `backend/config/clm/legal-entities/**`, `i18n/*.json`, `migrations/*`, `__integration__/*`. API URLs are `/api/<module id>/<api subfolder>` and backend URLs follow the folder path under `backend/`, nested under the module id as in `customers` and `sales`. Specs 2 to 4 add `lib/process-flow.ts`, `data/attachment-access.ts`, document, version, transition and sign routes and commands, `workers/clm-state-sweep.ts`, `search.ts`, `workers/clm-version-text.ts`, `widgets/**`.

No `notifications.ts`, `ai-tools.ts`, `analytics.ts` or `ce.ts` in this series. Enabling custom fields on `clm:contract_record` later is additive (A13).

### Commands

All writes are commands executed through the command bus, so each produces an audit log entry with before/after snapshots and, where listed, an undo token.

| Command | Effect | Undo |
|---------|--------|------|
| `clm.record.create` | Claims the next record number (A14, before the transaction opens), creates a `draft` record (`source = 'manual'`, `state_changed_at = now`). Requires an active record type. Assigns the default legal entity when `ourLegalEntityId` is omitted (A31) and the caller as owner when `ownerUserId` is omitted. Writes the counterparty snapshot. | Soft-deletes it. The number is not reused. |
| `clm.record.update` | Updates metadata, links and our legal entity. Rejected in `closed`, `cancelled` and `applied` (`409 clm.errors.recordReadOnly`). Record type changes only before signature or while `needs_review` (A10). On a signed main record, changes to amendable fields → `409 clm.errors.amendmentRequired` unless `needs_review` (A9). On an amendment, counterparty, deal, our legal entity and record type are read-only (`409 clm.errors.amendmentFieldLocked`). Owner, state, termination date and closure reason are not part of the input. Refreshes the counterparty snapshot. Clears `needs_review`. From spec 2, re-evaluates date-driven state in the same transaction. | Restores the before snapshot, while `updated_at` still equals the command's after-state; otherwise 409. |
| `clm.record.reassign_owner` | Sets `owner_user_id` (A11). Rejected in `cancelled` (`409 clm.errors.recordReadOnly`) and when the new owner equals the current one (`422 clm.errors.ownerUnchanged`). Stores the optional note in the audit entry. Emits `clm.record.owner_changed` and `clm.record.updated`. | Restores the previous owner (same freshness rule), emitting `clm.record.owner_changed` again. |
| `clm.record.copy` | Creates a new `draft` record from the source per A35 in one transaction. Does not write the source. An amendment cannot be copied (`422 clm.errors.amendmentNotCopyable`). Emits `clm.record.created` for the copy. | Soft-deletes the copy, same freshness rule on the copy. |
| `clm.record.delete` | Soft-deletes a record in any state with its live document and version rows (A15), and a main record's live amendments with theirs. The undo payload lists the ids this command soft-deleted. Deleting an open amendment clears the parent's `in_amendment`, bumps the parent's `updated_at` and emits `clm.record.updated` on the parent. Stored files are kept. | Restores only the rows listed in the undo payload (rows deleted earlier stay deleted), only while the record's `updated_at` still equals the command's after-state; otherwise 409. Restoring an open amendment also requires the parent's `updated_at` to equal the value the delete left and no other open amendment on the parent; it then re-sets the parent's `in_amendment`. Otherwise `409 clm.errors.amendmentInProgress`. |
| `clm.record_type.create` | Creates a type; `code` unique per organization among non-deleted types. | Soft-deletes it. |
| `clm.record_type.update` | Updates `name`, `description`, `isActive`, `sortOrder` and raises `config_version` by one (A38). A changed `code` → `422 clm.errors.recordTypeCodeImmutable`. | Restores the before snapshot except `config_version`, which is raised again (a version number is never reused). |
| `clm.record_type.delete` | Soft-deletes a type. Rejects when referenced by any non-deleted record (`409 clm.errors.recordTypeInUse`, with the count). | Restores it; `409 clm.errors.recordTypeCodeTaken` when another live type took the code meanwhile. |
| `clm.legal_entity.create` | Creates an entity. Becomes default when it is the first non-deleted entity of the organization, or when `isDefault: true` (demoting the current default). | Soft-deletes it and restores the demoted default. |
| `clm.legal_entity.update` | Updates fields, `isActive`, `isDefault: true` (promote). Rejects clearing the default flag (`422 clm.errors.legalEntityDefaultUnset`) and deactivating the default (`422 clm.errors.legalEntityDefaultInactive`). | Restores the before snapshot of the entity and of the demoted default. |
| `clm.legal_entity.delete` | Soft-deletes an entity. Rejects when referenced by any non-deleted record (`409 clm.errors.legalEntityInUse`, with the count) and when it is the default while other non-deleted entities exist (`409 clm.errors.legalEntityDefaultDelete`). | Restores it; if it was the default, restores the default flag only when no other default exists. |

Legal-entity commands that touch the default flag take a transaction-scoped advisory lock on `(tenant_id, organization_id)` before reading the current default, then, inside the same `withAtomicFlush(..., { transaction: true })`, demote the current default in its own phase (flushed first) and promote the new one in the next phase. Partial unique indexes cannot be deferred, so the demote must reach the database before the promote. The partial unique index on the default flag is the backstop; a violation of `clm_legal_entities_default_uq` maps to `409 clm.errors.legalEntityDefaultConflict`.

Unique-violation mapping uses the constraint names from Data Models: `clm_records_open_amendment_uq` → `409 clm.errors.amendmentInProgress`, `clm_record_types_code_uq` → `409 clm.errors.recordTypeCodeTaken`, `clm_legal_entities_default_uq` → `409 clm.errors.legalEntityDefaultConflict`. Any other violation is an internal error.

Every hand-written loader (commands, action routes, the workers) puts `tenantId`, `organizationId` and, for ordinary mutations, `deletedAt: null` in the `where` of `findWithDecryption` / `findOneWithDecryption`, including child loads by `record_id` / `document_id` and locking reads; the decryption `scope` argument only selects the key. Undo and redo lookups include soft-deleted rows but still filter by scope.

Owner validation (create, reassign, copy): the user must belong to the record's tenant, have access to the organization, be active, and hold `clm.view` in that organization (`rbacService.userHasAllFeatures`, wildcard-aware); otherwise `422 clm.errors.ownerInvalid`, which does not reveal whether the user exists.

Every command stamps the configuration version into its audit entry (A38).

Spec 2 adds `clm.document.create`, `clm.document.update`, `clm.document.reorder`, `clm.document.delete`, `clm.document.add_version`, `clm.record.transition`, `clm.record.sign`, `clm.amendment.create`, `clm.amendment.apply` and the system command `clm.record.apply_date_state`. Spec 3 adds `clm.version.sync_text` and `clm.record.import`.

### Events

`events.ts`, `createModuleEvents`, FROZEN once released. Declared in full in this spec so later specs only emit them:

| Event id | Category | Emitted by |
|----------|----------|------------|
| `clm.record.created` | crud | create, copy (on the new record), import (spec 3) |
| `clm.record.updated` | crud | update, reassign owner |
| `clm.record.deleted` | crud | delete |
| `clm.record.state_changed` | lifecycle | transitions, sign, date-driven moves, state re-evaluation on update (spec 2), signed import (spec 3) |
| `clm.record.owner_changed` | lifecycle | reassign owner and its undo |
| `clm.document.created` | crud | document create, sign creating a primary document, import (specs 2, 3) |
| `clm.document.version_added` | crud | add version, sign, import (specs 2, 3) |
| `clm.document.signed` | lifecycle | sign, once per document that became `signed` (spec 2), signed import (spec 3) |
| `clm.amendment.applied` | lifecycle | amendment apply, when an amendment's changes reach its parent (spec 2) |
| `clm.record_type.created` / `updated` / `deleted` | crud | record type commands |
| `clm.legal_entity.created` / `updated` / `deleted` | crud | legal entity commands (one `updated` per changed row on default changes) |

Payloads carry ids and scope only (`id`, `recordId` where applicable, `tenantId`, `organizationId`), no metadata values. `clm.record.state_changed` adds `from`, `to` (state codes) and `actor` (`user` | `system`); `clm.record.owner_changed` adds `previousOwnerUserId` and `ownerUserId`. `clm.record.*` events on an amendment add `parentRecordId`; `clm.amendment.applied` carries `id` (the amendment), `recordId` (the parent), `kind` and `changedFields` (field names only). Document edits, reorder and removal emit no event of their own in this series (adding `clm.document.updated|deleted` later is additive). Nothing in this series subscribes to these events.

Side effects follow `packages/core/AGENTS.md` → Entity Update Safety: entity writes inside `runCrudCommandWrite` / `withAtomicFlush` with `{ transaction: true }`; events, query-index updates (`indexer: { entityType, cacheAliases }`) and cache invalidation after commit.

## Data Models

The migration in this spec creates every table of the series. Check constraints and partial or expression indexes are declared on the entities with the MikroORM v7 decorators `@Check({ name, expression })` and `@Index({ name, expression })` (precedent: `packages/documents/src/modules/documents/data/entities.ts`, `packages/core/src/modules/customers/data/entities.ts`), so they live in `.snapshot-open-mercato.json` and `yarn db:generate` stays clean; no hand-written SQL. Constraint names start with `clm_` and stay within 63 characters. All tables carry `id uuid pk`, `tenant_id uuid not null`, `organization_id uuid not null`, `created_at`, `updated_at`, `deleted_at` (the counter table `contract_record_sequences` has no `deleted_at`). Every query filters by both scope columns. Same-module relations use `@ManyToOne(..., { mapToPk: true })`; cross-module ids are plain uuid columns with no ORM relation.

### ContractRecord (`contract_records`, entity id `clm:contract_record`), user-editable, optimistic lock ON

| Column | Type | Notes |
|--------|------|-------|
| `record_number` | varchar(30) | `CR-` + zero-padded sequence (min. 6 digits). Generated at create (A14), immutable. Plaintext (needed for exact lookup). |
| `record_sequence` | int | The claimed integer behind `record_number`; immutable. Used for the `recordNumber` sort, because varchar order puts `CR-1000000` before `CR-200000`. |
| `title` | text | Required. Encrypted. |
| `description` | text null | Encrypted. |
| `record_type_id` | uuid | Required. Same-module FK to `contract_record_types` (`mapToPk`, no cascade). |
| `state` | varchar(30) | Contract State (A8), default `draft`. |
| `state_changed_at` | timestamptz | Set at create and on every state change. |
| `our_legal_entity_id` | uuid null | Same-module FK to `contract_legal_entities` (`mapToPk`, no cascade). |
| `company_id` | uuid null | `customers:customer_entity` (kind `company`). |
| `person_id` | uuid null | `customers:customer_entity` (kind `person`). |
| `deal_id` | uuid null | `customers:customer_deal`. |
| `counterparty_snapshot` | jsonb null | `{ companyName, personName, dealTitle }`. Encrypted. Display only; refreshed on create, every metadata save and copy. |
| `owner_user_id` | uuid | `auth:user`; defaults to the creating user; changed only by `reassign_owner`. |
| `value_amount`, `value_currency_code`, `value_currency_decimal_places` | numeric, text, int; all null or all set | The contract value as an embedded `MoneyColumns` (property `value`, prefix `value_`, nullable). Amount ≥ 0. Written with `moneyToColumns` and read with `moneyFromColumns` at the command boundary (A37). |
| `effective_date` | date null | Effective Date. |
| `expiration_date` | date null | Expiration Date; on a main record `≥ effective_date` when both set. On an amendment it holds the proposed parent value and must be `≥` the parent's Effective Date (command check, `422 clm.errors.dateRangeInvalid`); it is not compared with the amendment's own Effective Date. |
| `notice_period_value` | int null | 0 to 3650. Requires the unit. |
| `notice_period_unit` | varchar(10) null | `days` \| `weeks` \| `months`. |
| `termination_date` | date null | On a main record only. Set only when a `termination` amendment is applied (spec 2): its Effective Date becomes the parent's termination date. A signed termination amendment still waiting for its Effective Date is the pending termination; the parent's column stays empty until then. |
| `closure_reason` | text null | Optional, set by the close action (spec 2). Encrypted. |
| `cancel_reason` | varchar(30) null | On an amendment cancelled by the system: `parent_not_accepting` (A36, spec 2 B16). Null for a user `cancel`. |
| `parent_record_id` | uuid null | Same-module FK to `contract_records` (`mapToPk`, no cascade). Set only on amendments (A36); later also on hierarchy children. |
| `relation_type` | varchar(20) null | `amendment`; null for a main record. Later `child` for hierarchies. Immutable after create. |
| `amendment_kind` | varchar(20) null | `change` \| `termination`; set exactly when `relation_type = 'amendment'`. Immutable. |
| `in_amendment` | boolean default false | On a main record: an amendment of it is open (not `applied`, `cancelled` or deleted). Never overrides `state`. Written only by amendment commands. |
| `applied_at` | timestamptz null | On an amendment: when its changes reached the parent. |
| `applied_changes` | jsonb null | On an applied amendment: `{ [field]: { from, to } }` for every amendable field it wrote to the parent (for a termination, `termination_date`); for `value`, `from` and `to` are `MoneySnapshot`s (`snapshotMoney`) or `null`. Written once by `clm.amendment.apply`, never changed. Encrypted. Read by the Amendments tab, because after apply the parent's values equal the amendment's and the difference can no longer be derived. |
| `source` | varchar(20) | `manual` \| `import` \| `copy` \| `amendment`. |
| `needs_review` | boolean default false | True for imports and copies until the metadata is saved once. |
| `created_by_user_id` | uuid | |
| `updated_at` | timestamptz | `onCreate` + `onUpdate`, returned as `updatedAt`. |

Indexes: unique `clm_records_number_uq (organization_id, tenant_id, record_number)`; `(organization_id, tenant_id, record_sequence)`; `(organization_id, tenant_id, deleted_at)`; partial `(organization_id, tenant_id, updated_at) where deleted_at is null`; `(organization_id, tenant_id, state)`; `(organization_id, tenant_id, record_type_id)`; partial `(organization_id, tenant_id, state, effective_date) where deleted_at is null` and partial `(organization_id, tenant_id, state, expiration_date) where deleted_at is null` (list date filters and the spec 2 date job); partial `(organization_id, tenant_id, termination_date) where termination_date is not null and deleted_at is null`; `(organization_id, tenant_id, our_legal_entity_id)`; `(company_id)`, `(person_id)`, `(deal_id)`, `(owner_user_id)`; `(parent_record_id)`; partial unique `clm_records_open_amendment_uq (parent_record_id) where relation_type = 'amendment' and state not in ('applied', 'cancelled') and deleted_at is null` (one open amendment per parent, A36); partial `(organization_id, tenant_id, relation_type) where deleted_at is null`. The remaining list filters and sorts (`source`, `currency`, value range, `needsReview`, `inAmendment`, `createdAt`, `valueAmount`, `stateChangedAt`) run on the organization-scoped rows without a dedicated index, which is acceptable at contract volumes (thousands of records per organization).

Check constraints (all named `clm_records_*_chk`): `state in (…ten codes…)`; `state <> 'applied' or relation_type = 'amendment'`; `relation_type is null or state not in ('expired', 'terminated', 'closed')` (amendments never run, expire, terminate or close); `relation_type is not null or (applied_at is null and applied_changes is null and cancel_reason is null)`; `relation_type is null or relation_type = 'amendment'` (widened later); `(relation_type is null) = (parent_record_id is null)`; `(amendment_kind is not null) = (coalesce(relation_type, '') = 'amendment')`; `amendment_kind is null or amendment_kind in ('change', 'termination')`; `relation_type is null or not in_amendment`; `cancel_reason is null or (state = 'cancelled' and cancel_reason in ('parent_not_accepting'))`; `source in (…)`; `notice_period_unit in (…)`; `(value_amount is null) = (value_currency_code is null) and (value_amount is null) = (value_currency_decimal_places is null)`; `value_amount is null or value_amount >= 0`; `relation_type is not null or expiration_date is null or effective_date is null or expiration_date >= effective_date` (main records only; amendments are checked against the parent in the command); `termination_date is null or (relation_type is null and state in ('terminated', 'closed'))` (set only when a termination amendment is applied); `closure_reason is null or state = 'closed'`.

### ContractRecordSequence (`contract_record_sequences`), written only by `lib/record-number.ts`

| Column | Type | Notes |
|--------|------|-------|
| `id` | uuid | `gen_random_uuid()` on insert. |
| `next_number` | int | Next number to hand out. |
| `created_at`, `updated_at` | timestamptz | |

Unique `clm_record_sequences_scope_uq (tenant_id, organization_id)`, no `deleted_at`. Rows are created lazily by the claiming statement (A14), run with `em.getConnection().execute` outside the create transaction:

```sql
insert into contract_record_sequences (id, organization_id, tenant_id, next_number, created_at, updated_at)
values (gen_random_uuid(), ?, ?, 2, now(), now())
on conflict (tenant_id, organization_id)
do update set next_number = contract_record_sequences.next_number + 1, updated_at = now()
returning next_number - 1 as sequence
```

The first claim of an organization returns 1. No entity id, no API, not user-editable.

### ContractRecordType (`contract_record_types`, entity id `clm:record_type`), user-editable, optimistic lock ON

| Column | Type | Notes |
|--------|------|-------|
| `code` | varchar(50) | Required, `^[a-z0-9_]+$`, immutable after create. |
| `name` | varchar(200) | Required. Plaintext (configuration, sorted and searched on the settings list). |
| `description` | text null | Plaintext. |
| `is_active` | boolean default true | Inactive types are not offered for new records, copies or type changes. |
| `sort_order` | int default 0 | Order in selects and the settings list. |
| `config_version` | int default 1 | Raised by every `clm.record_type.update`; stamped into audit entries (A38). |
| `created_by_user_id` | uuid null | Null for seeded rows. |
| `updated_at` | timestamptz | `onCreate` + `onUpdate`, returned as `updatedAt`. |

Indexes: `(organization_id, tenant_id, deleted_at)`; partial unique `clm_record_types_code_uq (organization_id, tenant_id, code) where deleted_at is null`; `(organization_id, tenant_id, sort_order)`.

### ContractDocument (`contract_documents`, entity id `clm:contract_document`), written only by commands on the parent record

Behaviour in spec 2; created here so that spec ships no migration.

| Column | Type | Notes |
|--------|------|-------|
| `record_id` | uuid | Same-module FK to `contract_records`. |
| `title` | text | Encrypted. Defaults to the first file name without extension. |
| `kind` | varchar(20) | `contract` \| `schedule` \| `supporting` \| `other`. On an amendment record (A36) the primary `contract` document is the Amending Agreement or the Termination Letter; there is no separate amendment document kind. |
| `in_signature_package` | boolean default false | Part of the Signature Package (Contract Package) vs other Documents. |
| `is_primary` | boolean default false | The main contract document; exactly one per record. |
| `package_order` | int null | Position in the Signature Package; set only for package documents. |
| `signature_status` | varchar(20) default `not_signed` | `not_signed` \| `signed`. Later e-signature adds `sent`, `declined` additively. |
| `signed_on` | date null | Business date of signature. |
| `current_version_id` | uuid null | Latest live version. Same-module reference without a database FK constraint (avoids a cycle with versions). Commands keep it pointing at a live version; readers that find it pointing at a deleted or missing version fall back to the highest live `version_number`. |
| `created_by_user_id` | uuid | |
| `updated_at` | timestamptz | |

Exempt from its own optimistic lock (sub-resource guarded by its parent aggregate, `packages/core/AGENTS.md` → Database Entities): every user write goes through a record command that checks the record's `updatedAt` and bumps it. Indexes: `(record_id, deleted_at)`; partial unique `clm_documents_primary_uq (record_id) where is_primary and deleted_at is null`; `(record_id, in_signature_package, package_order)`; unique `clm_documents_id_record_uq (id, record_id)` (target of the versions' composite FK). Check constraints: `kind in (…)`; `signature_status in (…)`; `not is_primary or (kind = 'contract' and in_signature_package)`; `package_order is null or in_signature_package`; `signed_on is null or signature_status = 'signed'`.

### ContractDocumentVersion (`contract_document_versions`, entity id `clm:document_version`), immutable once written

| Column | Type | Notes |
|--------|------|-------|
| `document_id` | uuid | Same-module FK to `contract_documents`. |
| `record_id` | uuid | Same-module FK to `contract_records`, denormalized for scoping, the attachment resolver and search mapping. A composite FK `(document_id, record_id)` → `contract_documents (id, record_id)` guarantees it equals the document's record. |
| `version_number` | int | 1..n per document, never reused: the next number is `max + 1` over all versions of the document, deleted ones included, computed with the document row locked. |
| `attachment_id` | uuid | `attachments:attachment` in the private partition, owner `clm:contract_record` / `record_id`. Two versions of one document may reference the same attachment (a signed copy picked from an existing version, spec 2). |
| `file_name` | text | Encrypted. Snapshot of the stored name. |
| `mime_type` | varchar(150) | |
| `file_size` | bigint | |
| `note` | text null | Encrypted, ≤ 2,000 characters, e.g. "sent to counterparty", "returned with redlines". |
| `origin` | varchar(20) | `upload` \| `import` \| `signed_copy`; later `generated`. |
| `is_signed_copy` | boolean default false | The executed copy of this document. |
| `signature_snapshot` | jsonb null | Set with `is_signed_copy` (A33): `{ ourLegalEntity: { legalName, legalForm, registrationNumber, taxId, address: { street, city, postalCode, country }, contactEmail } \| null, counterparty: { companyName, personName }, signedOn }`. Fixed shape, zod-validated, fields nullable for legacy imports. Encrypted. |
| `text_status` | varchar(20) default `pending` | `pending` \| `ready` \| `unavailable` \| `failed`. |
| `text_status_reason` | varchar(50) null | e.g. `timeout`, `extraction_unavailable`, `unsupported_type`, `encrypted_pdf`, `access_denied`, `truncated`. |
| `search_text` | text null | Extracted text, ≤ 500,000 chars. Encrypted. Excluded from every API response. Mapped as a lazy property (`lazy: true`) and left out of every list projection, so it is loaded and decrypted only by the spec 3 sync command and the search indexer, never by version or document reads. |
| `text_requested_at` | timestamptz null | When extraction was last requested (upload or retry, spec 3). Drives the "pending for more than 10 minutes" retry rule. |
| `text_synced_at` | timestamptz null | |
| `uploaded_by_user_id` | uuid | Also the text worker's actor (spec 3). |

Immutability: the file, metadata, origin and signature columns never change after insert. The text columns are derived data written only by the spec 3 sync command, and `deleted_at` follows the parent document or record on delete and undo. No optimistic lock (no user edits). Indexes: unique `clm_versions_number_uq (document_id, version_number)` over all rows, deleted ones included; partial unique `clm_versions_signed_copy_uq (document_id) where is_signed_copy and deleted_at is null`; `(record_id, deleted_at)`; `(attachment_id)`. The text worker is driven by queue jobs keyed by version id, so no text-status index is needed. Check constraints: `origin in (…)`; `text_status in (…)`; `origin <> 'signed_copy' or is_signed_copy`.

### LegalEntity (`contract_legal_entities`, entity id `clm:legal_entity`), user-editable, optimistic lock ON

The table name carries the module prefix so it cannot collide with a shared `legal_entities` table if one is introduced in `directory` later (A29).

| Column | Type | Notes |
|--------|------|-------|
| `legal_name` | text | Required, 1–300. Full registered name. Plaintext (business identity, needed for sort and search on the settings list). |
| `legal_form` | varchar(100) null | Free text, e.g. `sp. z o.o.`, `Ltd`, `GmbH`. |
| `registration_number` | text null | Company register number. Encrypted (for a sole trader it identifies a person). |
| `registration_number_hash` | text null | Keyed hash of the normalized registration number (`hashField`), for exact search. |
| `tax_id` | text null | Tax or VAT id as registered, stored trimmed and uppercased. Encrypted (a sole trader's tax id is personal data). |
| `tax_id_hash` | text null | Keyed hash of the normalized tax id (`hashField`), for exact search. |
| `address_street` | text null | Street and number, may span two lines. Encrypted. |
| `address_city` | varchar(150) null | |
| `address_postal_code` | varchar(20) null | |
| `address_country` | varchar(2) null | ISO 3166-1 alpha-2, validated against `ISO_COUNTRIES` from `@open-mercato/shared/lib/location/countries`. |
| `contact_email` | text null | Encrypted (may name a person). |
| `is_default` | boolean default false | Exactly one per organization while any entity exists (A30). |
| `is_active` | boolean default true | Inactive entities cannot be chosen anew, used to enter `in_signature` or to record a signature (A32). The default is always active. |
| `created_by_user_id` | uuid | |
| `updated_at` | timestamptz | `onCreate` + `onUpdate`, returned as `updatedAt`. |

Indexes: `(organization_id, tenant_id, deleted_at)`; partial unique `clm_legal_entities_default_uq (organization_id, tenant_id) where is_default = true and deleted_at is null`; `(organization_id, tenant_id, tax_id_hash)`; `(organization_id, tenant_id, registration_number_hash)`. Check constraint `clm_legal_entities_default_active_chk`: `not (is_default and not is_active)`.

`legal_name`, `legal_form`, city, postal code and country stay plaintext: they are the public identity of a registered company and are needed to sort and search the settings list. The identifiers and street, which for a sole trader identify a person, are encrypted like the equivalent `customers` company fields.

Entering `in_signature` and recording a signature (spec 2) require `legal_name` and `address_country`; other fields are optional because registration and tax identifiers differ by jurisdiction.

### Money

The series has one monetary value, the contract value (A37). It uses the platform money types from `@open-mercato/shared/lib/money` in every layer:

| Layer | Shape | Where |
|-------|-------|-------|
| Entity | `MoneyColumns` embed `value` on `ContractRecord`: `@Embedded(() => MoneyColumns, { prefix: 'value_', nullable: true })`, generating `value_amount numeric`, `value_currency_code text`, `value_currency_decimal_places int` | `data/entities.ts` |
| Domain code | `Money`, converted at the command boundary with `moneyToColumns` / `moneyFromColumns`; currencies only from `resolveCurrency` / `resolveMoney`, never built by hand | `commands/records.ts`, `commands/amendments.ts` (spec 2) |
| Request and response payloads | `MoneyInput` `{ amount, currencyCode }`: `moneyInputSchema` in `data/validators.ts`, read with `resolveMoney`, written with `serializeMoney` | `POST` / `PUT` / `GET /api/clm/records` |
| Trusted JSON state | `MoneySnapshot` (`snapshotMoney` / `restoreMoney`): the `value` entry of `applied_changes` and the command undo snapshots | `contract_records.applied_changes`, audit log |

Event payloads carry no monetary values. Comparing an amendment's proposed value with the parent's uses `moneyEquals` on two `Money` values, which is `false` for different currencies, so a currency change counts as a change. Stored values keep the precision they were written with; a value read back is never re-resolved from the current currency settings.

### Encryption (`encryption.ts`)

`export const defaultEncryptionMaps: ModuleEncryptionMap[]` (type from `@open-mercato/shared/modules/encryption`): `clm:contract_record` → `title`, `description`, `counterparty_snapshot`, `closure_reason`, `applied_changes`; `clm:contract_document` → `title`; `clm:document_version` → `file_name`, `note`, `signature_snapshot`, `search_text`; `clm:legal_entity` → `contact_email`, `address_street`, `tax_id` (`hashField: 'tax_id_hash'`), `registration_number` (`hashField: 'registration_number_hash'`). `clm:record_type` holds configuration only and is not encrypted. Reads use `findWithDecryption` / `findOneWithDecryption` with tenant and organization in the `where` (see Commands). List routes trim large detail-only columns with the `list.fields` function form: the records grid drops `description`; version lists never select `search_text`. The first migration includes `buildEncryptionMapBackfillSql` for each map with an empty `down()` (`packages/shared/src/lib/encryption/migration-backfill.ts`). Title sorting is not offered because ciphertext order is meaningless when encryption is on; `record_number` sort covers "find by number".

### Room for later slices (not specified here)

| Later need | How it fits without a rebuild |
|------------|------------------------------|
| Per-type configuration | Keyed by `record_type_id`: field sets through custom-field fieldsets (A13, additive `custom_fieldset_code` on types), document templates (`contract_templates.record_type_id`), process flow (per-type transition tables replacing the single table in `lib/process-flow.ts`, same call sites), workflows and tasks, default team, document placeholders and folders, notifications, allowed child record types, amendment field rules. |
| Field editability per state | Per-type configuration consulted by `clm.record.update` in place of the single "every state except closed and cancelled" rule (A9). |
| Hierarchies (framework → child → sub-child) | The existing `parent_record_id` with a new `relation_type = 'child'` (widening the check constraint); tree view on the record; per-type defaults copied from the parent at create. Amendments and children stay separate relation types. |
| Amendment field rules per type | The fixed amendable field list (A36) becomes per-record-type configuration; the apply step reads it instead of the constant. Contract Extension is already a `change` amendment of `expiration_date`. |
| Contract Request | Not in the MVP. An early state of the same record (for example `requested`, added before `draft` with a request form and an owner queue), so a request becomes the record and keeps its data, attachments and history; rejected requests end in `cancelled`. Reports separate requests from records by state. |
| Flags | On Hold, Soon to Expire as additive boolean or derived fields that never override the Contract State, like `in_amendment` (A36). |
| Auto-renewal | Not in the MVP. Additive renewal columns (period, max renewals, opt-out deadline) and a branch in the date job that extends `expiration_date`. |
| Team | `contract_record_members` (`record_id`, `user_id`, role such as backup owner, member with view or edit rights), consulted by a per-record visibility check. |
| Tasks independent of the state machine | `contract_tasks` keyed by `record_id`, carrying `started_at` and `completed_at` from their first release so cycle-time reports work from day one; their audit entries use the A38 stamp; the state machine is untouched; later per-type guards can require tasks to be done before a transition. |
| Approvals | `contract_approvals` keyed by `record_id`, each tied to the `document_version_id` and scope (record, document, clause) it covers, plus a snapshot of the data it relied on (for example value and currency). A new version or a change to that data can start a new round by rule; one approver's denial does not reset the flow or cancel earlier approvals; before signature the guard checks that approvals cover the current version and data. Open: how value thresholds compare contracts in different currencies (A37). |
| Templates and editor | `contract_templates` per record type; generated document versions with `origin = 'generated'` on `contract_document_versions`. |
| E-signature | Provider package per integration rules; `contract_signature_envelopes` keyed by `record_id`, carrying the Signature Package in `package_order`; document `signature_status` gains `sent` and `declined`; the executed file lands through the existing sign command. |
| Negotiation baselines | Nullable pointer on `contract_documents` (`negotiation_baseline_version_id`) to an existing version; comparisons read versions. Approved versions come from the approvals table, not from a pointer. |
| Closure form | Additive closure fields or a checklist consulted by the close action. |
| Purchase contracts | Additive `direction` column (default `sales`) plus filters; record types per direction. |
| Multi-party contracts | `contract_parties` table; current columns remain the primary parties on each side. |
| Organization timezone | A setting consulted by the date job and date validation in place of UTC (A20). |
| Shared legal entities | Promote `contract_legal_entities` to `directory` master data: data move, re-pointed reads, the deprecated `/api/clm/legal-entities` route bridged for one minor version (A29). |
| Per-record visibility | Search `filterResults` hook, list filter and a resolver check based on the team table. |

## API Contracts

Every route exports `openApi` (module `api/openapi.ts` via `createCrudOpenApiFactory`) and declares per-method `metadata` with `requireAuth` and `requireFeatures`. Inputs are validated with zod schemas in `data/validators.ts`; types derive with `z.infer`. Custom write routes call `runRouteMutationGuards` (`@open-mercato/shared/lib/crud/route-mutation-guard`) before the mutation, return `result.response` when it is not ok, merge `result.modifiedPayload`, and call `await result.runAfterSuccess(id)` after commit. Writes that change an existing record, type or entity require the optimistic-lock header with that row's `updatedAt` (`buildOptimisticLockHeader`) and answer `409 optimistic_lock_conflict` when stale. Errors use translated keys under `clm.errors.*`.

### `GET /api/clm/records` (`clm.view`)

`makeCrudRoute` with `list.entityId: 'clm:contract_record'` and `indexer: { entityType: 'clm:contract_record' }`.

Query: `page`, `pageSize` (≤ 100), `ids`, `id`, `recordNumber` (exact), `state` (comma list), `recordTypeId` (comma list), `ownerUserId`, `companyId`, `personId`, `dealId`, `ourLegalEntityId` (comma list), `source`, `currency` (filters on `value_currency_code`), `valueMin`, `valueMax` (decimal strings compared with `value_amount`; require `currency`, otherwise `400`, because amounts in different currencies are not comparable), `effectiveFrom`, `effectiveTo`, `expirationFrom`, `expirationTo`, `needsReview`, `relationType` (`main` default: main records only; `amendment`; `all`), `parentRecordId` (implies `relationType=amendment` unless given), `inAmendment`, `sortField` (`updatedAt` default, `createdAt`, `recordNumber` (sorts by `record_sequence`), `effectiveDate`, `expirationDate`, `valueAmount` (sorts by amount; meaningful together with the `currency` filter), `state`, `stateChangedAt`), `sortDir`. Spec 3 adds `search`.

Item: `id`, `recordNumber`, `title`, `description`, `recordTypeId`, `recordType` (`{ code, name, isActive }`), `state`, `stateChangedAt`, `companyId`, `personId`, `dealId`, `counterparty` (`{ companyName, personName, dealTitle }`), `ourLegalEntityId`, `ourLegalEntity` (`{ legalName, legalForm, isActive }` from the live row, `null` when unset), `ownerUserId`, `ownerName`, `value` (`MoneyInput` `{ amount, currencyCode }` from `serializeMoney`, or `null`), `effectiveDate`, `expirationDate`, `noticePeriodValue`, `noticePeriodUnit`, `terminationDate`, `closureReason`, `cancelReason`, `source`, `needsReview`, `relationType`, `parentRecordId`, `parentRecordNumber` (amendments), `amendmentKind`, `inAmendment`, `appliedAt`, `appliedChanges` (detail only), `createdAt`, `updatedAt`. `ownerName`, record types and legal entities are resolved once per page in `hooks.afterList` (one query-engine lookup of `auth:user`, one scoped query each on `contract_record_types` and `contract_legal_entities`). Spec 2 adds `stateSyncPending`, `signedOn`, `pendingTermination` and `applyFailed`. Detail reads reuse the route with `?id=`; the `list.fields` function form returns the full projection for `?id=` and drops `description` and `applied_changes` from grid pages.

### `POST /api/clm/records` (`clm.manage`)

Body: `title` (1–500), `recordTypeId` (uuid, required), `description?` (≤ 10,000), `companyId?`, `personId?`, `dealId?`, `ourLegalEntityId?` (uuid or `null`), `ownerUserId?`, `value?` (`moneyInputSchema`: `{ amount, currencyCode }` with the amount as a decimal string, or `null`), `effectiveDate?`, `expirationDate?`, `noticePeriodValue?`, `noticePeriodUnit?`. Response `201 { id, recordNumber, ourLegalEntityId, updatedAt }`.

- `recordTypeId` must be a non-deleted, active type of the caller's organization, otherwise `422` with field error `clm.errors.recordTypeInvalid` or `clm.errors.recordTypeInactive`.
- `ourLegalEntityId` omitted → the organization's default (or `null` when none exists). When supplied, it must be a non-deleted, active entity of the caller's organization, otherwise `422 clm.errors.legalEntityInvalid`.
- CRM link validation: each supplied id must resolve in the caller's tenant and organization through `queryEngine.query` on `customers:customer_entity` (with the expected `kind`) or `customers:customer_deal`, and the caller must hold `customers.companies.view`, `customers.people.view` or `customers.deals.view` respectively (wildcard-aware). Otherwise `422` with a field error that does not reveal whether the record exists. When the customers module is not registered, any link id yields `422 clm.errors.crmUnavailable`; records without links still save.
- `ownerUserId` per the owner validation rule (`422 clm.errors.ownerInvalid`).
- `value` is read with `await resolveMoney(container, { tenantId, organizationId }, input)`: an unknown, inactive or deleted currency, or a disabled `currencies` module, → `422 clm.errors.currencyInvalid`; an amount that does not fit the currency's minor units (`fitsCurrencyPrecision`) → `422 clm.errors.amountPrecision`; a negative amount → `422` (A37).
- This route creates main records only; amendments are created through `POST /api/clm/records/:id/amendments` (spec 2).

### `PUT /api/clm/records` (`clm.manage`)

Body: `id` + the create fields except `ownerUserId` (strict schema: `ownerUserId`, `state`, `terminationDate`, `closureReason`, `recordNumber`, `relationType`, `parentRecordId`, `amendmentKind` or `inAmendment` → 400). `409 clm.errors.recordReadOnly` in `closed`, `cancelled` and `applied`; `409 clm.errors.amendmentRequired` for a changed amendable field on a signed main record that is not `needs_review` (A9); `409 clm.errors.amendmentFieldLocked` for a changed counterparty, deal, legal entity or record type on an amendment; a changed `value` follows the create rule (`resolveMoney`), while an unchanged `value` whose currency has since been deactivated is kept as stored, not re-resolved (A37); a changed `recordTypeId` after signature on a reviewed record → `409 clm.errors.recordTypeLocked` (A10); a new type must be active; `422 clm.errors.dateRangeInvalid` when the Expiration Date is before the Effective Date on a main record, or, on an amendment, before the parent's Effective Date (the same rule applies on create). `ourLegalEntityId` may keep an entity that has since become inactive (A32); switching requires an active one. `CrudForm` sends `updatedAt`. Response `{ id, state, updatedAt }` (`state` may change through re-evaluation from spec 2).

### `DELETE /api/clm/records` (`clm.delete`)

Body: `id`. Any state (A15). Lock header required. Soft delete, undoable. Response `200 { ok: true }`.

### `POST /api/clm/records/:id/reassign-owner` (`clm.manage`)

Body: `ownerUserId` (uuid), `note?` (≤ 2,000). Lock header. `409 clm.errors.recordReadOnly` when `cancelled`; `422 clm.errors.ownerInvalid` or `clm.errors.ownerUnchanged`; `404` when the record is not in scope. Response `{ ownerUserId, ownerName, updatedAt }`.

### `POST /api/clm/records/:id/copy` (`clm.manage`)

Body: `recordTypeId?` (override; required when the source's type is inactive or deleted, else `422 clm.errors.recordTypeInactive`). No lock header: the source is not written. `404` when the source is not in scope. Response `201 { id, recordNumber, ourLegalEntityId, legalEntityReplaced, updatedAt }`; `legalEntityReplaced` is true when the source's entity was inactive or deleted and A35 substituted the default or none.

### `GET /api/clm/record-types` (`clm.view`)

`makeCrudRoute` with `list.entityId: 'clm:record_type'`, `indexer: { entityType: 'clm:record_type' }`. Readable with `clm.view` because the record form, list filter and import page need it.

Query: `page`, `pageSize` (≤ 100), `ids`, `id`, `search` (`ilike` on `code`, `name`), `isActive`, `sortField` (`sortOrder` default, `name`, `createdAt`, `updatedAt`), `sortDir`. Item: `id`, `code`, `name`, `description`, `isActive`, `sortOrder`, `createdAt`, `updatedAt`. Detail (`?id=`) adds `recordCount` (non-deleted records of the type).

### `POST /api/clm/record-types` (`clm.settings.manage`)

Body: `code` (`^[a-z0-9_]+$`, 1–50), `name` (1–200), `description?` (≤ 2,000), `isActive?` (default true), `sortOrder?`. Duplicate code → `409 clm.errors.recordTypeCodeTaken`. Response `201 { id, updatedAt }`.

### `PUT /api/clm/record-types` (`clm.settings.manage`)

Body: `id`, `name`, `description?`, `isActive?`, `sortOrder?`; `code` accepted only when unchanged (`422 clm.errors.recordTypeCodeImmutable`). Lock header. Deactivating a type in use is allowed; records keep it.

### `DELETE /api/clm/record-types` (`clm.settings.manage`)

Body: `id`. Lock header. `409 clm.errors.recordTypeInUse` (body includes `recordCount`). Soft delete, undoable.

### `GET /api/clm/legal-entities` (`clm.view`)

`makeCrudRoute` with `list.entityId: 'clm:legal_entity'`, `indexer: { entityType: 'clm:legal_entity' }`. Readable with `clm.view` because the record form, list filter and detail page need it.

Query: `page`, `pageSize` (≤ 100), `ids`, `id`, `search` (`ilike` on the plaintext `legal_name`, plus an exact match on the keyed hash of the normalized term against `tax_id_hash` and `registration_number_hash`), `isActive`, `isDefault`, `sortField` (`legalName` default, `createdAt`, `updatedAt`), `sortDir`.

Item: `id`, `legalName`, `legalForm`, `registrationNumber`, `taxId`, `address` (`{ street, city, postalCode, country }`), `contactEmail`, `isDefault`, `isActive`, `createdAt`, `updatedAt`. Detail (`?id=`) adds `recordCount` (non-deleted records referencing it).

### `POST /api/clm/legal-entities` (`clm.settings.manage`)

Body: `legalName` (1–300), `legalForm?` (≤ 100), `registrationNumber?` (≤ 100), `taxId?` (≤ 50), `address?` (`street?` ≤ 500, `city?` ≤ 150, `postalCode?` ≤ 20, `country?` ISO alpha-2), `contactEmail?` (email), `isActive?` (default true), `isDefault?`. `isDefault: true` with `isActive: false` → `422`. Response `201 { id, isDefault, updatedAt }`.

### `PUT /api/clm/legal-entities` (`clm.settings.manage`)

Body: `id` + the create fields. Lock header. `isDefault: true` promotes and demotes the previous default; `isDefault: false` on the default → `422 clm.errors.legalEntityDefaultUnset`; `isActive: false` on the default → `422 clm.errors.legalEntityDefaultInactive`. Concurrent default change → `409 clm.errors.legalEntityDefaultConflict`. Edits never change signed copies (A33).

### `DELETE /api/clm/legal-entities` (`clm.settings.manage`)

Body: `id`. Lock header. `409 clm.errors.legalEntityInUse` (body includes `recordCount`) or `409 clm.errors.legalEntityDefaultDelete` per A30/A32. Soft delete, undoable.

Record types and legal entities sit beside records at `/api/clm/record-types` and `/api/clm/legal-entities`. The static `import` segment (spec 3) under `/api/clm/records` takes precedence over the `[id]` segment; record ids are uuids, so no id can collide with it.

## Internationalization (i18n)

Keys under `clm.*` in `i18n/en.json` and every locale the app ships (currently `de`, `es`, `ko`, `pl`), checked with `yarn i18n:check-values`: page titles and navigation (`clm.nav.title` = "Contracts", `clm.config.nav.recordTypes`, `clm.config.nav.legalEntities`), record field labels and help (record number, record type, Effective Date, Expiration Date, owner), Contract State labels (`clm.state.draft|in_review|in_signature|awaiting_effective_date|active|expired|terminated|closed|cancelled`), source labels (`clm.source.manual|import|copy|amendment`), cancel reason labels (`clm.cancelReason.parent_not_accepting`), notice units, record type and legal entity field labels, default and inactive chips, handover dialog texts, copy dialog texts, confirmation texts, empty states (including "No legal entity configured" and "No active record type" with settings links), `clm.errors.*` (`recordReadOnly`, `recordTypeLocked`, `recordTypeInvalid`, `recordTypeInactive`, `recordTypeInUse`, `recordTypeCodeTaken`, `recordTypeCodeImmutable`, `ownerInvalid`, `ownerUnchanged`, `crmUnavailable`, `legalEntityInvalid`, `legalEntityInUse`, `legalEntityDefaultUnset`, `legalEntityDefaultInactive`, `legalEntityDefaultDelete`, `legalEntityDefaultConflict`, `currencyInvalid`, `amountPrecision`, `dateRangeInvalid`, `amendmentRequired`, `amendmentFieldLocked`, `amendmentNotCopyable`, `amendmentInProgress`), the `applied` state label and the "In amendment" chip. Seeded record type names are stored as tenant data in English and renamed by admins. Country names come from `resolveCountryName`. Specs 2 to 4 add their keys under the same namespace. Server messages use `resolveTranslations()`, client code `useT()`. Internal-only errors are prefixed `[internal]`.

## UI/UX

All pages use `Page`, `DataTable`, `CrudForm`, `apiCall`/`apiCallOrThrow`, and shared primitives. Contract State uses `StatusBadge` with semantic status tokens: `draft`, `closed`, `cancelled` and `expired` neutral; `in_review` and `awaiting_effective_date` info; `in_signature` warning; `active` success; `terminated` error. Record type and legal entity `active` success, `inactive` neutral. No hard-coded colors, no arbitrary sizes, lucide icons in page bodies, `aria-label` on icon-only buttons, every dialog submits on `Cmd/Ctrl+Enter` and cancels on `Escape`.

### Records list (`/backend/clm/records`)

`DataTable` with `entityId="clm:contract_record"` and table id `clm.records.list` (so other modules can inject columns, filters and row actions). Main records only (amendments appear inside their parent, spec 2). Columns: record number, title, record type, state (with an "In amendment" chip when `inAmendment`), counterparty, our legal entity (with an "inactive" chip when applicable), value with currency, effective date, expiration date, owner, updated. Filters: state, record type, owner, company, deal, our legal entity, currency with value range, effective and expiration date ranges, needs review. Toolbar: "New contract". Row actions: open; delete (`clm.delete`, `useConfirmDialog` naming the state). Empty state with a New contract action. Writes outside `CrudForm` go through `useGuardedMutation(...).runMutation(...)` with the row's `updatedAt` lock header and `surfaceRecordConflict`.

### Create (`/backend/clm/records/create`)

`CrudForm` with groups "Record" (record type select listing active types in `sort_order`, title, description), "Parties" (our legal entity select listing active entities with the default preselected; company, person and deal pickers fed by the customers list APIs; choosing a deal prefills company and person), "Commercial terms" (value as one money field: amount input plus a currency picker fed by the currencies API, sent as `MoneyInput`; Effective Date, Expiration Date, notice period; the money field is hidden with a note when the `currencies` module is disabled), "Ownership" (owner picker, default current user). When no legal entity exists, the select is replaced by an `Alert` linking to the settings page for users with `clm.settings.manage`, and a plain explanation for others; the record still saves. When no active record type exists, the form shows an `Alert` with the same split and cannot be submitted. Query parameters `companyId`, `personId`, `dealId` prefill links (used by spec 4).

### Detail (`/backend/clm/records/[id]`): the record workspace

Header: record number and title, record type, `StatusBadge` for the Contract State, owner, and actions: History (`VersionHistoryAction` opening `VersionHistoryPanel`, `resourceKind: 'clm.contract_record'`, `includeRelated: true`) and delete. The body is a tabbed workspace; this spec ships two tabs and spec 2 adds Contract Package and Documents, the header state actions, "Hand over" and "Copy":

- **Details**: `CrudForm` in edit mode (`initialValues.updatedAt`) in every state except `closed`, `cancelled` and `applied`, where the same fields render read-only in `DetailFieldsSection`. Owner is shown read-only (changed through "Hand over"). The record type select is read-only after signature unless the record still needs review (A10). A record whose legal entity or record type is inactive shows a warning under the field. Linked CRM records render as links, using the snapshot when the record is not visible.
- **History**: the `VersionHistoryPanel` timeline embedded, showing user and "System" entries.

### Record types settings (`/backend/config/clm/record-types`)

`page.meta.ts` with `requireAuth`, `requireFeatures: ['clm.settings.manage']`, `pageContext: 'settings'`, `pageGroup: 'Module Configs'`, `pageGroupKey: 'settings.sections.moduleConfigs'`, `pageTitleKey: 'clm.config.nav.recordTypes'`, a tag icon, and a breadcrumb.

- List: `DataTable` (table id `clm.record_types.list`) with name, code, active status, sort order, updated. Toolbar "Add record type". Row actions: edit; delete (`useConfirmDialog`; a `recordTypeInUse` answer is shown as a translated message suggesting deactivation).
- Create (`/backend/config/clm/record-types/create`) and edit (`/backend/config/clm/record-types/[id]`): `CrudForm` with code (read-only in edit mode, help "The code cannot change after creation"), name, description, active, sort order. Edit mode sets `initialValues.updatedAt`. A short help text explains that per-type fields, templates and process flows will attach to the type in later releases.

### Legal entities settings (`/backend/config/clm/legal-entities`)

Same `page.meta.ts` pattern (`pageTitleKey: 'clm.config.nav.legalEntities'`, a building icon, `requireFeatures: ['clm.settings.manage']`), placed like `packages/core/src/modules/customers/backend/config/customers/pipeline-stages/page.meta.ts`.

- List: `DataTable` (table id `clm.legal_entities.list`) with legal name and form, registration number, tax id, country, a "Default" chip, active status, updated. Toolbar "Add legal entity". Row actions: edit; "Set as default" (active, non-default rows; `PUT` with `isDefault: true` through `useGuardedMutation` and the row's lock header); delete (`useConfirmDialog`; a `legalEntityInUse` answer suggests deactivation). Empty state explains that records need an active legal entity to be sent for signature.
- Create (`/backend/config/clm/legal-entities/create`) and edit (`/backend/config/clm/legal-entities/[id]`): `CrudForm` groups "Identity" (legal name, legal form, registration number, tax id), "Registered address" (street, city, postal code, country select from `buildCountryOptions`), "Contact" (email), "Status" (active, default). Edit mode sets `initialValues.updatedAt`; the default switch is read-only when the entity is already default, with help text "Make another entity the default to change this". Server field errors map to fields.

### Navigation

`page.meta.ts` for `/backend/clm/records` with `requireAuth`, `requireFeatures: ['clm.view']` and a sidebar entry in the CRM group, label `clm.nav.title` ("Contracts"). Both settings pages appear under Settings → Module Configs.

### Frontend Architecture Contract

| Route / surface | Server root | Client islands | Data owner |
|-----------------|-------------|----------------|------------|
| `/backend/clm/records` | `page.tsx` | `RecordsListClient` | `GET /api/clm/records` |
| `/backend/clm/records/create` | `page.tsx` | `RecordFormClient` | `POST /api/clm/records` |
| `/backend/clm/records/[id]` | `page.tsx` | `RecordWorkspaceClient`, `RecordDetailsTab` | `GET/PUT/DELETE /api/clm/records` |
| `/backend/config/clm/record-types` | `page.tsx` | `RecordTypesListClient` | `GET/DELETE /api/clm/record-types` |
| `/backend/config/clm/record-types/create`, `/[id]` | `page.tsx` | `RecordTypeFormClient` | `POST/PUT /api/clm/record-types` |
| `/backend/config/clm/legal-entities` | `page.tsx` | `LegalEntitiesListClient` | `GET/PUT/DELETE /api/clm/legal-entities` |
| `/backend/config/clm/legal-entities/create`, `/[id]` | `page.tsx` | `LegalEntityFormClient` | `POST/PUT /api/clm/legal-entities` |

`"use client"` ledger: the eight islands above (DataTable state, stateful forms, tab state, row actions). None imports an editor, chart or browser SDK; each stays under 300 lines. Budgets: 0 page-root `"use client"`, 0 heavy browser libraries at page or provider root, a hydration smoke test per route (the integration tests below load each route), `yarn check:client-boundaries` clean. No provider or bootstrap registry is touched.

## Configuration

No new environment variables.

## Migration & Compatibility

- New package and module; additive registration in `apps/mercato/src/modules.ts`, `apps/mercato/package.json`, and the create-app template (`yarn template:sync:fix`, per the `create-app` Template Sync Checklist).
- One module migration creating `contract_records`, `contract_record_sequences`, `contract_record_types`, `contract_documents`, `contract_document_versions` and `contract_legal_entities` with `.snapshot-open-mercato.json` and the encryption backfill. Specs 2 to 4 add no migration. No change to any existing table, route, event, DI name, ACL feature, widget spot or generated contract.
- New contract surfaces that become FROZEN/STABLE on release: module id, entity ids, event ids, ACL features, API routes, table ids (and, from specs 2 to 4, queue names, scheduler registration ids and widget id).
- ACL: `setup.ts` grants `admin: ['clm.*']`, `employee: ['clm.view', 'clm.manage', 'clm.sign']`. Deleting (any state) and managing settings stay admin-only by default. Existing tenants get the grants through `yarn mercato auth sync-role-acls`.
- `seedDefaults` and `onOrganizationCreated` seed the default record types (`nda` NDA, `msa` Master Service Agreement, `sales_contract` Sales Contract, `other` Other) so every organization can create records. A code is seeded only when the organization has no row with that code at all, deleted ones included, so a type an admin deleted is never brought back by a re-run; the insert uses `on conflict do nothing` against the partial unique index only to survive concurrent seeding. No legal entities are seeded: they are real company data that only the organization can enter. No `seedExamples`.

## Implementation Plan

Each step ends with the app building and the listed tests passing.

1. Scaffold `packages/clm` (package.json, build, jest, tsconfig) after `packages/documents`; module `index.ts`, `acl.ts` (five features), `setup.ts` (grants, record type seed), `events.ts` (all events of the series); register in `apps/mercato` and the create-app template. The package build compiles both `.ts` and `.tsx` into `dist/`, and the `package.json` export map covers the deepest generated page and widget import paths (lesson `workspace-packages-with-backend-pages-must-build-and`). Test: `yarn generate`, `yarn build:app`, module loads, seed is idempotent and does not recreate a deleted type.
2. Entities for all six tables with `@Check` / `@Index` decorators and named constraints, validators, `encryption.ts`, migration with snapshot and encryption backfill. Add a clm-local guard test `packages/clm/src/modules/clm/__tests__/optimistic-lock-editable-entities.test.ts` asserting `updated_at` on the classes `ContractRecord`, `ContractRecordType` and `LegalEntity` (the core guard only reads `packages/core/src/modules/*`). Test: validator unit tests; `yarn db:generate` reports no changes.
3. `lib/record-number.ts` with the counter claim outside the create transaction. Test: unit tests for format and padding; a concurrency test creating records in parallel yields unique, increasing numbers per organization and independent series per organization; a create that fails after claiming leaves a gap and no duplicate.
4. Record type commands and `GET/POST/PUT/DELETE /api/clm/record-types`. Test: command unit tests (code immutable, duplicate code, delete in use, undo with a taken code); TC-CLM-007.
5. Legal entity commands with the default invariant, scope lock and undo; `GET/POST/PUT/DELETE /api/clm/legal-entities`. Test: command unit tests (first-is-default, promote/demote, unset, deactivate default, delete in use, delete default, concurrent promotion, undo restores the demoted default); TC-CLM-004.
6. Record commands `create`, `update`, `reassign_owner`, `copy`, `delete` with undo; default legal entity; owner validation; CRM link validation and snapshot refresh via `queryEngine`; soft-optional customers. Test: command unit tests incl. undo, the read-only states (seeded rows in `closed` and `cancelled`), and the customers-absent path in `module-decoupling.test.ts`; TC-CLM-005, TC-CLM-009, TC-CLM-010.
7. `GET/POST/PUT/DELETE /api/clm/records`, reassign-owner and copy routes with filters and sorting, `openApi`, owner, type and legal entity lookups. Test: TC-CLM-001, TC-CLM-002.
8. Records list, create and workspace detail (Details, History); record types and legal entities settings pages; navigation; i18n in all locales. Test: TC-CLM-003, TC-CLM-006, TC-CLM-008.

### File manifest (main files)

| File | Action |
|------|--------|
| `packages/clm/**` | Create (package and module) |
| `apps/mercato/src/modules.ts`, `apps/mercato/package.json` | Modify (one entry each) |
| `packages/create-app/template/src/modules.ts` and template package manifest | Modify (template sync) |
| `packages/core/src/__tests__/module-decoupling.test.ts` | Modify (`clm` without customers) |
| `packages/clm/src/modules/clm/__tests__/optimistic-lock-editable-entities.test.ts` | Create (`ContractRecord`, `ContractRecordType`, `LegalEntity`) |

### Integration test coverage (Playwright, `packages/clm/src/modules/clm/__integration__/`)

Self-contained: each test creates its own record types, legal entities, company, person, deal, users and records through the API and removes them in `finally`; no reliance on seeded data (tests that need a closed or cancelled record get there through the spec 2 API once it exists, or are command unit tests in this spec). The series uses ids TC-CLM-001 to TC-CLM-024; this spec owns 001 to 010.

| Id | Covers |
|----|--------|
| TC-CLM-001 | `POST/GET/PUT/DELETE /api/clm/records`: create with record type and CRM links returns a `CR-` record number unique in the organization; read detail via `?id=`; update a draft; `recordNumber` cannot be changed; `value` is sent and returned as `{ amount, currencyCode }` with the amount as a string and stored exactly (for example `"1234567.89"`); a currency that is not an active currency of the organization → 422 `currencyInvalid`; more decimals than the currency allows → 422 `amountPrecision`; a numeric (non-string) amount → 400; the audit entry of each write carries `clmConfig` with the process-flow version and the record type's `config_version` (A38), and a record type update raises that version; soft delete and undo; `updatedAt` returned; stale lock → 409; missing or inactive record type → 422; tenant/organization isolation (a second organization cannot read, update or delete, and has its own number series). |
| TC-CLM-002 | `GET /api/clm/records` filters (state, record type, owner, company, person, deal, our legal entity, source, currency + value range (`valueMin`/`valueMax` without `currency` → 400), effective and expiration ranges, needs review, record number, `relationType` defaulting to main records, `parentRecordId`, `inAmendment`) and sorts (including record number and expiration date); `pageSize > 100` rejected; link to a CRM record of another organization → 422; link without the CRM view feature → 422. |
| TC-CLM-003 | UI: list renders and filters (state, record type, our legal entity); create via `CrudForm` with a record type and see the record number; edit on the Details tab; conflict dialog on concurrent edit; History tab shows the update; delete with confirmation. |
| TC-CLM-004 | `GET/POST/PUT/DELETE /api/clm/legal-entities`: first entity becomes default; promoting a second demotes the first; clearing the default → 422; deactivating the default → 422; deleting the default while others exist → 409; deleting an entity used by a record → 409 with `recordCount`; deactivating it succeeds; stale lock → 409; invalid country → 422; `search` by the full tax id or registration number finds the entity, a partial identifier does not, and a partial legal name does; `clm.view` can list but not write; a user without `clm.settings.manage` gets 403; another organization cannot see or change the entities; undo of a promotion restores the previous default. |
| TC-CLM-005 | `POST/PUT /api/clm/records` with legal entities: omitted `ourLegalEntityId` assigns the default; explicit `null` keeps none; an inactive or other-organization entity → 422; a record keeps a later-deactivated entity on update; list and detail return `ourLegalEntity` from the live row. |
| TC-CLM-006 | UI: legal entities settings page under Settings → Module Configs is hidden without `clm.settings.manage`; add two entities, set the second as default, deactivate the first, delete blocked for an entity in use with the explanatory message; the create form preselects the new default and does not offer the inactive entity; with no entity the form shows the settings link. |
| TC-CLM-007 | `GET/POST/PUT/DELETE /api/clm/record-types`: create, duplicate code → 409, changed code → 422, rename and reorder, deactivate a type in use (records keep it, new records with it → 422), delete in use → 409 with `recordCount`, delete unused and undo; stale lock → 409; `clm.view` can list but not write; another organization cannot see the types; a new organization gets the four seeded types. |
| TC-CLM-008 | UI: record types settings page hidden without `clm.settings.manage`; add a type, code read-only in edit mode, deactivate it; the create form lists only active types in sort order; with no active type the form shows the settings alert. |
| TC-CLM-009 | `POST /api/clm/records/:id/reassign-owner`: hand over with a note; the audit entry holds the note and both owners; `clm.record.owner_changed` is emitted; target without `clm.view`, inactive or from another organization → 422; same owner → 422; stale lock → 409; `PUT` with `ownerUserId` → 400 (not in the strict update schema); undo restores the previous owner. |
| TC-CLM-010 | `POST /api/clm/records/:id/copy`: the copy is a new `draft` with a new record number, `source = 'copy'`, `needsReview = true`, the caller as owner, the source's metadata, links, type and dates, no termination date, closure reason or cancel reason; copying a main record with an open amendment gives a copy with `inAmendment = false`, no `parentRecordId` and no amendment columns; the source is unchanged (`updatedAt`); a deactivated source entity is replaced by the default and `legalEntityReplaced` is true; an inactive source type without override → 422, with an active override → 201; undo removes the copy. |

## Edge Cases & Failure Scenarios

| Scenario | What the user sees |
|----------|-------------------|
| No legal entity configured | Records save without one; the form shows an alert linking to settings; sending for signature is blocked in spec 2 with a field error. |
| No active record type | The create form cannot be submitted and shows an alert linking to settings; the API answers 422. |
| Record type deactivated while records use it | Records keep it with a warning; new records and copies cannot pick it. |
| Record type deleted while in use | 409 with the number of records; the settings page suggests deactivating instead. |
| Undo of a record delete after its record type was deleted | The record is restored with its type; the Details tab shows the type as deleted and asks for an active type before signature-related actions; type changes after signature stay blocked, so an admin restores the type (undo) if needed. |
| Default entity is deactivated or cleared | Rejected with "Make another entity the default first". |
| Only entity deleted while unused | Allowed; the organization has no default until a new entity is created, which becomes default. |
| Entity in use deleted | 409 with the number of records; the settings page suggests deactivating instead. |
| Entity edited after a record was signed | The signed copy keeps its snapshot (spec 2); the record shows the live entity. |
| Two admins promote different defaults at once | One wins; the other gets `legalEntityDefaultConflict` or a stale-lock 409 and reloads. |
| Two users create records at the same moment | Both get different, increasing numbers; the counter upsert serializes only the claims, not the creates. |
| A create fails after claiming a number | The number is skipped (a gap in the series); it is never handed out again (A14). |
| Linked company deleted or no longer visible | Snapshot name shown without a link; the record keeps the id. |
| Customers module disabled | Link fields hidden; existing ids kept; list and records work. |
| Two users edit the same record | Second save gets the standard conflict dialog (`surfaceRecordConflict`). |
| Owner handed to a user who later loses `clm.view` | The record keeps the owner; the owner filter finds it; a new handover is possible. |
| Edit attempted on a closed or cancelled record | 409 `recordReadOnly`; the Details tab is read-only there. |
| Value, currency, Expiration Date or notice period changed on a signed record | 409 `amendmentRequired`; the Details tab shows those fields read-only with a "Start amendment" link (spec 2). |
| Currency deactivated in `currencies` while records use it | Records keep their stored value unchanged; new records and value changes cannot pick it (422 `currencyInvalid`). |
| Currency's decimal places changed after records were saved | Stored values keep the precision they were written with; a new value is resolved with the current precision. |
| `currencies` module disabled | Records save without a value; the money field is hidden; stored values still display from their own columns. |
| Undo of delete after the record was restored and changed | 409 with an explanation. |

## Risks & Impact Review

### Data integrity failures

Commands use one transaction per write (`withAtomicFlush` / `runCrudCommandWrite`). The record number is claimed by one atomic upsert before the create transaction, so numbers are never duplicated; a failed create leaves a gap, which A14 accepts. The unique index is the backstop. Undo of a delete restores exactly the rows that delete removed. The default-entity invariant is protected three times: command checks, a per-scope advisory lock taken before reading the current default, and a partial unique index.

### Cascading failures and side effects

Nothing depends on contracts. Events have no subscribers. Query-index writes are retried by the indexing machinery and never fail a command.

### Tenant and data isolation

Every table filters by `tenant_id` and `organization_id`; CRM links, record types, legal entities and owners are validated in the caller's scope; an id of another organization is indistinguishable from a missing one (same 422). Number series are per organization.

### Migration and deployment

Additive only. The migration is re-runnable and the encryption backfill idempotent. Rolling back means disabling the module; tables remain.

### Operational

Small configuration tables; legal entities and record types number in single or low double digits per organization. The counter row serializes record creation per organization, which is negligible at contract volumes. No background work in this spec.

### Risk register

#### Wrong signed terms that need correcting
- **Scenario:** A signed record was reviewed with a typo in its value or Expiration Date; the amendable fields are now locked (A9).
- **Severity:** Low
- **Affected area:** Accuracy of metadata until corrected.
- **Mitigation:** The correction goes through a `change` amendment (spec 2), which can be signed straight from `draft` on paper and applied the same day; History shows the source. Imports and copies stay freely correctable while `needs_review`.
- **Residual risk:** A correction looks like an amendment in History; a dedicated "correction" path is a later per-type rule if users ask for it.

#### Wrong signing entity on a signed record
- **Scenario:** A user leaves the default entity on a record that another of our companies signs.
- **Severity:** Medium
- **Affected area:** Contract accuracy, invoicing and legal records downstream.
- **Mitigation:** The entity is shown in the Parties group, in the list column and on the signature confirmation (spec 2); it is not an amendable field, so it can be corrected after signature and the change is audited.
- **Residual risk:** The signed copy's snapshot records the entity chosen at signature; a correction shows in History, not on the snapshot.

#### Legal entity changes rewriting history
- **Scenario:** An admin edits an entity's address; old contracts would show the new address.
- **Severity:** Medium
- **Affected area:** Signed contracts.
- **Mitigation:** Snapshot on the signed copy (A33).
- **Residual risk:** Record metadata follows the live row, by design.

#### Owner handed to the wrong person
- **Scenario:** A manager picks the wrong user in the handover dialog.
- **Severity:** Low
- **Affected area:** Ownership filters and follow-up.
- **Mitigation:** Undo token right after the handover; a new handover at any time; every handover is in History with the note.
- **Residual risk:** Low.

#### Record type misuse
- **Scenario:** Admins delete or repurpose types that later configuration will depend on.
- **Severity:** Low
- **Affected area:** Later per-type configuration.
- **Mitigation:** Immutable codes, delete blocked while in use, deactivation instead.
- **Residual risk:** Renaming a type changes its label everywhere, by design.

#### Personal data remains after delete
- **Scenario:** A data subject asks for erasure; soft-deleted records and stored files remain in the database.
- **Severity:** Medium
- **Affected area:** Compliance processes.
- **Mitigation:** Deletion in any state is possible in-product (A15) and removes the record from every list, search and tab; database-level removal remains possible for administrators. Handover notes live in the audit log.
- **Residual risk:** No in-product hard erasure until a retention slice.

## Final Compliance Report — 2026-12-09

### AGENTS.md files reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/core/src/modules/customers/AGENTS.md`
- `packages/core/src/modules/currencies/AGENTS.md` (base-currency invariant used as precedent)
- `packages/core/src/modules/warranty_claims` (claim number counter and scheduler registration used as precedent)
- `packages/ui/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `packages/documents` (package precedent)

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | Cross-module ids are plain uuid columns; types, entities, documents and versions are same-module. |
| root AGENTS.md | Filter by `organization_id` | Compliant | All tables and queries. |
| root AGENTS.md | Optimistic locking on new user-editable entities | Compliant | `contract_records`, `contract_record_types`, `contract_legal_entities` carry `updated_at`; lock header on every write; documents are parent-guarded; versions are immutable; clm-local guard test. |
| root AGENTS.md | Modules plural snake_case; event ids `module.entity.action` | Compliant (documented exception) | `clm` is an acronym and, like `auth`, a deliberate exception (A3); events `clm.record.state_changed` etc. |
| root AGENTS.md | Tables plural snake_case; common columns | Compliant | Counter table documented without `deleted_at`. |
| root AGENTS.md | Where to put code | Compliant | New workspace package (A2). |
| root AGENTS.md, `.ai/specs/AGENTS.md`, packages/shared AGENTS.md | New monetary values use `Money` / `MoneyInput` / `MoneySnapshot` / `MoneyColumns`; spec states the shape per layer and the embeds | Compliant | One embed, `value` (prefix `value_`: `value_amount`, `value_currency_code`, `value_currency_decimal_places`); per-layer table under Data Models → Money; no `number` or bare decimal-string money field. |
| root AGENTS.md | zod validators in `data/validators.ts` | Compliant | |
| root AGENTS.md | No hard-coded strings; i18n in all locales | Compliant | Seeded type names are tenant data. |
| root AGENTS.md / DS rules | Semantic tokens, shared primitives, dialog keys, aria-labels | Compliant | |
| root AGENTS.md | Integration tests ship with the feature | Compliant | TC-CLM-001..010. |
| packages/core AGENTS.md | `makeCrudRoute` with `indexer`; `openApi` on every route | Compliant | Three list routes. |
| packages/core AGENTS.md | Writes through commands; side effects after commit | Compliant | |
| packages/core AGENTS.md | Encryption maps + backfill migration | Compliant | |
| packages/core AGENTS.md | ACL grant sync | Compliant | `setup.ts` + sync command. |
| packages/core AGENTS.md | Cross-module coupling via FK ids, soft-optional peers | Compliant | customers and currencies degrade gracefully. |
| Codebase convention (no written rule) | Module settings pages under `backend/config/<module>/…` with `pageContext: 'settings'` | Compliant | Same metadata as `customers/backend/config/customers/pipeline-stages`. |
| create-app AGENTS.md | Mirror app registration into the template | Compliant | Step 1. |

### Internal consistency check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Including columns whose behaviour arrives in specs 2 and 3. |
| API contracts match UI/UX | Pass | |
| Risks cover all write operations | Pass | |
| Commands defined for all mutations | Pass | |
| Cache strategy covers read APIs | Pass | CRUD list caches invalidated by command side effects; no module cache. |

### Non-compliant items

None against repository rules. Decisions marked "Default" (A10, closed-state handover in A11, A20, copied dates in A35, the `applied` state and amendable field list in A36, the stamp shape in A38) are open to change; none blocks the data model.

### Verdict

Approved for implementation once the defaults are confirmed or adjusted.

## Changelog

### 2026-12-09
- Specification, spec 1 of 4.
