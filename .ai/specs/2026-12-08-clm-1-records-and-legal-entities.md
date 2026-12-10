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
- This first spec delivers the record with a human-readable record number, its metadata and CRM links, editing with the signature locks of A9, admin data corrections of signed records (A39), owner handover, Copy Record, delete, list filters and sorting, change history, and two settings pages: **Contract Record Types** (the configuration anchor for later per-type fields, templates and process flows) and **our legal entities** (the companies through which the organization signs).
- It also defines, once, the data model, encryption, ACL and events that specs 2 to 4 build on, so the first migration creates every table of the series.

**Scope (this spec):**
- Contract Record: record number, title, description, Contract Record Type (required), counterparty (company and/or person), optional deal, our legal entity, owner, value and currency (from the `currencies` module), Effective Date, Expiration Date, notice period. Every record created in this spec is in Contract State `draft`; the lifecycle arrives in spec 2.
- The amendment relation on the same table (A36): an amendment is a Contract Record linked to its parent, never an edit of the signed contract. Columns here, behaviour in spec 2.
- A configuration version stamp on every audit entry (A38).
- Create, edit (A9), data correction of signed records (`clm.correct`, A39), owner handover, Copy Record, soft delete (undoable; applied amendments and their parents excepted, A15), all through commands with audit log.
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
| A2 | Package placement and enablement | New workspace package `packages/clm` (`@open-mercato/clm`, MIT, published). Registered in `apps/mercato/src/modules.ts` and the create-app template but **disabled by default**: the entry is pushed only when `OM_ENABLE_CLM` is true (`parseBooleanWithDefault(process.env.OM_ENABLE_CLM, false)`), exactly as `marketing_automation` is gated by `OM_ENABLE_MARKETING_AUTOMATION` in both `apps/mercato/src/modules.ts` and `packages/create-app/template/src/modules.ts`, with a commented `# OM_ENABLE_CLM=false` line in both `.env.example` files. **Confirmed.** | Follows the `documents` package precedent for placement and the `marketing_automation` precedent for an optional module that apps opt into. Keeps `@open-mercato/core` free of the editor dependencies a later slice brings. |
| A3 | Package, module id and entity ids | Package `@open-mercato/clm`, module id `clm` (**Confirmed**). Tables use the module prefix `clm_` (`packages/core/AGENTS.md` → Database Entities): `clm_records`, `clm_record_counterparties`, `clm_record_sequences`, `clm_record_types`, `clm_documents`, `clm_document_versions`, `clm_legal_entities` (**Confirmed**). Entity ids are generated from the entity class names (`packages/cli/src/lib/generators/entity-ids.ts` snake-cases the class name), so the classes `ContractRecord`, `ContractRecordCounterparty`, `ContractRecordType`, `ContractDocument`, `ContractDocumentVersion` and `LegalEntity` give `clm:contract_record`, `clm:contract_record_counterparty`, `clm:contract_record_type`, `clm:contract_document`, `clm:contract_document_version` and `clm:legal_entity`. The `Contract` prefix also keeps class names unique in the shared ORM metadata (`documents` already declares `DocumentVersion`). Every other module-owned id uses `clm`: ACL features, event and command ids, i18n keys, table and widget ids, queue names, API URLs (`/api/clm/...`) and backend pages (`/backend/clm/...`, `/backend/config/clm/...`). | Module id, event ids, ACL feature ids, API URLs, entity ids, table names and widget ids become FROZEN or STABLE contracts once released (`BACKWARD_COMPATIBILITY.md`), so they are fixed before any code exists. `clm` follows the package-suffix = module-id convention but is an exception to the plural module-name rule (root `AGENTS.md` names only `auth` and `example`); the exception needs maintainer sign-off before release (Final Compliance Report). |
| A4 | What is a Contract Record? | The workspace that represents one contract through its whole lifecycle, from first draft to closure: metadata, parties, owner, documents and their versions, Contract State and history. The contract document is one element of the record. One record keeps one id and one history for life. **Confirmed.** | A record that equals one document state cannot carry negotiation rounds, post-signature changes or a handover without splitting the contract across several ids. |
| A5 | How are document revisions modelled? | As versions inside the same record: `clm_documents` (one row per logical document) and `clm_document_versions` (1..n immutable versions per document). No record is created per revision. Behaviour in spec 2. **Confirmed.** | The record keeps its id, links and history while the document goes back and forth with the counterparty. A record per revision splits one contract into many rows that lists, CRM tabs and reports would have to stitch back together. |
| A6 | Record-level visibility | Organization-scoped and feature-gated: every user with `clm.view` in the organization sees every record of that organization. No per-record sharing. **Confirmed.** | Platform norm, no new access-control surface. A record team with view and edit rights is a later slice (see "Room for later"). |
| A7 | Contract State vs Signature Status | Two separate concepts. **Contract State** (`clm_records.state`) is the lifecycle of the record. **Signature Status** (`clm_documents.signature_status`) belongs to each document. Recording a signature sets the package documents to `signed` and moves the record to `awaiting_effective_date` or `active`; the lifecycle continues after that. Behaviour in spec 2. **Confirmed.** | Signing a document does not end a contract's life: it still waits for its Effective Date, runs, expires, is terminated and closed. |
| A8 | Contract State codes | `draft`, `in_review`, `in_signature`, `awaiting_effective_date`, `active`, `expired`, `terminated`, `closed`, `cancelled`, plus `applied` for amendment records only (A36); labels from i18n. `closed`, `cancelled` and `applied` are terminal in this series (no transition leaves them; only the immediate undo of `cancel` restores the previous state, spec 2 B4). Transitions in spec 2, in one transition table in code (`lib/process-flow.ts`). **Confirmed**; `applied` is a **Default**. | en-US code identifiers, localized labels. One table lets a later spec make the flow per record type without touching callers. An amendment has done its job once its changes reach the parent; it never runs, expires or closes on its own. |
| A9 | Editing a record after signature | Record metadata is edited through `PUT` (`clm.manage`) with full before/after history in the command audit log, with these rules. A record is **signed** when its state is in `SIGNED_STATES` (`awaiting_effective_date`, `active`, `expired`, `terminated`, `closed`, `applied`), exported once from `lib/process-flow.ts` (spec 2); an `extension` amendment confirmed without signature (A36) is in these states too. (1) On a signed **main record**, the **amendable fields** (A36) change only through an amendment: a `PUT` that changes them answers `409 clm.errors.amendmentRequired`. Its Effective Date is locked too: a change through `PUT` answers `409 clm.errors.effectiveDateLocked` (an amendment cannot change it either, A36). Both locks are lifted while `needs_review` is true (an import or copy not yet confirmed, spec 3). (2) On a signed or confirmed **amendment**, the amendable fields and its own Effective Date are frozen, because they are the terms the parent receives: `409 clm.errors.amendmentSigned`. (3) On a **termination** amendment the amendable fields are never editable, and on an **extension** amendment every amendable field except `expiration_date` (`409 clm.errors.amendmentFieldLocked`), because apply writes only what their kind changes. (4) A `cancelled` record is read-only (`409 clm.errors.recordReadOnly`); in `closed` and `applied` only title and description stay editable, every other field answers `409 clm.errors.recordReadOnly`. Title and description are therefore editable in every state except `cancelled`; on main records the links and our legal entity stay editable until `closed`; the owner changes through handover (A11). Wrong recorded data on a signed record (including the amendable fields, the Effective Date, the record type and fields of `closed` and `applied` records) is fixed by a **Data Correction** (A39), not by an amendment. Signed documents are immutable except through a document correction (spec 2 B19). Field-level editability per state is later per-record-type configuration. **Confirmed** (including the Effective Date lock outside review, title and description editable after signature, and corrections through A39). | The signed document is the evidence and stays frozen; a change to the signed commercial terms is itself a contract and needs its own document, approvals and Effective Date. Title and description are not terms and stay editable; links, legal entity and owner are not terms either but describe a finished record once it is closed. A value recorded wrongly is a recording error rather than a new term, so it goes through the separately authorized and justified correction. |
| A10 | Record type changes | `record_type_id` can be changed before signature (`draft`, `in_review`, `in_signature`) and, in any editable state, while `needs_review` is true (an import or copy not yet confirmed, spec 3); otherwise `409 clm.errors.recordTypeLocked`, and a wrong type on a signed record is fixed by a Data Correction (A39). **Default.** | The type will drive fields, templates and the process flow of the record. Changing it on a running contract would re-map its configuration under it; a signed import with the wrong batch type must still be correctable during its first review. |
| A11 | Owner after signature | Changeable in every state except `cancelled`, including `closed`, through a dedicated command `clm.record.reassign_owner` with an optional handover note. The new owner must be an active user of the organization holding `clm.view`. Not changeable through the generic update. **Confirmed**; allowing `closed` is a **Default**. | Handing over an active contract is a core use case (an owner leaves, a portfolio moves). Closed records still answer audit and settlement questions and need an accountable owner; cancelled records never came into force. A dedicated command gives every handover its own audit entry, event and note. |
| A12 | Contract Record Type | A module-owned configuration entity `clm_record_types` (`clm:contract_record_type`), managed per organization on a settings page: immutable `code`, `name`, `description`, `is_active`, `sort_order`. Seeded with NDA, Master Service Agreement, Sales Contract and Other. Required on every record; cannot be deleted while referenced (`409`); can be deactivated (not offered for new records or type changes). **Confirmed.** | The type is the anchor that later per-type configuration hangs on (fields, templates, process flow, workflows, team, document placeholders, notifications, allowed child types, amendment field rules). A dictionary value has no id to hang configuration on, no lifecycle and no place to grow. |
| A13 | Per-type fields path | Custom fields support fieldsets per entity (`CustomFieldEntityConfig.fieldsets`, field `configJson.fieldset`, `singleFieldsetPerRecord`), and catalog products already pick a fieldset per record through a `custom_fieldset_code` column. A later spec enables custom fields on `clm:contract_record` (`ce.ts`) with one fieldset per record type and an additive `custom_fieldset_code` on `clm_record_types`. Not in this series. | Reuses an existing primitive instead of a contracts-owned field engine. Limit to note: the entity config allows at most 20 fieldsets, so organizations with more types share fieldsets. |
| A14 | Record number | `record_number`, generated at create as `CR-` plus a zero-padded per-organization sequence (`CR-000123`), unique per organization, increasing, immutable, never reused (deleted records keep theirs). Gaps are allowed: a create that fails or rolls back after claiming a number skips it. The number is claimed from a per-organization counter table `clm_record_sequences` with one atomic upsert on its own connection, outside the create transaction, the pattern `warranty_claims` uses (`services/claimNumberGenerator.ts`, `warranty_claim_sequences`, `em.getConnection().execute`). The integer is also stored as `record_sequence` for sorting. The sales generator is not reused. **Confirmed** (gaps allowed). | `SalesDocumentNumberGenerator` is bound to `SalesSettings`, sales document kinds and per-scope Postgres sequences, and lives inside `core/sales`; calling it from `clm` would couple the module to sales internals. Claiming outside the transaction holds the counter row lock only for the upsert itself, so parallel creates and imports never wait for each other's commit. |
| A15 | Editing, deletion and retention | Records in any state can be deleted: soft delete (`deleted_at`) of the record, its documents and versions, undoable, audited, gated by `clm.delete`. Two exceptions, for every user: an amendment in `applied` cannot be deleted (`409 clm.errors.appliedAmendmentNotDeletable`; an admin voids it instead, A36), and a main record with at least one applied amendment, voided or not, cannot be deleted (`409 clm.errors.recordHasAppliedAmendments`), since deleting it would delete those amendments with it. Stored files are never hard-deleted by this module. **Confirmed** (applied amendments not deletable); blocking the parent is a **Default**. | Soft delete keeps undo and the audit trail working. An applied amendment is signed evidence of how the parent's current terms came about; removing it, alone or through its parent, would leave terms without their source. In-product erasure of personal data still needs a later retention capability (see Risks). |
| A16 | Counterparty model | Nullable `company_id`, `person_id` (both `customers:customer_entity`, kind-checked) and `deal_id`, plus an encrypted display snapshot of each linked CRM record's name, one `clm_record_counterparties` row per kind (`company`, `person`, `deal`), refreshed on every metadata save. A draft needs none; entering `in_signature` or recording a signature needs company or person (spec 2). Choosing a deal prefills empty fields only: the person with the deal's primary person link (`customer_deal_people.is_primary`), or its only linked person; the company when the deal links exactly one company (deal company links carry no primary flag). With several candidates the field stays empty for the user to choose. The same rule applies to the `dealId` query parameter on the create page. The counterparty is always a CRM record; there is no separate Counterparty Profile entity. **Snapshot visibility:** the API returns `counterparty.companyName` only to callers holding `customers.companies.view`, `personName` only with `customers.people.view` and `dealTitle` only with `customers.deals.view` (wildcard-aware, `hasAllFeatures` on the caller's features); otherwise that name is `null` while the id stays in the response. The same rule applies to list, detail and the signature snapshot in version responses (spec 2). **Search by counterparty name** works only for a caller holding `clm.view` and the matching feature (company name with `customers.companies.view`, person name with `customers.people.view`, deal title with `customers.deals.view`); every other caller gets no match on that name, in the records list search and in global search (spec 3). The names therefore live in their own table and search entity, not on `clm_records`, whose search tokens every `clm.view` holder can match. **Confirmed.** | FK id plus snapshot is the sanctioned cross-module pattern. The snapshot is for display when the CRM record is not visible, but it must not give a contracts user CRM data, in particular a person's name, that the CRM itself would hide from them, neither by showing it nor by letting a search on it reveal which contracts exist for that name. What was signed is frozen on the signed copy (A33). |
| A17 | Change history | Command audit log (`audit_logs` module, `action_logs` table) and the shared version history UI (`VersionHistoryPanel` / `VersionHistoryAction` from `@open-mercato/ui/backend/version-history`), covering metadata, owner handovers (with the note), state changes, documents and versions. Date-driven transitions run as commands with no user (`auth: null`, the pattern of `warranty_claims` sweeps), so their entries have `actorUserId = null` and show as "System". Every entry carries the configuration version it ran under (A38). Snapshots carry counterparty ids, never counterparty names (A16; see Events → Audit entries). No contracts-owned history table. | Every write is already a command with before/after snapshots; a handover reads the same trail. |
| A18 | Notice period | `notice_period_value` (int) plus `notice_period_unit` (`days`, `weeks`, `months`). | Later renewal reminders need calendar months. |
| A19 | Minimum data per state | Create: title and an active record type. Enter `in_signature`: title, record type, owner, company or person, an active legal entity of ours with `legal_name` and `address_country`, a primary `contract` document with at least one version, and at least one version on every other package document. Record signature: the same, except that the uploaded signed copy satisfies the document rule; plus `signedOn`. Terminate: `terminationDate`. Enforced in spec 2. **Confirmed.** | Lets a record start with almost nothing and still blocks sending an incomplete one for signature. |
| A20 | Dates and "today" | `effective_date`, `expiration_date`, `termination_date`. Date comparisons use the UTC calendar date: the platform has no organization timezone setting (none in `directory` or `auth`). The date job runs shortly after UTC midnight (spec 2). **Default.** | One unambiguous rule for the job, the commands and the tests. A per-organization timezone is "Room for later". |
| A21 | Where extracted text lives and how it is searched | Encrypted column `clm_document_versions.search_text` (≤ 500,000 characters), searched only through the `tokens` strategy, which indexes only the first `OM_SEARCH_MAX_FIELD_CHARS` characters of a field (default 20,000). Behaviour in spec 3 (C9). **Confirmed** (search covers the start of each version's text). | Self-contained, encrypted at rest, no plaintext egress. Text belongs to the exact version it came from. |
| A22 | How is extraction observed? | A contracts-owned polling job over the public `attachmentDocumentStructureService`. Behaviour in spec 3. | The attachments module emits no extraction-completed event; adding one is outside this series. |
| A23 | Which attachment partition? | The existing private `privateAttachments` partition, owner `entityId = 'clm:contract_record'`, record id = the record, protected by a contracts-owned access resolver. Behaviour in spec 2. | A peer module must not create partition rows. `documents` uses the same partition with its own resolver. |
| A24 | Metadata prefill on import | Record type chosen once for the batch (required), title from the file name, everything else filled or confirmed by the user; `needs_review` until saved once. No AI extraction of metadata in the MVP. Spec 3. **Confirmed.** | No AI provider dependency in this slice. |
| A25 | Bulk import | One file per request; the import page sends up to 20 files one by one. Spec 3. | Least new surface; each request is a normal undoable command. |
| A26 | CRM placement | Tabs on the v2 CRM detail pages. Spec 4. | Same spots `documents` uses. |
| A27 | ACL granularity | Six features: `clm.view`, `clm.manage` (edit metadata, documents, manual transitions including confirming an extension, handover, copy), `clm.sign` (record a signature), `clm.correct` (data corrections of signed records, A39; voiding an applied amendment, A36; replacing a wrong version of a signed document, spec 2 B19), `clm.delete`, `clm.settings.manage` (legal entities and record types). Default grants: `admin: ['clm.*']` (which includes `clm.correct`), `employee: ['clm.view', 'clm.manage', 'clm.sign']` plus the declared cross-module read grant `currencies.view` (see Migration & Compatibility). `clm.correct` can be granted to any other role through the roles UI. **Confirmed** (including `clm.sign` for employees and `clm.correct` for admins by default). | Separates editing, signing, correcting signed data, deleting and administering configuration. Feature ids are FROZEN, so the set stays small. |
| A28 | Global search | Records appear in global search through the `tokens` strategy for `clm.view` holders. Spec 3. | Same visibility rule as the list. |
| A29 | Who owns our legal entities? | The contracts module, in its own table `clm_legal_entities`, scoped by organization, several per organization with exactly one default. Could later be promoted to shared master data in `directory`. **Confirmed.** | `2026-08-18-tenant-legal-documents-and-consent-versioning.md` proposes a single `legal_entity` configuration owned by `directory` (`module_configs`, key `legal_entity`, value `{ name, email?, address?, registration? }`), keyed on the tenant alone and used as the data-controller identity on legal pages. A search of `packages/core/src/modules/directory` finds no legal-entity code, so it is not implemented. Contracts need several signing entities per organization (for example a Polish sp. z o.o. and an English Ltd), a default, an active flag, structured registration, tax and address fields, and a stable id that records reference and signed copies snapshot. Promoting it to `directory` later is a data move plus a deprecation bridge for the API. |
| A30 | Default legal entity rules | The first entity created in an organization becomes the default. Setting another as default demotes the current one in the same transaction. The default cannot be unset directly, deactivated or deleted while other entities exist; another entity must be made default first. Deleting the only remaining entity is allowed when no record references it. | Guarantees "exactly one default" whenever at least one entity exists. Mirrors the base-currency invariant in `currencies` (`commands/currencies.ts`: scope lock, demote on promote, cannot clear or delete the base). |
| A31 | Legal entity on new records | `POST /api/clm/records` without `ourLegalEntityId` assigns the organization's default entity; an explicit `null` leaves it empty. The create form preselects the default. Import (spec 3) and Copy Record follow the same rule when the carried entity is missing or inactive. | One server rule for every entry point. |
| A32 | Legal entity in use | An entity referenced by any non-deleted record cannot be deleted (`409`); it can be deactivated. Inactive entities are not offered for new records, cannot be newly chosen on an existing record, and block entering `in_signature` and recording a signature; records that reference one keep it and show a warning. | Deactivation is the reversible way to retire an entity. |
| A33 | Legal entity and counterparty snapshot | When a version becomes the signed copy (spec 2), its `signature_snapshot` freezes our legal entity's legal name, form, registration number, tax id, address and contact email plus the counterparty names at that moment. The record itself shows the live entity, because record metadata stays editable (A9). **Confirmed.** | What was signed is a fact about the signed document, not about the record, whose metadata may legitimately change later. |
| A34 | Scope of legal entities and record types | Per organization (`organization_id`, `tenant_id`), like every other contracts row. **Confirmed** (legal entities). | "Exactly one default per organization"; record types follow the same scope so configuration and records never cross organizations. |
| A35 | Copy Record | Allowed from any state (`clm.manage`). Creates a new, fully separate `draft` record with a new record number: metadata, CRM links, record type, value, dates, notice period, our legal entity (the organization default when the source's is inactive or deleted), owner = caller, `source = 'copy'`, `needs_review = true` so the copied dates and terms are verified. Not carried: documents, versions, signatures, state, termination date, closure reason, cancel reason, history, and the amendment columns (`parent_record_id`, `relation_type`, `amendment_kind`, `in_amendment`, `applied_at`, `applied_changes`), which are reset so the copy is always a plain main record. No lineage column; the audit entry records the source id. **Confirmed**; copying dates with `needs_review` is a **Default**. | Copy only speeds up filling in a new record; it is neither a revision nor an amendment, and a lineage link would read as a hierarchy. Dates are often similar (a renewal of the same terms), so copying them and forcing review saves typing without trusting stale values. |
| A36 | Amendments | An amendment is a Contract Record of its own with `relation_type = 'amendment'`, `parent_record_id` pointing at a signed main record, and `amendment_kind` `change`, `termination` or `extension`. It has its own record number, owner, documents (its primary package document is the Amending Agreement or the Termination Letter; an extension may carry an optional Extension Letter), lifecycle and Effective Date. An **extension** records the unilateral use of an extension option the contract already grants: it changes only `expiration_date`, needs no signature and no Signature Package, and is confirmed instead (`confirm_extension`, `clm.manage`, spec 2 B17); confirmation takes it to `awaiting_effective_date` or applies it at once, like a signature does for the other kinds. It is created with the parent's values; on a `change` amendment its **amendable fields** hold the proposed new values: `value` (the contract value, amount and currency together), `expiration_date`, `notice_period_value`, `notice_period_unit`. On a `termination` amendment they stay the parent's values and are read-only; its only proposed change is the Termination Date (its own Effective Date). On an `extension` only `expiration_date` is editable and must be later than the parent's current Expiration Date. Counterparty, deal, our legal entity, record type and the parent's Effective Date cannot change through an amendment. The amendment's links and legal entity follow its parent while it is unsigned: when `clm.record.update` or `clm.record.correct` changes the company, person or deal link or our legal entity on a main record, the same transaction writes the change to that record's unsigned amendments (`draft`, `in_review`, `in_signature`, including extensions not yet confirmed), rewrites their counterparty rows and re-indexes them; amendments in `awaiting_effective_date` or `applied` keep what was signed or confirmed. Once an amendment is signed or confirmed, its amendable fields and Effective Date are frozen (A9). When the signed amendment reaches its Effective Date, its changed amendable fields are written to the parent (a `termination` amendment instead sets the parent's `termination_date` to its Effective Date), the amendment moves to `applied` and keeps the applied changes (`applied_changes`, old and new value per field), and the parent's history shows the old value, the new value and the amendment as the source. If the parent can no longer accept the change when the amendment's date comes (closed, terminated, or expired for a termination), the amendment is cancelled by the system with `cancel_reason = 'parent_not_accepting'` instead of waiting forever. An amendment is **open** until it is `applied`, `cancelled` or deleted, and **unsigned** while it is `draft`, `in_review` or `in_signature` (for an extension: not yet confirmed). For these rules an `extension` counts as a `change`. A parent has at most one open `change` or `extension` amendment, at most one open `termination` amendment, and at most one unsigned amendment of any kind. So a `change` can be started and signed while a signed termination waits for its date, but a new termination waits until any unsigned change is signed or cancelled, and vice versa. A `change` whose Effective Date falls on or after the waiting termination's date reaches a terminated parent and is cancelled by the system as above. While any amendment is open the parent carries `in_amendment = true` next to its state, which stays `active` (or `awaiting_effective_date`, `expired`); commands that close an amendment recompute the flag from the remaining open amendments. Amendments are never parents themselves and cannot be copied. An applied amendment cannot be deleted (A15). In exceptional cases a holder of `clm.correct` **voids** it with a mandatory reason (`clm.amendment.void`, spec 2 B18): it keeps state `applied`, its documents stay readable, `voided_at`, `voided_by_user_id` and `void_reason` record the void, the parent's values are not touched (a Data Correction, A39, fixes the parent if needed), and both Histories show the entry. Behaviour in spec 2. **Confirmed**, including the system cancellation of an amendment whose parent no longer accepts it, change amendments next to a waiting signed termination, extensions without signature, and voiding instead of deleting applied amendments; `applied`, the amendable field list and void as columns rather than a state are a **Default**. | Editing a signed contract in place loses the evidence of what changed, when and under which signed document, and makes "an amendment updates a field on the parent once activated" a rebuild later. A related record reuses the record's documents, versions, lifecycle and signature without a second model. The amendable list is the commercial terms; it becomes per-record-type configuration later. |
| A37 | Contract value and currency | The contract value is a platform Money value (`@open-mercato/shared/lib/money`, see "Money" under Data Models): an exact amount in one currency of the record's organization. The currency must be an active currency of that organization in the `currencies` module (any currency there, not a fixed list); `resolveMoney` rejects anything else, answered as `422 clm.errors.currencyInvalid`. The amount must fit the currency's minor units (`fitsCurrencyPrecision`, otherwise `422 clm.errors.amountPrecision`). A record keeps a stored value whose currency is later deactivated, because stored money restores from its own columns; choosing that currency anew is rejected. When the `currencies` module is not registered, no value can be set (`422 clm.errors.currencyInvalid`); records without a value still save. No conversion to a reference currency in this series. **Confirmed.** | One list of currencies per organization, kept where the rest of the platform keeps it, and one money type across the platform. Open for the approvals slice: how value thresholds compare contracts in different currencies (Room for later). |
| A38 | Configuration version on history | `clm_record_types.config_version` (int, starts at 1) increases on every record type update. `lib/process-flow.ts` exports `PROCESS_FLOW_VERSION`, raised whenever the transition table or `deriveDateState` changes. Every `clm` command writes `{ clmConfig: { processFlowVersion, recordTypeId, recordTypeConfigVersion } }` into the action log context (`CommandLogMetadata.context`, stored in `action_logs.context_json`). Later configuration (fields, templates, workflows, approval rules) adds its own version keys to the same object. **Confirmed**; the shape is a **Default**. | The question "under which rules did this step happen" cannot be answered for entries written before the stamp exists, so the stamp ships with the first command. The audit log already stores a context per entry, so no new table is needed. |
| A39 | Data Correction | A **Data Correction** fixes data that was recorded wrongly; it is not an amendment (A36), which records a new agreement. `clm.record.correct` (`POST /api/clm/records/:id/correct`) needs `clm.correct` (admin by default, assignable to any role) and takes a partial set of fields plus a mandatory reason. On a signed **main record** every metadata field is correctable: title, description, record type, company, person and deal links, our legal entity, value, Effective Date, Expiration Date, notice period, and the Termination Date of a `terminated` or `closed` record that has one. On an **amendment** in `awaiting_effective_date` or `applied` only the metadata that is not its terms is correctable (title, description, record type); its amendable fields, Effective Date, links and legal entity stay as signed or confirmed (`422 clm.errors.correctionFieldNotAllowed`), and a correction of an applied amendment never re-applies anything to the parent, which is corrected on its own. Unsigned and `cancelled` records are edited with `PUT` or not at all (`409 clm.errors.correctionNotAllowed`). The same field validation as create and update runs, without the signature locks of A9 and A10; a main record's date state is re-evaluated; the record lock applies; it is undoable; History shows the reason with each changed field's before and after value. The signature snapshot on a signed copy (A33) is never rewritten. The owner is not part of it (A11). The command handles one record per call and holds no UI state, so a later bulk action can call it per record with a shared reason (Room for later). **Confirmed** (correction separate from amendment, `clm.correct` admin by default and assignable); the amendment field rule is a **Default**. | An amendment is a new agreement with its own document and date; a typo in what was recorded is not, and forcing it through an amendment invents legal history. Letting everyone edit signed terms loses the evidence. A separate, assignable feature with a mandatory reason keeps corrections possible, rare and visible. |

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
| Current metadata on `clm_records`; snapshots only where data lives outside the row (counterparty for display, our legal entity and counterparty frozen on the signed copy) | One source of truth for list, filter and sort; the signed copy keeps what was signed. |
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
- **An admin** finds that a signed contract was recorded with the wrong Expiration Date and the wrong deal, corrects both in one Data Correction with the reason "typed from the wrong scan", and the History shows the reason with old and new values; no amendment is created. (Data Correction, A39.)
- **A sales manager** hands the contracts of a departing colleague to a new owner with a short note on open points. (Owner handover.)
- **An account executive** starts a new record for a similar customer by copying an existing one and checks the copied dates. (Copy Record.)
- **An admin** deactivates a legal entity that no longer trades; existing records keep it, new records cannot choose it. (Deactivate in use.)

## Architecture

```mermaid
flowchart LR
  subgraph clm["@open-mercato/clm (new)"]
    API["API routes<br/>records, record-types, legal-entities"] --> CMD["commands<br/>clm.*"]
    CMD --> DB[("clm_records<br/>clm_record_counterparties<br/>clm_record_sequences<br/>clm_record_types<br/>clm_documents<br/>clm_document_versions<br/>clm_legal_entities")]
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

`packages/clm/src/modules/clm/`: `index.ts`, `acl.ts`, `setup.ts`, `di.ts`, `events.ts`, `encryption.ts`, `data/entities.ts`, `data/validators.ts`, `lib/record-number.ts`, `commands/records.ts`, `commands/record-types.ts`, `commands/legal-entities.ts`, `api/openapi.ts`, `api/records/route.ts` (`/api/clm/records`), `api/records/[id]/reassign-owner/route.ts`, `api/records/[id]/correct/route.ts`, `api/records/[id]/copy/route.ts`, `api/record-types/route.ts` (`/api/clm/record-types`), `api/legal-entities/route.ts` (`/api/clm/legal-entities`), `api/owners/route.ts` (`/api/clm/owners`), `backend/clm/records/**`, `backend/config/clm/record-types/**`, `backend/config/clm/legal-entities/**`, `i18n/*.json`, `migrations/*`, `__integration__/*`. API URLs are `/api/<module id>/<api subfolder>` and backend URLs follow the folder path under `backend/`, nested under the module id as in `customers` and `sales`. Specs 2 to 4 add `lib/process-flow.ts`, `data/attachment-access.ts`, document, version, transition and sign routes and commands, `workers/clm-state-sweep.ts`, `search.ts`, `workers/clm-version-text.ts`, `widgets/**`.

No `notifications.ts`, `ai-tools.ts`, `analytics.ts` or `ce.ts` in this series. Enabling custom fields on `clm:contract_record` later is additive (A13).

Module dependencies: `index.ts` declares `requires: ['auth', 'directory', 'attachments']` (the `documents` precedent, `packages/documents/src/modules/documents/index.ts`). `customers`, `currencies`, `scheduler` and `search` are soft-optional: their services are resolved with `tryResolve` (`@open-mercato/shared/lib/di/tryResolve`) or checked with `hasRegistration`, and the module degrades as described where each is used. No hard `requires` on them (`packages/core/AGENTS.md` → Cross-Module Coupling).

### Commands

All writes are commands executed through the command bus, so each produces an audit log entry with before/after snapshots and, where listed, an undo token.

| Command | Effect | Undo |
|---------|--------|------|
| `clm.record.create` | Claims the next record number (A14, before the transaction opens), creates a `draft` record (`source = 'manual'`, `state_changed_at = now`). Requires an active record type. Assigns the default legal entity when `ourLegalEntityId` is omitted (A31) and the caller as owner when `ownerUserId` is omitted. Writes the counterparty snapshot rows (`clm_record_counterparties`, one per linked kind). | Soft-deletes it. The number is not reused. |
| `clm.record.update` | Updates metadata, links and our legal entity. Rejected in `cancelled`, and in `closed` and `applied` for every field except title and description (`409 clm.errors.recordReadOnly`). Record type changes only before signature or while `needs_review` (A10). On a signed main record, changes to amendable fields → `409 clm.errors.amendmentRequired` and a changed Effective Date → `409 clm.errors.effectiveDateLocked`, both unless `needs_review` (A9). On an amendment, counterparty, deal, our legal entity and record type are read-only (`409 clm.errors.amendmentFieldLocked`); on a termination amendment the amendable fields are read-only too, and on an extension every amendable field except `expiration_date` (same error); on a signed amendment the amendable fields and the Effective Date are frozen (`409 clm.errors.amendmentSigned`). Owner, state, termination date and closure reason are not part of the input. Refreshes the counterparty snapshot rows (inserts, updates or soft-deletes one per kind as links change). On a main record, a changed company, person or deal link or legal entity is written to its unsigned amendments with their counterparty rows (A36), bumping each one's `updated_at` and emitting `clm.record.updated` for it. Clears `needs_review`. From spec 2, re-evaluates date-driven state in the same transaction. | Restores the before snapshot, and the previous links, legal entity and counterparty rows of every amendment it propagated to, while the record's and each such amendment's `updated_at` still equal the command's after-state; otherwise 409. |
| `clm.record.reassign_owner` | Sets `owner_user_id` (A11). Rejected in `cancelled` (`409 clm.errors.recordReadOnly`) and when the new owner equals the current one (`422 clm.errors.ownerUnchanged`). Stores the optional note in the audit entry. Emits `clm.record.owner_changed` and `clm.record.updated`. | Restores the previous owner (same freshness rule), emitting `clm.record.owner_changed` again. |
| `clm.record.correct` | Data Correction (A39). Requires `clm.correct`. Input: `recordId`, `changes` (a partial set of the correctable fields, at least one) and `reason` (trimmed, 1 to 2,000 characters, `422 clm.errors.correctionReasonRequired`); the caller's expected `updatedAt`. Allowed on a signed record (`SIGNED_STATES`), otherwise `409 clm.errors.correctionNotAllowed`; on an amendment only title, description and record type (`422 clm.errors.correctionFieldNotAllowed` for any other field); `terminationDate` only on a main record in `terminated` or `closed` that has one, not after today (`422 clm.errors.terminationDateInFuture`), not before the Effective Date (`422 clm.errors.dateRangeInvalid`) and not after the Expiration Date (`422 clm.errors.terminationAfterExpiration`). Drops fields whose value equals the stored one; none left → `422 clm.errors.correctionNoChanges`. Runs the create/update field validation (shared zod schema and checks: `resolveMoney` and currency precision, active record type, active legal entity of the organization, CRM links kind-checked, in scope and visible to the caller, `dateRangeInvalid`) without the A9/A10 signature locks. Refreshes the counterparty rows when links change and, on a main record, writes a changed link or legal entity to its unsigned amendments with their counterparty rows, as `update` does (A36). On a main record in `awaiting_effective_date`, `active` or `expired`, re-evaluates the date state with `deriveDateState` in the same transaction (spec 2) and emits `clm.record.state_changed` (`actor: 'user'`) when it changes. Apart from that link propagation it never touches amendments of the record, and it never touches signature snapshots or documents. The audit entry holds before and after values of the changed fields and the reason in its context (`buildLog` → `context: { correctionReason }`, persisted in `action_logs.context_json`); History renders it as "Corrected: {reason}" with the changed fields. Emits `clm.record.corrected` and `clm.record.updated`. | Restores the before values of the corrected fields, the counterparty rows and the state, and the previous links, legal entity and counterparty rows of every amendment it propagated to, while the record's and each such amendment's `updated_at` still equal the command's after-state; otherwise 409. |
| `clm.record.copy` | Creates a new `draft` record from the source per A35 in one transaction. Does not write the source. An amendment cannot be copied (`422 clm.errors.amendmentNotCopyable`). Emits `clm.record.created` for the copy. | Soft-deletes the copy, same freshness rule on the copy. |
| `clm.record.delete` | Rejects an amendment in `applied` (`409 clm.errors.appliedAmendmentNotDeletable`) and a main record with an applied amendment, voided or not (`409 clm.errors.recordHasAppliedAmendments`), for every caller (A15). Otherwise soft-deletes the record in any state with its live counterparty, document and version rows, and a main record's live amendments with theirs. The undo payload lists the ids this command soft-deleted. Deleting an open amendment recomputes the parent's `in_amendment` from its remaining open amendments, bumps the parent's `updated_at` and emits `clm.record.updated` on the parent. Emits `clm:contract_document_version` index side effects for every version it soft-deleted, so their search tokens are removed (spec 3). Stored files are kept. | Restores only the rows listed in the undo payload (rows deleted earlier stay deleted), only while the record's `updated_at` still equals the command's after-state; otherwise 409. Restoring an open amendment also requires the parent's `updated_at` to equal the value the delete left and that the restored amendment fits the open-amendment rules (A36); it then re-sets the parent's `in_amendment`. Otherwise `409 clm.errors.amendmentInProgress`. Re-indexes the restored versions. |
| `clm.record_type.create` | Creates a type; `code` unique per organization among non-deleted types. | Soft-deletes it. |
| `clm.record_type.update` | Updates `name`, `description`, `isActive`, `sortOrder` and raises `config_version` by one (A38). A changed `code` → `422 clm.errors.recordTypeCodeImmutable`. | Restores the before snapshot except `config_version`, which is raised again (a version number is never reused). |
| `clm.record_type.delete` | Soft-deletes a type. Rejects when referenced by any non-deleted record (`409 clm.errors.recordTypeInUse`, with the count). | Restores it; `409 clm.errors.recordTypeCodeTaken` when another live type took the code meanwhile. |
| `clm.legal_entity.create` | Creates an entity. Becomes default when it is the first non-deleted entity of the organization, or when `isDefault: true` (demoting the current default). | Soft-deletes it and restores the demoted default. |
| `clm.legal_entity.update` | Updates fields, `isActive`, `isDefault: true` (promote). Rejects clearing the default flag (`422 clm.errors.legalEntityDefaultUnset`) and deactivating the default (`422 clm.errors.legalEntityDefaultInactive`). | Restores the before snapshot of the entity and of the demoted default. |
| `clm.legal_entity.delete` | Soft-deletes an entity. Rejects when referenced by any non-deleted record (`409 clm.errors.legalEntityInUse`, with the count) and when it is the default while other non-deleted entities exist (`409 clm.errors.legalEntityDefaultDelete`). | Restores it; if it was the default, restores the default flag only when no other default exists. |

Legal-entity commands that touch the default flag open `withAtomicFlush(..., { transaction: true })` and, as its first phase, take a transaction-scoped advisory lock (`pg_advisory_xact_lock`) on `(tenant_id, organization_id)` before reading the current default, as `lockBaseCurrencyScope` does in `packages/core/src/modules/currencies/commands/currencies.ts`. `withAdvisoryXactLock` is not used here, because it forbids nested transactions. In the same transaction they demote the current default in its own phase (flushed first) and promote the new one in the next phase. Partial unique indexes cannot be deferred, so the demote must reach the database before the promote. The partial unique index on the default flag is the backstop; a violation of `clm_legal_entities_default_uq` maps to `409 clm.errors.legalEntityDefaultConflict`.

Unique-violation mapping uses the constraint names from Data Models: `clm_records_open_change_uq`, `clm_records_open_termination_uq` and `clm_records_open_unsigned_uq` → `409 clm.errors.amendmentInProgress`, `clm_record_types_code_uq` → `409 clm.errors.recordTypeCodeTaken`, `clm_legal_entities_default_uq` → `409 clm.errors.legalEntityDefaultConflict`. Any other violation is an internal error.

Every hand-written loader (commands, action routes, the workers) puts `tenantId`, `organizationId` and, for ordinary mutations, `deletedAt: null` in the `where` of `findWithDecryption` / `findOneWithDecryption`, including child loads by `record_id` / `document_id` and locking reads; the decryption `scope` argument only selects the key. Undo and redo lookups include soft-deleted rows but still filter by scope.

Owner validation (create, reassign, copy): the user must belong to the record's tenant, have access to the organization, be active, and hold `clm.view` in that organization (`rbacService.userHasAllFeatures`, wildcard-aware); otherwise `422 clm.errors.ownerInvalid`, which does not reveal whether the user exists.

Every command stamps the configuration version into its audit entry (A38).

Spec 2 adds `clm.document.create`, `clm.document.update`, `clm.document.reorder`, `clm.document.delete`, `clm.document.add_version`, `clm.record.transition`, `clm.record.sign`, `clm.amendment.create`, `clm.amendment.confirm_extension`, `clm.amendment.apply`, `clm.amendment.void`, `clm.document.correct_version` and the system command `clm.record.apply_date_state`. Spec 3 adds `clm.version.sync_text` and `clm.record.import`.

### Events

`events.ts`, `createModuleEvents`, FROZEN once released. Declared in full in this spec so later specs only emit them:

| Event id | Category | Emitted by |
|----------|----------|------------|
| `clm.record.created` | crud | create, copy (on the new record), amendment create (spec 2), import (spec 3) |
| `clm.record.updated` | crud | update, reassign owner, correction (also on each unsigned amendment they propagate links to, A36); on the parent: amendment create, apply, system cancellation, user cancel, delete and void of an amendment (spec 2) |
| `clm.record.corrected` | lifecycle | Data Correction (A39) and its undo |
| `clm.record.deleted` | crud | delete |
| `clm.record.state_changed` | lifecycle | transitions, sign, extension confirmation, date-driven moves, amendment apply and system cancellation, state re-evaluation on update and correction (spec 2), signed import (spec 3) |
| `clm.record.owner_changed` | lifecycle | reassign owner and its undo |
| `clm.document.created` | crud | document create, sign creating a primary document, import (specs 2, 3) |
| `clm.document.version_added` | crud | document create, add version, sign, document correction, import (specs 2, 3) |
| `clm.document.signed` | lifecycle | sign, once per document that became `signed` (spec 2), signed import (spec 3) |
| `clm.document.version_replaced` | lifecycle | document correction, when a wrong version of a signed document is voided and replaced (spec 2 B19), and its undo |
| `clm.amendment.applied` | lifecycle | amendment apply, when an amendment's changes reach its parent (spec 2) |
| `clm.amendment.voided` | lifecycle | amendment void (spec 2 B18) and its undo |
| `clm.record_type.created` / `updated` / `deleted` | crud | record type commands |
| `clm.legal_entity.created` / `updated` / `deleted` | crud | legal entity commands (one `updated` per changed row on default changes) |

Payloads carry ids and scope only (`id`, `recordId` where applicable, `tenantId`, `organizationId`), no metadata values. `clm.record.state_changed` adds `from`, `to` (state codes) and `actor` (`user` | `system`); `clm.record.owner_changed` adds `previousOwnerUserId` and `ownerUserId`. `clm.record.*` events on an amendment add `parentRecordId`; `clm.amendment.applied` carries `id` (the amendment), `recordId` (the parent), `kind` and `changedFields` (field names only); `clm.amendment.voided` carries `id` and `recordId` the same way; `clm.record.corrected` adds `changedFields`; `clm.document.version_replaced` carries `id` (the new version), `replacedVersionId`, `documentId` and `recordId`; an undo adds `undone: true`. Reasons are never in payloads. Document edits, reorder and removal emit no event of their own in this series (adding `clm.document.updated|deleted` later is additive). Nothing in this series subscribes to these events.

Side effects follow `packages/core/AGENTS.md` → Entity Update Safety: entity writes inside `runCrudCommandWrite` / `withAtomicFlush` with `{ transaction: true }`; events, query-index updates (`indexer: { entityType, cacheAliases }`) and cache invalidation after commit.

Query-index side effects per entity: `clm:contract_record` on every record write and its undo; `clm:contract_record_counterparty` for every counterparty row a record command inserts, changes, soft-deletes or restores (`clm.record.create`, `update` and `correct` including the rows of the amendments they propagate links to, `copy`, `delete`, `clm.amendment.create`, `clm.record.import` and their undos), and `clm:contract_record` for each such amendment; `clm:contract_document_version` (through `emitCrudSideEffects` / `emitCrudUndoSideEffects` with `indexer: { entityType: 'clm:contract_document_version' }`, one entry per affected version) on every command that inserts a version, changes its text columns, or soft-deletes or restores it directly or through its document or record: `clm.document.create`, `clm.document.add_version`, `clm.document.correct_version` (both the voided and the new version), `clm.document.delete`, `clm.record.sign`, `clm.record.import`, `clm.version.sync_text`, `clm.record.delete` and their undos (specs 2 and 3). The version's `shouldIndex` (spec 3) depends on its document and record, so only re-indexing the version itself refreshes its tokens. The query-index document of a version holds its encrypted `search_text` (up to 500,000 characters).

Audit entries and History: each command writes one action-log entry, plus, when `clm.record.update` or `clm.record.correct` propagates links or legal entity (A36), one entry per affected amendment with the amendment as resource and the parent as related resource, holding that amendment's before and after values. Record commands use `resourceKind: 'clm.contract_record'` and the record id. Document and version commands use the document or version as resource and set `parentResourceKind: 'clm.contract_record'` / `parentResourceId` to the record. Amendment commands that touch or concern the parent (`clm.amendment.create`, `clm.amendment.confirm_extension`, `clm.amendment.apply`, `clm.amendment.void`, the system cancellation, amendment `cancel` and delete) use the amendment as resource and set `relatedResourceKind: 'clm.contract_record'` / `relatedResourceId` to the parent. The History panel reads with `includeRelated: true`, which matches the parent and related columns (`packages/core/src/modules/audit_logs/services/actionLogService.ts`), so each such entry shows on both records.

Record snapshots and change rows in the action log carry counterparty ids only (`companyId`, `personId`, `dealId`), never the snapshot names of `clm_record_counterparties`, because History shows snapshots to users who may lack the CRM features of A16. Undo restores counterparty rows by id and re-reads their names through `queryEngine`, never from the snapshot.

## Data Models

The migration in this spec creates every table of the series. Check constraints and partial or expression indexes are declared on the entities with the MikroORM v7 decorators `@Check({ name, expression })` and `@Index({ name, expression })` (precedent: `packages/documents/src/modules/documents/data/entities.ts`, `packages/core/src/modules/customers/data/entities.ts`), so they live in `.snapshot-open-mercato.json` and `yarn db:generate` stays clean; no hand-written SQL. Constraint names start with `clm_` and stay within 63 characters. All tables carry `id uuid pk`, `tenant_id uuid not null`, `organization_id uuid not null`, `created_at`, `updated_at`, `deleted_at` (the counter table `clm_record_sequences` has no `deleted_at`). Every query filters by both scope columns. Same-module relations use `@ManyToOne(..., { mapToPk: true })`; cross-module ids are plain uuid columns with no ORM relation.

### ContractRecord (`clm_records`, entity id `clm:contract_record`), user-editable, optimistic lock ON

| Column | Type | Notes |
|--------|------|-------|
| `record_number` | varchar(30) | `CR-` + zero-padded sequence (min. 6 digits). Generated at create (A14), immutable. Plaintext (needed for exact lookup). |
| `record_sequence` | int | The claimed integer behind `record_number`; immutable. Used for the `recordNumber` sort, because varchar order puts `CR-1000000` before `CR-200000`. |
| `title` | text | Required. Encrypted. |
| `description` | text null | Encrypted. |
| `record_type_id` | uuid | Required. Same-module FK to `clm_record_types` (`mapToPk`, no cascade). |
| `state` | varchar(30) | Contract State (A8), default `draft`. |
| `state_changed_at` | timestamptz | Set at create and on every state change. |
| `our_legal_entity_id` | uuid null | Same-module FK to `clm_legal_entities` (`mapToPk`, no cascade). |
| `company_id` | uuid null | `customers:customer_entity` (kind `company`). |
| `person_id` | uuid null | `customers:customer_entity` (kind `person`). |
| `deal_id` | uuid null | `customers:customer_deal`. |
| `owner_user_id` | uuid | `auth:user`; defaults to the creating user; changed only by `reassign_owner`. |
| `value_amount`, `value_currency_code`, `value_currency_decimal_places` | numeric, text, int; all null or all set | The contract value as an embedded `MoneyColumns` (property `value`, prefix `value_`, nullable). Amount ≥ 0. Written with `moneyToColumns` and read with `moneyFromColumns` at the command boundary (A37). |
| `effective_date` | date null | Effective Date. |
| `expiration_date` | date null | Expiration Date; on a main record `≥ effective_date` when both set. On an amendment it holds the proposed parent value and must be `≥` the parent's Effective Date (command check, `422 clm.errors.dateRangeInvalid`); it is not compared with the amendment's own Effective Date. |
| `notice_period_value` | int null | 0 to 3650. Requires the unit. |
| `notice_period_unit` | varchar(10) null | `days` \| `weeks` \| `months`. |
| `termination_date` | date null | On a main record only. Set only when a `termination` amendment is applied (spec 2): its Effective Date becomes the parent's termination date. A signed termination amendment still waiting for its Effective Date is the pending termination; the parent's column stays empty until then. |
| `closure_reason` | text null | Optional, set by the close action (spec 2). Encrypted. |
| `cancel_reason` | varchar(30) null | On an amendment cancelled by the system: `parent_not_accepting` (A36, spec 2 B16). Null for a user `cancel`. |
| `parent_record_id` | uuid null | Same-module FK to `clm_records` (`mapToPk`, no cascade). Set only on amendments (A36); later also on hierarchy children. |
| `relation_type` | varchar(20) null | `amendment`; null for a main record. Later `child` for hierarchies. Immutable after create. |
| `amendment_kind` | varchar(20) null | `change` \| `termination` \| `extension`; set exactly when `relation_type = 'amendment'`. Immutable. |
| `voided_at`, `voided_by_user_id`, `void_reason` | timestamptz, uuid, text; all null or all set | Set only on an `applied` amendment voided by `clm.amendment.void` (A36, spec 2 B18). `void_reason` encrypted, ≤ 2,000 characters. The state stays `applied`. |
| `in_amendment` | boolean default false | On a main record: at least one amendment of it is open (not `applied`, `cancelled` or deleted). Never overrides `state`. Written only by amendment commands and record delete, which recompute it from the remaining open amendments. |
| `applied_at` | timestamptz null | On an amendment: when its changes reached the parent. |
| `applied_changes` | jsonb null | On an applied amendment: `{ [field]: { from, to } }` for every amendable field it wrote to the parent (for a termination, `termination_date`); for `value`, `from` and `to` are `MoneySnapshot`s (`snapshotMoney`) or `null`. Written once by `clm.amendment.apply`, never changed. Encrypted. Read by the Amendments tab, because after apply the parent's values equal the amendment's and the difference can no longer be derived. |
| `source` | varchar(20) | `manual` \| `import` \| `copy` \| `amendment`. |
| `needs_review` | boolean default false | True for imports and copies until the metadata is saved once. |
| `created_by_user_id` | uuid | |
| `updated_at` | timestamptz | `onCreate` + `onUpdate`, returned as `updatedAt`. |

Indexes: unique `clm_records_number_uq (organization_id, tenant_id, record_number)`; `(organization_id, tenant_id, record_sequence)`; `(organization_id, tenant_id, deleted_at)`; partial `(organization_id, tenant_id, updated_at) where deleted_at is null`; `(organization_id, tenant_id, state)`; `(organization_id, tenant_id, record_type_id)`; partial `(organization_id, tenant_id, state, effective_date) where deleted_at is null` and partial `(organization_id, tenant_id, state, expiration_date) where deleted_at is null` (list date filters and the spec 2 date job); partial `(organization_id, tenant_id, termination_date) where termination_date is not null and deleted_at is null`; `(organization_id, tenant_id, our_legal_entity_id)`; `(company_id)`, `(person_id)`, `(deal_id)`, `(owner_user_id)`; `(parent_record_id)`; the three open-amendment rules of A36 as partial unique indexes on `(parent_record_id)`, all `where relation_type = 'amendment' and deleted_at is null and …`: `clm_records_open_change_uq` (`… and amendment_kind in ('change', 'extension') and state not in ('applied', 'cancelled')`), `clm_records_open_termination_uq` (`… and amendment_kind = 'termination' and state not in ('applied', 'cancelled')`) and `clm_records_open_unsigned_uq` (`… and state in ('draft', 'in_review', 'in_signature')`); partial `(organization_id, tenant_id, relation_type) where deleted_at is null`. The remaining list filters and sorts (`source`, `currency`, value range, `needsReview`, `inAmendment`, `createdAt`, `valueAmount`, `stateChangedAt`) run on the organization-scoped rows without a dedicated index, which is acceptable at contract volumes (thousands of records per organization).

Check constraints (all named `clm_records_*_chk`): `state in (…ten codes…)`; `state <> 'applied' or relation_type = 'amendment'`; `relation_type is null or state not in ('active', 'expired', 'terminated', 'closed')` (amendments never run, expire, terminate or close); `relation_type is not null or (applied_at is null and applied_changes is null and cancel_reason is null)`; `relation_type is null or relation_type = 'amendment'` (widened later); `(relation_type is null) = (parent_record_id is null)`; `(amendment_kind is not null) = (coalesce(relation_type, '') = 'amendment')`; `amendment_kind is null or amendment_kind in ('change', 'termination', 'extension')`; `(voided_at is null) = (void_reason is null) and (voided_at is null) = (voided_by_user_id is null)`; `voided_at is null or (relation_type = 'amendment' and state = 'applied')`; `amendment_kind is distinct from 'extension' or state <> 'in_signature'` (an extension is never sent for signature); `relation_type is null or not in_amendment`; `cancel_reason is null or (state = 'cancelled' and cancel_reason in ('parent_not_accepting'))`; `source in (…)`; `notice_period_unit in (…)`; `(value_amount is null) = (value_currency_code is null) and (value_amount is null) = (value_currency_decimal_places is null)`; `value_amount is null or value_amount >= 0`; `relation_type is not null or expiration_date is null or effective_date is null or expiration_date >= effective_date` (main records only; amendments are checked against the parent in the command); `termination_date is null or (relation_type is null and state in ('terminated', 'closed'))` (set only when a termination amendment is applied); `closure_reason is null or state = 'closed'`.

### ContractRecordCounterparty (`clm_record_counterparties`, entity id `clm:contract_record_counterparty`), written only by record commands

The display snapshot of the linked CRM records' names (A16). It is a separate entity so that search on a name can be gated by the CRM feature for that kind (spec 3): the search tokens of `clm:contract_record` can be matched by every `clm.view` holder, and the token search cannot restrict an entity's fields per caller. Not user-editable on its own: it changes only inside a record command, under the record's optimistic lock, so it has no lock of its own.

| Column | Type | Notes |
|--------|------|-------|
| `record_id` | uuid | Same-module FK to `clm_records` (`mapToPk`, no cascade). |
| `kind` | varchar(10) | `company` \| `person` \| `deal`. |
| `company_name`, `person_name`, `deal_title` | text null | Encrypted. Exactly the column matching `kind` is set: the company's or person's display name, or the deal's title, read through `queryEngine` at the last record save. One column per kind, so a token lookup can name only the fields of the kinds a caller may see (spec 3); plain text columns, because the search token builder indexes only string and string-array values (`collectTextValues` in `packages/core/src/modules/query_index/lib/search-tokens.ts`). |
| `updated_at` | timestamptz | `onCreate` + `onUpdate`. |

Plus `id`, `organization_id`, `tenant_id`, `created_at`, `deleted_at`. Indexes: unique `clm_record_counterparties_kind_uq (record_id, kind) where deleted_at is null`; `(organization_id, tenant_id, record_id)`. Checks (`clm_record_counterparties_*_chk`): `kind in ('company','person','deal')`; the name column of the row's kind is not null and the other two are null. A row exists exactly while the record links that kind; unlinking soft-deletes it.

### ContractRecordSequence (`clm_record_sequences`), written only by `lib/record-number.ts`

| Column | Type | Notes |
|--------|------|-------|
| `id` | uuid | `gen_random_uuid()` on insert. |
| `next_number` | int | Next number to hand out. |
| `created_at`, `updated_at` | timestamptz | |

Unique `clm_record_sequences_scope_uq (tenant_id, organization_id)`, no `deleted_at`. Rows are created lazily by the claiming statement (A14), run with `em.getConnection().execute` outside the create transaction:

```sql
insert into clm_record_sequences (id, organization_id, tenant_id, next_number, created_at, updated_at)
values (gen_random_uuid(), ?, ?, 2, now(), now())
on conflict (tenant_id, organization_id)
do update set next_number = clm_record_sequences.next_number + 1, updated_at = now()
returning next_number - 1 as sequence
```

The first claim of an organization returns 1. No API, not user-editable; the generated entity id `clm:contract_record_sequence` is not used by any route, index or search config.

### ContractRecordType (`clm_record_types`, entity id `clm:contract_record_type`), user-editable, optimistic lock ON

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

### ContractDocument (`clm_documents`, entity id `clm:contract_document`), written only by commands on the parent record

Behaviour in spec 2; created here so that spec ships no migration.

| Column | Type | Notes |
|--------|------|-------|
| `record_id` | uuid | Same-module FK to `clm_records`. |
| `title` | text | Encrypted. Defaults to the first file name without extension. |
| `kind` | varchar(20) | `contract` \| `schedule` \| `supporting` \| `other`. On an amendment record (A36) the primary `contract` document is the Amending Agreement or the Termination Letter; there is no separate amendment document kind. |
| `in_signature_package` | boolean default false | Part of the Signature Package (Contract Package) vs other Documents. |
| `is_primary` | boolean default false | The main contract document; exactly one per record. |
| `package_order` | int null | Position in the Signature Package; set only for package documents. |
| `signature_status` | varchar(20) default `not_signed` | `not_signed` \| `signed`. Later e-signature adds `sent`, `declined` additively. |
| `signed_on` | date null | Business date of signature. |
| `current_version_id` | uuid null | Latest live, non-voided version. Same-module reference without a database FK constraint (avoids a cycle with versions). Commands keep it pointing at a live version; readers that find it pointing at a deleted, voided or missing version fall back to the highest live, non-voided `version_number`. |
| `created_by_user_id` | uuid | |
| `updated_at` | timestamptz | |

Exempt from its own optimistic lock (sub-resource guarded by its parent aggregate, `packages/core/AGENTS.md` → Database Entities): every user write goes through a record command that checks the record's `updatedAt` and bumps it. Indexes: `(record_id, deleted_at)`; partial unique `clm_documents_primary_uq (record_id) where is_primary and deleted_at is null`; `(record_id, in_signature_package, package_order)`; unique `clm_documents_id_record_uq (id, record_id)` (target of the versions' composite FK). Check constraints: `kind in (…)`; `signature_status in (…)`; `not is_primary or (kind = 'contract' and in_signature_package)`; `package_order is null or in_signature_package`; `signed_on is null or signature_status = 'signed'`.

### ContractDocumentVersion (`clm_document_versions`, entity id `clm:contract_document_version`), immutable once written

| Column | Type | Notes |
|--------|------|-------|
| `document_id` | uuid | Same-module FK to `clm_documents`. |
| `record_id` | uuid | Same-module FK to `clm_records`, denormalized for scoping, the attachment resolver and search mapping. A composite FK `(document_id, record_id)` → `clm_documents (id, record_id)` guarantees it equals the document's record. |
| `version_number` | int | 1..n per document, never reused: the next number is `max + 1` over all versions of the document, deleted ones included, computed with the document row locked. |
| `attachment_id` | uuid | `attachments:attachment` in the private partition, owner `clm:contract_record` / `record_id`. Two versions of one document may reference the same attachment (a signed copy picked from an existing version, spec 2). |
| `file_name` | text | Encrypted. Snapshot of the stored name. |
| `mime_type` | varchar(150) | |
| `file_size` | bigint | |
| `note` | text null | Encrypted, ≤ 2,000 characters, e.g. "sent to counterparty", "returned with redlines". |
| `origin` | varchar(20) | `upload` \| `import` \| `signed_copy` \| `correction` (the replacement written by a document correction, spec 2 B19); later `generated`. |
| `is_signed_copy` | boolean default false | The executed copy of this document. |
| `signature_snapshot` | jsonb null | Set with `is_signed_copy` (A33): `{ ourLegalEntity: { legalName, legalForm, registrationNumber, taxId, address: { street, city, postalCode, country }, contactEmail } \| null, counterparty: { companyName, personName }, signedOn }`. Fixed shape, zod-validated, fields nullable for legacy imports. Encrypted. |
| `text_status` | varchar(20) default `pending` | `pending` \| `ready` \| `unavailable` \| `failed`. |
| `text_status_reason` | varchar(50) null | One of the attachments skip reasons (`unsupported_type`, `no_text_layer_ocr_disabled`, `too_large`, `encrypted_pdf`, from `packages/core/src/modules/attachments/lib/documentStructure/types.ts`) or a contracts reason: `timeout`, `extraction_unavailable`, `extraction_failed`, `not_readable` (the attachment is gone or not readable by the worker's principal), `truncated`. |
| `search_text` | text null | Extracted text, ≤ 500,000 chars. Encrypted. Excluded from every API response. Mapped as a lazy property (`lazy: true`) and left out of every list projection, so it is loaded and decrypted only by the spec 3 sync command and the search indexer, never by version or document reads. |
| `text_requested_at` | timestamptz null | When extraction was last requested (upload or retry, spec 3). Drives the "pending for more than 10 minutes" retry rule. |
| `text_synced_at` | timestamptz null | |
| `uploaded_by_user_id` | uuid | Also the text worker's actor (spec 3). |
| `voided_at`, `voided_by_user_id`, `void_reason` | timestamptz, uuid, text; all null or all set | Set only by a document correction (spec 2 B19) on the wrong version it replaces. `void_reason` encrypted, ≤ 2,000 characters. A voided version stays listed and downloadable for `clm.view` holders. |
| `replaced_by_version_id` | uuid null | On a voided version: the version that replaced it. Same-module reference without a database FK (as `current_version_id`). |

Immutability: the file, metadata, origin and signature columns never change after insert. The text columns are derived data written only by the spec 3 sync command, the void columns are written only by the document correction and its undo, and `deleted_at` follows the parent document or record on delete and undo. No optimistic lock (no user edits; the correction runs under the record's lock). Indexes: unique `clm_versions_number_uq (document_id, version_number)` over all rows, deleted ones included; partial unique `clm_versions_signed_copy_uq (document_id) where is_signed_copy and deleted_at is null and voided_at is null`; `(record_id, deleted_at)`; `(attachment_id)`. The text worker is driven by queue jobs keyed by version id, so no text-status index is needed. Check constraints: `origin in (…)`; `text_status in (…)`; `origin <> 'signed_copy' or is_signed_copy`; `(voided_at is null) = (void_reason is null) and (voided_at is null) = (voided_by_user_id is null)`; `replaced_by_version_id is null or voided_at is not null`.

### LegalEntity (`clm_legal_entities`, entity id `clm:legal_entity`), user-editable, optimistic lock ON

The table name carries the module prefix, so it cannot collide with a shared `legal_entities` table if one is introduced in `directory` later (A29).

| Column | Type | Notes |
|--------|------|-------|
| `legal_name` | text | Required, 1–300. Full registered name. Plaintext (business identity, needed for sort and search on the settings list). |
| `legal_form` | varchar(100) null | Free text, e.g. `sp. z o.o.`, `Ltd`, `GmbH`. |
| `registration_number` | text null | Company register number, stored normalized (see below). Encrypted (for a sole trader it identifies a person). |
| `registration_number_hash` | text null | Keyed hash of the stored registration number (`hashField`, `requireKeyedHash: true`), for exact search. |
| `tax_id` | text null | Tax or VAT id, stored normalized (see below). Encrypted (a sole trader's tax id is personal data). |
| `tax_id_hash` | text null | Keyed hash of the stored tax id (`hashField`, `requireKeyedHash: true`), for exact search. |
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

Identifier normalization (`lib/legal-entity-identifiers.ts`, one function used by the validators and by search): trim, uppercase, remove spaces, hyphens, dots and slashes. Both identifiers are stored in that form, so the hash the encryption service computes from the stored value equals the hash of a normalized search term.

`legal_name`, `legal_form`, city, postal code and country stay plaintext: they are the public identity of a registered company and are needed to sort and search the settings list. The identifiers and street, which for a sole trader identify a person, are encrypted like the equivalent `customers` company fields.

Entering `in_signature` and recording a signature (spec 2) require `legal_name` and `address_country`; other fields are optional because registration and tax identifiers differ by jurisdiction.

### Money

The series has one monetary value, the contract value (A37). It uses the platform money types from `@open-mercato/shared/lib/money` in every layer:

| Layer | Shape | Where |
|-------|-------|-------|
| Entity | `MoneyColumns` embed `value` on `ContractRecord`: `@Embedded(() => MoneyColumns, { prefix: 'value_', nullable: true })`, generating `value_amount numeric`, `value_currency_code text`, `value_currency_decimal_places int` | `data/entities.ts` |
| Domain code | `Money`, converted at the command boundary with `moneyToColumns` / `moneyFromColumns`; currencies only from `resolveCurrency` / `resolveMoney`, never built by hand | `commands/records.ts`, `commands/amendments.ts` (spec 2) |
| Request and response payloads | `MoneyInput` `{ amount, currencyCode }`: `moneyInputSchema` in `data/validators.ts`, read with `resolveMoney`, written with `serializeMoney` | `POST` / `PUT` / `GET /api/clm/records` |
| Trusted JSON state | `MoneySnapshot` (`snapshotMoney` / `restoreMoney`): the `value` entry of `applied_changes` and the command undo snapshots | `clm_records.applied_changes`, audit log |

No entity in the repository embeds `MoneyColumns` yet (only tests and docs), so implementation step 2 adds a round-trip test of the nullable embed (all three columns null ↔ `value: null`, and a stored value restored exactly) and step 7 tests the `currency` filter, the `valueMin` / `valueMax` range and the `valueAmount` sort on `value_amount` through the query engine.

Event payloads carry no monetary values. Comparing an amendment's proposed value with the parent's uses `moneyEquals` on two `Money` values, which is `false` for different currencies, so a currency change counts as a change. Stored values keep the precision they were written with; a value read back is never re-resolved from the current currency settings.

### Encryption (`encryption.ts`)

`export const defaultEncryptionMaps: ModuleEncryptionMap[]` (type from `@open-mercato/shared/modules/encryption`): `clm:contract_record` → `title`, `description`, `closure_reason`, `applied_changes`, `void_reason`; `clm:contract_record_counterparty` → `company_name`, `person_name`, `deal_title`; `clm:contract_document` → `title`; `clm:contract_document_version` → `file_name`, `note`, `signature_snapshot`, `search_text`, `void_reason`; `clm:legal_entity` → `contact_email`, `address_street`, `tax_id` (`hashField: 'tax_id_hash'`, `requireKeyedHash: true`), `registration_number` (`hashField: 'registration_number_hash'`, `requireKeyedHash: true`), as `customers` declares `primary_email` (`packages/core/src/modules/customers/encryption.ts`). `clm:contract_record_type` holds configuration only and is not encrypted. The stored file name in `attachments.file_name` stays plaintext (the attachments map does not cover it), so encrypting `clm_document_versions.file_name` protects the contracts copy only (spec 2 risk register). Reads use `findWithDecryption` / `findOneWithDecryption` with tenant and organization in the `where` (see Commands). List routes trim large detail-only columns with the `list.fields` function form: the records grid drops `description`; version lists never select `search_text`. The first migration includes `buildEncryptionMapBackfillSql` for each map with an empty `down()` (`packages/shared/src/lib/encryption/migration-backfill.ts`). Title sorting is not offered because ciphertext order is meaningless when encryption is on; `record_number` sort covers "find by number".

### Room for later slices (not specified here)

| Later need | How it fits without a rebuild |
|------------|------------------------------|
| Per-type configuration | Keyed by `record_type_id`: field sets through custom-field fieldsets (A13, additive `custom_fieldset_code` on types), document templates (`clm_templates.record_type_id`), process flow (per-type transition tables replacing the single table in `lib/process-flow.ts`, same call sites), workflows and tasks, default team, document placeholders and folders, notifications, allowed child record types, amendment field rules. |
| Field editability per state | Per-type configuration consulted by `clm.record.update` in place of the fixed rules of A9. |
| Bulk data correction | Not in the MVP. A bulk action on the records list (`DataTable` bulk action with a progress job, `packages/core/src/modules/progress/AGENTS.md`) collects one reason and the fields to set, then runs `clm.record.correct` once per selected record with that shared reason and the `updatedAt` each row had when selected; each record gets its own audit entry and undo, and rows that conflict or fail validation are reported per record. The command already takes one record, a partial field set and a reason, with no UI state (A39). |
| Hierarchies (framework → child → sub-child) | The existing `parent_record_id` with a new `relation_type = 'child'` (widening the check constraint); tree view on the record; per-type defaults copied from the parent at create. Amendments and children stay separate relation types. |
| Amendment field rules per type | The fixed amendable field list (A36) becomes per-record-type configuration; the apply step reads it instead of the constant. An extension agreed by both parties is a `change` amendment of `expiration_date`; the unilateral use of an extension option is the `extension` kind. |
| Contract Request | Not in the MVP. An early state of the same record (for example `requested`, added before `draft` with a request form and an owner queue), so a request becomes the record and keeps its data, attachments and history; rejected requests end in `cancelled`. Reports separate requests from records by state. |
| Flags | On Hold, Soon to Expire as additive boolean or derived fields that never override the Contract State, like `in_amendment` (A36). |
| Auto-renewal | Not in the MVP. Additive renewal columns (period, max renewals, opt-out deadline) and a branch in the date job that extends `expiration_date`. |
| Team | `clm_record_members` (`record_id`, `user_id`, role such as backup owner, member with view or edit rights), consulted by a per-record visibility check. |
| Tasks independent of the state machine | `clm_tasks` keyed by `record_id`, carrying `started_at` and `completed_at` from their first release so cycle-time reports work from day one; their audit entries use the A38 stamp; the state machine is untouched; later per-type guards can require tasks to be done before a transition. |
| Approvals | Independent, parallel approval flows on a generic subject, so several can run on one record at the same time. `clm_approval_flows` keyed by `record_id` (the anchor and scope of every flow) with `subject_type` (`record` for the contract record as a whole, `document_version` for a version of the contract package, `document` for internal documentation outside the package, `delegation` for work delegated on the record, `other` for any other aspect of the process) and a nullable `subject_id`; its own steps and decisions in `clm_approval_steps`, plus a snapshot of the data each flow relied on (for example value and currency). A link to a document version is one subject type among others. Rules decide when a change to the subject (a new version, a change of value) starts a new round; one approver's denial does not reset other flows or cancel earlier approvals; per-type guards can require given flows to be approved before a transition. A Data Correction (A39) or a document correction (spec 2 B19) does not invalidate approvals unless the approvals spec defines such a rule. Open: how value thresholds compare contracts in different currencies (A37). Extension points the MVP leaves: every record, document and version has a stable id under one record id; `clm.record.*`, `clm.document.*` and `clm.amendment.*` events carry ids and scope for flows to react to; the audit log already stores a context per entry; no table, constraint, event or feature in this series ties approvals to document versions or assumes a single flow per record. |
| Templates and editor | `clm_templates` per record type; generated document versions with `origin = 'generated'` on `clm_document_versions`. |
| E-signature | Provider package per integration rules; `clm_signature_envelopes` keyed by `record_id`, carrying the Signature Package in `package_order`; document `signature_status` gains `sent` and `declined`; the executed file lands through the existing sign command. |
| Negotiation baselines | Nullable pointer on `clm_documents` (`negotiation_baseline_version_id`) to an existing version; comparisons read versions. Which versions were approved comes from approval flows whose subject is that version, not from a pointer. |
| Closure form | Additive closure fields or a checklist consulted by the close action. |
| Purchase contracts | Additive `direction` column (default `sales`) plus filters; record types per direction. |
| Multi-party contracts | `clm_parties` table; current columns remain the primary parties on each side. |
| Organization timezone | A setting consulted by the date job and date validation in place of UTC (A20). |
| Shared legal entities | Promote `clm_legal_entities` to `directory` master data: data move, re-pointed reads, the deprecated `/api/clm/legal-entities` route bridged for one minor version (A29). |
| Per-record visibility | Search `filterResults` hook, list filter and a resolver check based on the team table. |

## API Contracts

Every route exports `openApi` (module `api/openapi.ts` via `createCrudOpenApiFactory`) and declares per-method `metadata` with `requireAuth` and `requireFeatures`. Inputs are validated with zod schemas in `data/validators.ts`; types derive with `z.infer`. Custom write routes call `runRouteMutationGuards` (`@open-mercato/shared/lib/crud/route-mutation-guard`) before the mutation, return `result.response` when it is not ok, merge `result.modifiedPayload`, and call `await result.runAfterSuccess(id)` after commit. Writes that change an existing record, type or entity require the optimistic-lock header with that row's `updatedAt` (`buildOptimisticLockHeader`) and answer `409 optimistic_lock_conflict` when stale. Errors use translated keys under `clm.errors.*`.

### `GET /api/clm/records` (`clm.view`)

`makeCrudRoute` with `list.entityId: 'clm:contract_record'` and `indexer: { entityType: 'clm:contract_record' }`.

Query: `page`, `pageSize` (≤ 100), `ids`, `id`, `recordNumber` (exact), `state` (comma list), `recordTypeId` (comma list), `ownerUserId`, `companyId`, `personId`, `dealId`, `ourLegalEntityId` (comma list), `source`, `currency` (filters on `value_currency_code`), `valueMin`, `valueMax` (decimal strings compared with `value_amount`; require `currency`, otherwise `400`, because amounts in different currencies are not comparable), `effectiveFrom`, `effectiveTo`, `expirationFrom`, `expirationTo`, `needsReview`, `relationType` (`main` default: main records only; `amendment`; `all`), `parentRecordId` (implies `relationType=amendment` unless given), `inAmendment`, `sortField` (`updatedAt` default, `createdAt`, `recordNumber` (sorts by `record_sequence`), `effectiveDate`, `expirationDate`, `valueAmount` (sorts by amount; meaningful together with the `currency` filter), `state`, `stateChangedAt`), `sortDir`. Spec 3 adds `search`.

Item: `id`, `recordNumber`, `title`, `description`, `recordTypeId`, `recordType` (`{ code, name, isActive }`), `state`, `stateChangedAt`, `companyId`, `personId`, `dealId`, `counterparty` (`{ companyName, personName, dealTitle }`, each name `null` unless the caller holds the matching `customers.*.view` feature, A16), `ourLegalEntityId`, `ourLegalEntity` (`{ legalName, legalForm, isActive }` from the live row, `null` when unset), `ownerUserId`, `ownerName`, `value` (`MoneyInput` `{ amount, currencyCode }` from `serializeMoney`, or `null`), `effectiveDate`, `expirationDate`, `noticePeriodValue`, `noticePeriodUnit`, `terminationDate`, `closureReason`, `cancelReason`, `source`, `needsReview`, `relationType`, `parentRecordId`, `parentRecordNumber` (amendments), `amendmentKind`, `inAmendment`, `appliedAt`, `appliedChanges` (detail only), `createdAt`, `updatedAt`. `ownerName`, record types and legal entities are resolved once per page in `hooks.afterList` (one query-engine lookup of `auth:user`, one scoped query each on `clm_record_types` and `clm_legal_entities`); the same hook loads the page's counterparty rows (one scoped `findWithDecryption` on `clm_record_counterparties`, only for the kinds the caller may see) and fills `counterparty`, leaving a name `null` when the caller may not see it, from the caller's features resolved once per request (one `rbacService` lookup, reused for every row). Spec 2 adds `stateSyncPending`, `signedOn`, `pendingTermination`, `applyFailed` and `deletable`. Detail reads reuse the route with `?id=`; the `list.fields` function form returns the full projection for `?id=` and drops `description` and `applied_changes` from grid pages.

### `POST /api/clm/records` (`clm.manage`)

Body: `title` (1–500), `recordTypeId` (uuid, required), `description?` (≤ 10,000), `companyId?`, `personId?`, `dealId?`, `ourLegalEntityId?` (uuid or `null`), `ownerUserId?`, `value?` (`moneyInputSchema`: `{ amount, currencyCode }` with the amount as a decimal string, or `null`), `effectiveDate?`, `expirationDate?`, `noticePeriodValue?`, `noticePeriodUnit?`. Response `201 { id, recordNumber, ourLegalEntityId, updatedAt }`.

- `recordTypeId` must be a non-deleted, active type of the caller's organization, otherwise `422` with field error `clm.errors.recordTypeInvalid` or `clm.errors.recordTypeInactive`.
- `ourLegalEntityId` omitted → the organization's default (or `null` when none exists). When supplied, it must be a non-deleted, active entity of the caller's organization, otherwise `422 clm.errors.legalEntityInvalid`.
- CRM link validation: each supplied id must resolve in the caller's tenant and organization through `queryEngine.query` on `customers:customer_entity` (with the expected `kind`) or `customers:customer_deal`, and the caller must hold `customers.companies.view`, `customers.people.view` or `customers.deals.view` respectively (wildcard-aware). Otherwise `422` with a field error that does not reveal whether the record exists. When the customers module is not registered, any link id yields `422 clm.errors.crmUnavailable`; records without links still save.
- `ownerUserId` per the owner validation rule (`422 clm.errors.ownerInvalid`).
- `value` is read with `await resolveMoney(container, { tenantId, organizationId }, input)`: an unknown, inactive or deleted currency, or a disabled `currencies` module, → `422 clm.errors.currencyInvalid`; an amount that does not fit the currency's minor units (`fitsCurrencyPrecision`) → `422 clm.errors.amountPrecision`; a negative amount → `422` (A37).
- This route creates main records only; amendments are created through `POST /api/clm/records/:id/amendments` (spec 2).

### `PUT /api/clm/records` (`clm.manage`)

Body: `id` + the create fields except `ownerUserId` (strict schema: `ownerUserId`, `state`, `terminationDate`, `closureReason`, `recordNumber`, `relationType`, `parentRecordId`, `amendmentKind` or `inAmendment` → 400). `409 clm.errors.recordReadOnly` in `cancelled`, and in `closed` and `applied` for any field except title and description; `409 clm.errors.amendmentRequired` for a changed amendable field and `409 clm.errors.effectiveDateLocked` for a changed Effective Date on a signed main record that is not `needs_review` (A9); `409 clm.errors.amendmentFieldLocked` for a changed counterparty, deal, legal entity or record type on an amendment, for a changed amendable field on a termination amendment, and for a changed amendable field other than the Expiration Date on an extension; `409 clm.errors.amendmentSigned` for a changed amendable field or Effective Date on a signed amendment; a changed `value` follows the create rule (`resolveMoney`), while an unchanged `value` whose currency has since been deactivated is kept as stored, not re-resolved (A37); a changed `recordTypeId` after signature on a reviewed record → `409 clm.errors.recordTypeLocked` (A10); a new type must be active; `422 clm.errors.dateRangeInvalid` when the Expiration Date is before the Effective Date on a main record, or, on an amendment, before the parent's Effective Date (the same rule applies on create). `ourLegalEntityId` may keep an entity that has since become inactive (A32); switching requires an active one. `CrudForm` sends `updatedAt`. Response `{ id, state, updatedAt }` (`state` may change through re-evaluation from spec 2).

### `DELETE /api/clm/records` (`clm.delete`)

Body: `id`. Any state (A15), except `409 clm.errors.appliedAmendmentNotDeletable` for an applied amendment and `409 clm.errors.recordHasAppliedAmendments` for a main record with an applied amendment, for every caller. Lock header required. Soft delete, undoable. Response `200 { ok: true }`.

### `POST /api/clm/records/:id/reassign-owner` (`clm.manage`)

Body: `ownerUserId` (uuid), `note?` (≤ 2,000). Lock header. `409 clm.errors.recordReadOnly` when `cancelled`; `422 clm.errors.ownerInvalid` or `clm.errors.ownerUnchanged`; `404` when the record is not in scope. Response `{ ownerUserId, ownerName, updatedAt }`.

### `POST /api/clm/records/:id/correct` (`clm.correct`)

Data Correction (A39). A dedicated action route, like `reassign-owner`, so a correction has its own feature gate, a mandatory reason and its own audit entry instead of widening `PUT`. Body: `changes` (strict partial object of the correctable fields, same names and formats as `PUT`: `title`, `description`, `recordTypeId`, `companyId`, `personId`, `dealId`, `ourLegalEntityId`, `value` (`MoneyInput` or `null`), `effectiveDate`, `expirationDate`, `noticePeriodValue`, `noticePeriodUnit`, `terminationDate`; unknown keys → 400) and `reason` (string, trimmed, 1 to 2,000 characters). Lock header with the record's `updatedAt` (`buildOptimisticLockHeader`). Command `clm.record.correct`. `403` without `clm.correct`; `404` when the record is not in scope; `409 clm.errors.correctionNotAllowed` on an unsigned or cancelled record; `409` on a stale lock; `422 clm.errors.correctionReasonRequired` for a missing or blank reason; `422 clm.errors.correctionNoChanges` when nothing differs; `422 clm.errors.correctionFieldNotAllowed` for a field the record does not allow (amendment terms, links and legal entity of an amendment, `terminationDate` where none applies); the field errors of create and update (`currencyInvalid`, `amountPrecision`, `dateRangeInvalid`, inactive record type or legal entity, CRM links); for `terminationDate`, `422 clm.errors.terminationDateInFuture`, `dateRangeInvalid` (before the Effective Date) or `terminationAfterExpiration`. Response `{ id, state, changedFields, updatedAt }`. Undoable through the standard undo route.

### `POST /api/clm/records/:id/copy` (`clm.manage`)

Body: `recordTypeId?` (override; required when the source's type is inactive or deleted, else `422 clm.errors.recordTypeInactive`). No lock header: the source is not written. `404` when the source is not in scope. Response `201 { id, recordNumber, ourLegalEntityId, legalEntityReplaced, updatedAt }`; `legalEntityReplaced` is true when the source's entity was inactive or deleted and A35 substituted the default or none.

### `GET /api/clm/record-types` (`clm.view`)

`makeCrudRoute` with `list.entityId: 'clm:contract_record_type'`, `indexer: { entityType: 'clm:contract_record_type' }`. Readable with `clm.view` because the record form, list filter and import page need it.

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

### `GET /api/clm/owners` (`clm.view`)

Feeds the owner pickers (create form, handover dialog). Returns active users of the caller's tenant with access to the organization who hold `clm.view` there (wildcard-aware), the users the owner validation rule accepts: `id`, `name`, `email`. Query: `search` (name or email, through the auth users query engine path), `ids`, `pageSize` (≤ 50). Resolved with one query-engine lookup of `auth:user` plus one batched feature check for the page, not one per user. Gated by `clm.view`, so no `auth.users.list` grant is needed; this follows `GET /api/warranty_claims/assignees` (`packages/core/src/modules/warranty_claims/setup.ts`, comment on cross-module read grants), which exists so a claim user does not get the tenant's whole user directory.

Record types, legal entities and owners sit beside records at `/api/clm/record-types`, `/api/clm/legal-entities` and `/api/clm/owners`. The static `import` segment (spec 3) under `/api/clm/records` takes precedence over the `[id]` segment; record ids are uuids, so no id can collide with it.

## Internationalization (i18n)

Keys under `clm.*` in `i18n/en.json` and every locale the app ships (currently `de`, `es`, `ko`, `pl`), checked with `yarn i18n:check-values`: page titles and navigation (`clm.nav.title` = "Contracts", `clm.config.nav.recordTypes`, `clm.config.nav.legalEntities`), record field labels and help (record number, record type, Effective Date, Expiration Date, owner), Contract State labels (`clm.state.draft|in_review|in_signature|awaiting_effective_date|active|expired|terminated|closed|cancelled`), source labels (`clm.source.manual|import|copy|amendment`), cancel reason labels (`clm.cancelReason.parent_not_accepting`), notice units, record type and legal entity field labels, default and inactive chips, handover dialog texts, copy dialog texts, confirmation texts, empty states (including "No legal entity configured" and "No active record type" with settings links), `clm.errors.*` (`recordReadOnly`, `recordTypeLocked`, `recordTypeInvalid`, `recordTypeInactive`, `recordTypeInUse`, `recordTypeCodeTaken`, `recordTypeCodeImmutable`, `ownerInvalid`, `ownerUnchanged`, `crmUnavailable`, `legalEntityInvalid`, `legalEntityInUse`, `legalEntityDefaultUnset`, `legalEntityDefaultInactive`, `legalEntityDefaultDelete`, `legalEntityDefaultConflict`, `currencyInvalid`, `amountPrecision`, `dateRangeInvalid`, `amendmentRequired`, `effectiveDateLocked`, `amendmentFieldLocked`, `amendmentSigned`, `amendmentNotCopyable`, `amendmentInProgress`, `correctionNotAllowed`, `correctionReasonRequired`, `correctionNoChanges`, `correctionFieldNotAllowed`, `terminationDateInFuture`, `terminationAfterExpiration`, `appliedAmendmentNotDeletable`, `recordHasAppliedAmendments`), the correction dialog (`clm.correction.action` "Correct data", `clm.correction.title`, `clm.correction.intro` "Fix data that was recorded wrongly. A new agreement needs an amendment.", `clm.correction.reasonLabel`, `clm.correction.reasonHelp` "Required. Shown in History.", `clm.correction.confirm`, `clm.correction.history` "Corrected: {reason}"), the `applied` state label, the "In amendment" chip, and the hidden counterparty labels (`clm.counterparty.hidden.company|person|deal`). Seeded record type names are stored as tenant data in English and renamed by admins. Country names come from `resolveCountryName`. Specs 2 to 4 add their keys under the same namespace. Server messages use `resolveTranslations()`, client code `useT()`. Internal-only errors are prefixed `[internal]`.

## UI/UX

All pages use `Page`, `DataTable`, `CrudForm`, `apiCall`/`apiCallOrThrow`, and shared primitives. Contract State uses `StatusBadge` with semantic status tokens: `draft`, `closed`, `cancelled` and `expired` neutral; `in_review` and `awaiting_effective_date` info; `in_signature` warning; `active` success; `terminated` error. Record type and legal entity `active` success, `inactive` neutral. No hard-coded colors, no arbitrary sizes, lucide icons in page bodies, `aria-label` on icon-only buttons, every dialog submits on `Cmd/Ctrl+Enter` and cancels on `Escape`.

### Records list (`/backend/clm/records`)

`DataTable` with `entityId="clm:contract_record"` and table id `clm.records.list` (so other modules can inject columns, filters and row actions). Main records only (amendments appear inside their parent, spec 2). Columns: record number, title, record type, state (with an "In amendment" chip when `inAmendment`), counterparty, our legal entity (with an "inactive" chip when applicable), value with currency, effective date, expiration date, owner, updated. Filters: state, record type, owner, company, deal, our legal entity, currency with value range, effective and expiration date ranges, needs review. Toolbar: "New contract". Row actions: open; delete (`clm.delete`, `useConfirmDialog` naming the state). Empty state with a New contract action. Writes outside `CrudForm` go through `useGuardedMutation(...).runMutation(...)` with the row's `updatedAt` lock header and `surfaceRecordConflict`.

### Create (`/backend/clm/records/create`)

`CrudForm` with groups "Record" (record type select listing active types in `sort_order`, title, description), "Parties" (our legal entity select listing active entities with the default preselected; company, person and deal pickers fed by the customers list APIs; choosing a deal prefills company and person per A16), "Commercial terms" (value as one money field: amount input plus a currency picker fed by the currencies API, sent as `MoneyInput`; Effective Date, Expiration Date, notice period; the money field is hidden with a note when the `currencies` module is disabled), "Ownership" (owner picker fed by `GET /api/clm/owners`, default current user). When no legal entity exists, the select is replaced by an `Alert` linking to the settings page for users with `clm.settings.manage`, and a plain explanation for others; the record still saves. When no active record type exists, the form shows an `Alert` with the same split and cannot be submitted. Query parameters `companyId`, `personId`, `dealId` prefill links (used by spec 4).

### Detail (`/backend/clm/records/[id]`): the record workspace

Header: record number and title, record type, `StatusBadge` for the Contract State, owner, and actions: History (`VersionHistoryAction` opening `VersionHistoryPanel`, `resourceKind: 'clm.contract_record'`, `includeRelated: true`) and delete. The body is a tabbed workspace; this spec ships two tabs and spec 2 adds Contract Package and Documents, the header state actions, "Hand over" and "Copy":

- **Details**: `CrudForm` in edit mode (`initialValues.updatedAt`) with the A9 rules: in `cancelled` every field renders read-only in `DetailFieldsSection`; in `closed` and `applied` only title and description stay editable. Owner is shown read-only (changed through "Hand over"). The record type select is read-only after signature unless the record still needs review (A10). A record whose legal entity or record type is inactive shows a warning under the field. Linked CRM records render as links, using the snapshot name when the record is not visible to the caller; a name the caller may not see (A16) renders as "Linked company", "Linked person" or "Linked deal" without the name. On a signed record a caller holding `clm.correct` sees a "Correct data" action. It opens `RecordCorrectionDialog`: the fields A39 allows for this record, prefilled with the current values and using the same inputs as the form (money input, date pickers, record type, legal entity and CRM pickers), the intro text separating corrections from amendments, and a mandatory reason (`Cmd/Ctrl+Enter` submits, `Escape` cancels). It sends only the changed fields through `useGuardedMutation(...).runMutation(...)` with `withScopedApiRequestHeaders(buildOptimisticLockHeader(record.updatedAt), …)`, surfaces a conflict with `surfaceRecordConflict(err, t)`, maps field errors back onto the inputs, and reloads the record (state badge included) on success. The History entry shows the reason and each changed field.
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

`page.meta.ts` for `/backend/clm/records` with `requireAuth`, `requireFeatures: ['clm.view']` and a sidebar entry in the customers group (`pageGroup: 'Customers'`, `pageGroupKey: 'customers.nav.group'`, as in `packages/core/src/modules/customers/backend/customers/deals/page.meta.ts`), label `clm.nav.title` ("Contracts"). Both settings pages appear under Settings → Module Configs.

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

One new environment variable, `OM_ENABLE_CLM` (boolean, default `false`), read in `apps/mercato/src/modules.ts` and the template's `modules.ts` to enable the module (A2), and documented as a commented line in `apps/mercato/.env.example` and `packages/create-app/template/.env.example`, as `OM_ENABLE_MARKETING_AUTOMATION` is. Like every module entry, it must be set before `yarn generate` and the build, because the generated registries list only enabled modules.

## Migration & Compatibility

- New package and module, disabled by default (A2); additive, env-gated registration in `apps/mercato/src/modules.ts`, `apps/mercato/package.json`, both `.env.example` files and the create-app template (`yarn template:sync:fix`, per the `create-app` Template Sync Checklist).
- One module migration creating `clm_records`, `clm_record_counterparties`, `clm_record_sequences`, `clm_record_types`, `clm_documents`, `clm_document_versions` and `clm_legal_entities` with `.snapshot-open-mercato.json` and the encryption backfill. Specs 2 to 4 add no migration. No change to any existing table, route, event, DI name, ACL feature, widget spot or generated contract.
- New contract surfaces that become FROZEN/STABLE on release: module id, entity ids, event ids, ACL features, API routes, table ids (and, from specs 2 to 4, queue names, scheduler registration ids and widget id).
- ACL: `setup.ts` grants `admin: ['clm.*']` (admins already hold `currencies.*`), `employee: ['clm.view', 'clm.manage', 'clm.sign', 'currencies.view']`. `currencies.view` is a declared cross-module read grant (a `currencyPickerFeatures` constant with a comment), needed because the contract value's currency picker calls `GET /api/currencies/currencies`, which requires `currencies.view` (`packages/core/src/modules/currencies/api/currencies/route.ts`), while the currencies module grants it only to admins. This follows `connectedIntakeFeatures` in `packages/core/src/modules/warranty_claims/setup.ts`. No `auth.*` grant is added: owner pickers use `GET /api/clm/owners`. Deleting, corrections (`clm.correct`: data corrections, voiding applied amendments, document corrections) and managing settings stay admin-only by default. Existing tenants get the grants through `yarn mercato auth sync-role-acls`.
- `seedDefaults` and `onOrganizationCreated` seed the default record types (`nda` NDA, `msa` Master Service Agreement, `sales_contract` Sales Contract, `other` Other) so every organization can create records. A code is seeded only when the organization has no row with that code at all, deleted ones included, so a type an admin deleted is never brought back by a re-run; the insert uses `on conflict do nothing` against the partial unique index only to survive concurrent seeding. No legal entities are seeded: they are real company data that only the organization can enter. No `seedExamples`.
- Enabling the module on an existing installation: `seedDefaults` does not re-run when a module is enabled, so existing organizations would have no record types (the create form is then blocked) and no date-job schedule (spec 2). The module README and `UPGRADE_NOTES.md` entry for the release document the two commands to run after enabling it: `yarn mercato auth sync-role-acls` and `yarn mercato seed:defaults --module clm` (an existing CLI command, `packages/cli/src/mercato.ts`). Both are idempotent.

## Implementation Plan

Each step ends with the app building and the listed tests passing. Each implementing PR reports, in its description, the SQL statement count of every list, detail and write route it adds or changes (a `pg_stat_statements` delta or the ORM query log), per the request-path gate in `.ai/skills/om-code-review/SKILL.md`.

1. Scaffold `packages/clm` (package.json, build, jest, tsconfig) after `packages/documents`; module `index.ts` (with `requires`), `acl.ts` (six features), `setup.ts` (grants including the `currencies.view` read grant, record type seed), `events.ts` (all events of the series); register in `apps/mercato` and the create-app template behind `OM_ENABLE_CLM`, plus both `.env.example` lines. The package build compiles both `.ts` and `.tsx` into `dist/`, and the `package.json` export map covers the deepest generated page and widget import paths (lesson `workspace-packages-with-backend-pages-must-build-and`). Test: `yarn generate`, `yarn build:app`, module loads, seed is idempotent and does not recreate a deleted type.
2. Entities for all seven tables with `@Check` / `@Index` decorators and named constraints, validators, `encryption.ts`, migration with snapshot and encryption backfill. `clm_record_counterparties` is written only inside record commands (A16) and needs no lock of its own. Add a clm-local guard test `packages/clm/src/modules/clm/__tests__/optimistic-lock-editable-entities.test.ts` asserting `updated_at` on the classes `ContractRecord`, `ContractRecordType` and `LegalEntity` (the core guard only reads `packages/core/src/modules/*`). Test: validator unit tests (including identifier normalization); the `MoneyColumns` round-trip test (Data Models → Money); the generated entity ids match A3; `yarn db:generate` reports no changes.
3. `lib/record-number.ts` with the counter claim outside the create transaction. Test: unit tests for format and padding; a concurrency test creating records in parallel yields unique, increasing numbers per organization and independent series per organization; a create that fails after claiming leaves a gap and no duplicate.
4. Record type commands and `GET/POST/PUT/DELETE /api/clm/record-types`. Test: command unit tests (code immutable, duplicate code, delete in use, undo with a taken code); TC-CLM-007.
5. Legal entity commands with the default invariant, scope lock and undo; `GET/POST/PUT/DELETE /api/clm/legal-entities`. Test: command unit tests (first-is-default, promote/demote, unset, deactivate default, delete in use, delete default, concurrent promotion, undo restores the demoted default); TC-CLM-004.
6. Record commands `create`, `update`, `reassign_owner`, `correct`, `copy`, `delete` with undo; default legal entity; owner validation; CRM link validation and counterparty row refresh via `queryEngine`; soft-optional customers. Test: command unit tests incl. undo, the read-only states (seeded rows in `closed` and `cancelled`), the A9 locks (amendable fields and Effective Date on a seeded signed main record, frozen fields on a seeded signed amendment, read-only fields on a termination amendment), and the customers-absent path in `module-decoupling.test.ts`; TC-CLM-005, TC-CLM-009, TC-CLM-010.
7. `GET/POST/PUT/DELETE /api/clm/records`, reassign-owner, correct, copy and owners routes with filters and sorting, `openApi`, owner, type and legal entity lookups, counterparty name visibility; the correction dialog on the Details tab. Test: the money filter and sort through the query engine; command unit tests for the correction on seeded signed records (each correctable field, reason required, unsigned and cancelled records refused, amendment field limits, termination date rules, no-change input, state re-evaluation, undo); command unit tests for the delete exceptions on seeded applied amendments; TC-CLM-001, TC-CLM-002, TC-CLM-025 (TC-CLM-026 in spec 2).
8. Records list, create and workspace detail (Details, History); record types and legal entities settings pages; navigation; i18n in all locales. Test: TC-CLM-003, TC-CLM-006, TC-CLM-008.

### File manifest (main files)

| File | Action |
|------|--------|
| `packages/clm/**` | Create (package and module) |
| `apps/mercato/src/modules.ts`, `apps/mercato/package.json`, `apps/mercato/.env.example` | Modify (env-gated entry, dependency, commented `OM_ENABLE_CLM` line) |
| `packages/create-app/template/src/modules.ts`, `packages/create-app/template/.env.example` and template package manifest | Modify (template sync) |
| `UPGRADE_NOTES.md` | Modify (commands to run after enabling the module) |
| `packages/core/src/__tests__/module-decoupling.test.ts` | Modify (`clm` without customers) |
| `packages/clm/src/modules/clm/__tests__/optimistic-lock-editable-entities.test.ts` | Create (`ContractRecord`, `ContractRecordType`, `LegalEntity`) |

### Integration test coverage (Playwright, `packages/clm/src/modules/clm/__integration__/`)

Self-contained: each test creates its own record types, legal entities, company, person, deal, users and records through the API and removes them in `finally`; no reliance on seeded data (tests that need a closed or cancelled record get there through the spec 2 API once it exists, or are command unit tests in this spec). The series uses ids TC-CLM-001 to TC-CLM-029; this spec owns 001 to 010 and 025. The Data Correction (A39) and the delete exceptions (A15) are specified here; their integration tests (TC-CLM-026, TC-CLM-028) ship with spec 2, where signed records and applied amendments first exist.

| Id | Covers |
|----|--------|
| TC-CLM-001 | `POST/GET/PUT/DELETE /api/clm/records`: create with record type and CRM links returns a `CR-` record number unique in the organization; read detail via `?id=`; update a draft; `recordNumber` cannot be changed; `value` is sent and returned as `{ amount, currencyCode }` with the amount as a string and stored exactly (for example `"1234567.89"`); a currency that is not an active currency of the organization → 422 `currencyInvalid`; more decimals than the currency allows → 422 `amountPrecision`; a numeric (non-string) amount → 400; the audit entry of each write carries `clmConfig` with the process-flow version and the record type's `config_version` (A38), and a record type update raises that version; soft delete and undo; `updatedAt` returned; stale lock → 409; missing or inactive record type → 422; tenant/organization isolation (a second organization cannot read, update or delete, and has its own number series). |
| TC-CLM-002 | `GET /api/clm/records` filters (state, record type, owner, company, person, deal, our legal entity, source, currency + value range (`valueMin`/`valueMax` without `currency` → 400), effective and expiration ranges, needs review, record number, `relationType` defaulting to main records, `parentRecordId`, `inAmendment`) and sorts (including record number and expiration date); `pageSize > 100` rejected; link to a CRM record of another organization → 422; link without the CRM view feature → 422. |
| TC-CLM-003 | UI: list renders and filters (state, record type, our legal entity); create via `CrudForm` with a record type and see the record number; edit on the Details tab; conflict dialog on concurrent edit; History tab shows the update; delete with confirmation. Run as a user holding only the default employee grants: the currency picker loads (`currencies.view` read grant), the owner picker lists users with `clm.view` and not a user without it, and a value with a currency saves. |
| TC-CLM-004 | `GET/POST/PUT/DELETE /api/clm/legal-entities`: first entity becomes default; promoting a second demotes the first; clearing the default → 422; deactivating the default → 422; deleting the default while others exist → 409; deleting an entity used by a record → 409 with `recordCount`; deactivating it succeeds; stale lock → 409; invalid country → 422; `search` by the full tax id or registration number finds the entity, a partial identifier does not, and a partial legal name does; `clm.view` can list but not write; a user without `clm.settings.manage` gets 403; another organization cannot see or change the entities; undo of a promotion restores the previous default. |
| TC-CLM-005 | `POST/PUT /api/clm/records` with legal entities: omitted `ourLegalEntityId` assigns the default; explicit `null` keeps none; an inactive or other-organization entity → 422; a record keeps a later-deactivated entity on update; list and detail return `ourLegalEntity` from the live row. |
| TC-CLM-006 | UI: legal entities settings page under Settings → Module Configs is hidden without `clm.settings.manage`; add two entities, set the second as default, deactivate the first, delete blocked for an entity in use with the explanatory message; the create form preselects the new default and does not offer the inactive entity; with no entity the form shows the settings link. |
| TC-CLM-007 | `GET/POST/PUT/DELETE /api/clm/record-types`: create, duplicate code → 409, changed code → 422, rename and reorder, deactivate a type in use (records keep it, new records with it → 422), delete in use → 409 with `recordCount`, delete unused and undo; stale lock → 409; `clm.view` can list but not write; another organization cannot see the types; a new organization gets the four seeded types. |
| TC-CLM-008 | UI: record types settings page hidden without `clm.settings.manage`; add a type, code read-only in edit mode, deactivate it; the create form lists only active types in sort order; with no active type the form shows the settings alert. |
| TC-CLM-009 | `POST /api/clm/records/:id/reassign-owner`: hand over with a note; the audit entry holds the note and both owners; `clm.record.owner_changed` is emitted; target without `clm.view`, inactive or from another organization → 422; same owner → 422; stale lock → 409; `PUT` with `ownerUserId` → 400 (not in the strict update schema); undo restores the previous owner; `GET /api/clm/owners` lists active users with `clm.view` in the organization, excludes users without it, inactive users and users of another organization, and answers 403 without `clm.view`; a reassign-owner call on a record of another organization → 404. |
| TC-CLM-010 | `POST /api/clm/records/:id/copy`: the copy is a new `draft` with a new record number, `source = 'copy'`, `needsReview = true`, the caller as owner, the source's metadata, links, type and dates, no termination date, closure reason or cancel reason; copying a main record with an open amendment gives a copy with `inAmendment = false`, no `parentRecordId` and no amendment columns; the source is unchanged (`updatedAt`); a deactivated source entity is replaced by the default and `legalEntityReplaced` is true; an inactive source type without override → 422, with an active override → 201; undo removes the copy; copying a record of another organization → 404. |
| TC-CLM-025 | Counterparty name visibility (A16): a record linked to a company, a person and a deal; a user with `clm.view` and all three `customers.*.view` features sees `companyName`, `personName` and `dealTitle` in list and detail; a user with `clm.view` and only `customers.companies.view` gets `personName` and `dealTitle` as `null` with `personId` and `dealId` still present; a user with `clm.view` and no customers feature gets all three names as `null`; the Details tab renders "Linked person" without the name for that user. |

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
| Edit attempted on a cancelled record, or on a closed or applied record beyond title and description | 409 `recordReadOnly`; the Details tab renders those fields read-only. A holder of `clm.correct` fixes wrong data on closed and applied records through "Correct data" (A39). |
| Delete attempted on an applied amendment, or on a contract with an applied amendment | 409 `appliedAmendmentNotDeletable` or `recordHasAppliedAmendments` for every user; an admin can void the amendment (spec 2 B18), and the contract stays. |
| Value, currency, Expiration Date or notice period changed on a signed record | 409 `amendmentRequired`; the Details tab shows those fields read-only with a "Start amendment" link (spec 2). |
| Effective Date or another term changed on a signed, reviewed record | `PUT` → 409 `effectiveDateLocked` or `amendmentRequired`; the fields are read-only in the form. A value recorded wrongly is fixed by a holder of `clm.correct` through "Correct data" with a mandatory reason; the state is re-evaluated, History shows the reason and the changed fields, and the correction can be undone. A new agreement goes through an amendment. |
| Terms changed on a signed amendment waiting for its Effective Date | 409 `amendmentSigned`; the parent receives exactly the signed values. |
| User without CRM view rights opens a record | Counterparty names are hidden ("Linked company", "Linked person", "Linked deal"); ids and links stay (A16). |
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
- **Scenario:** A signed record was reviewed with a typo in its value, dates, record type or links; those fields are now locked for `PUT` (A9). Or a correction is misused to change agreed terms without an amendment.
- **Severity:** Medium
- **Affected area:** Accuracy of metadata; legal traceability of term changes.
- **Mitigation:** Typos go through the Data Correction (A39): separate feature `clm.correct` (admins by default), mandatory reason, full field validation, audit entry with before and after values, undo. New terms go through amendments, which the correction dialog says. Imports and copies stay freely correctable through `PUT` while `needs_review`.
- **Residual risk:** The system cannot tell a typo from a renegotiated term; a holder of `clm.correct` can change terms without an amendment. The reason in History, the `clm.record.corrected` event and keeping the feature to few people make that visible and reviewable.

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
| root AGENTS.md | Optimistic locking on new user-editable entities | Compliant | `clm_records`, `clm_record_types`, `clm_legal_entities` carry `updated_at`; lock header on every write; documents are parent-guarded; versions are immutable; clm-local guard test. |
| root AGENTS.md | Modules plural snake_case; event ids `module.entity.action` | Exception, needs maintainer sign-off | `clm` is an acronym and not plural; root `AGENTS.md` lists only `auth` and `example` as exceptions (A3). Events `clm.record.state_changed` etc. follow the rule. |
| root AGENTS.md, packages/core AGENTS.md | Tables plural snake_case with the `<module>_` prefix; common columns | Compliant | `clm_*` tables; counter table documented without `deleted_at`. |
| Codebase convention (generator) | Entity ids derive from class names | Compliant | Class names chosen so the generated ids are the documented ones and do not collide with `documents`' `DocumentVersion` (A3). |
| Codebase convention (`apps/mercato/src/modules.ts`) | Optional modules gated by an `OM_ENABLE_*` flag | Compliant | `OM_ENABLE_CLM`, following `OM_ENABLE_MARKETING_AUTOMATION` (A2). |
| root AGENTS.md | Where to put code | Compliant | New workspace package (A2). |
| root AGENTS.md, `.ai/specs/AGENTS.md`, packages/shared AGENTS.md | New monetary values use `Money` / `MoneyInput` / `MoneySnapshot` / `MoneyColumns`; spec states the shape per layer and the embeds | Compliant | One embed, `value` (prefix `value_`: `value_amount`, `value_currency_code`, `value_currency_decimal_places`); per-layer table under Data Models → Money; no `number` or bare decimal-string money field. |
| root AGENTS.md | zod validators in `data/validators.ts` | Compliant | |
| root AGENTS.md | No hard-coded strings; i18n in all locales | Compliant | Seeded type names are tenant data. |
| root AGENTS.md / DS rules | Semantic tokens, shared primitives, dialog keys, aria-labels | Compliant | |
| root AGENTS.md | Integration tests ship with the feature | Compliant | TC-CLM-001..010 and 025; the correction route and the delete exceptions are covered by TC-CLM-026 and TC-CLM-028 in spec 2, where signed fixtures and applied amendments first exist, and by command unit tests here. |
| root AGENTS.md | Optimistic locking on non-`CrudForm` writes | Compliant | The correction dialog sends `buildOptimisticLockHeader(record.updatedAt)` and surfaces conflicts with `surfaceRecordConflict`. |
| packages/core AGENTS.md | `makeCrudRoute` with `indexer`; `openApi` on every route | Compliant | Three list routes. |
| packages/core AGENTS.md | Writes through commands; side effects after commit | Compliant | |
| packages/core AGENTS.md | Encryption maps + backfill migration | Compliant | |
| packages/core AGENTS.md | ACL grant sync | Compliant | `setup.ts` + sync command; declared `currencies.view` read grant; no `auth.*` grant (owners route); `clm.correct` reaches admins through `clm.*` only. |
| packages/search AGENTS.md, packages/shared AGENTS.md | Search never exposes data beyond the caller's features | Compliant | Counterparty names in their own entity, searchable only with `clm.view` plus the matching CRM feature (A16, spec 3). |
| packages/core AGENTS.md | Cross-module coupling via FK ids, soft-optional peers | Compliant | `requires` only `auth`, `directory`, `attachments`; customers, currencies, scheduler and search degrade gracefully. |
| packages/core AGENTS.md | Index side effects on every write path | Compliant | Per-entity list under Events → side effects, including version re-indexing on document and record delete and undo. |
| packages/core AGENTS.md | Encryption with keyed hashes for lookup columns | Compliant | `requireKeyedHash: true` on both identifier hashes. |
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

The module id `clm` is an exception to the plural module-name rule and needs maintainer sign-off before release (A3). Nothing else is non-compliant. Decisions marked "Default" (A10, closed-state handover in A11, A20, copied dates in A35, the `applied` state and amendable field list in A36, the stamp shape in A38) are open to change; none blocks the data model.

### Verdict

Approved for implementation once the module-id exception is signed off and the defaults are confirmed or adjusted.

## Changelog

### 2026-12-09
- Specification, spec 1 of 4.
