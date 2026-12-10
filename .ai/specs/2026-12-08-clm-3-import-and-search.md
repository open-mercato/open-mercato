# CLM 3: Import, Text Extraction and Search

> **Status:** Draft. See spec 1 "Resolved assumptions" and the spec-specific table below
> **Package:** `@open-mercato/clm` · module id `clm` (see spec 1 A3)
> **Depends on:** [`2026-12-08-clm-1-records-and-legal-entities.md`](2026-12-08-clm-1-records-and-legal-entities.md) and [`2026-12-08-clm-2-files-and-lifecycle.md`](2026-12-08-clm-2-files-and-lifecycle.md) **must be implemented first**. Spec 1 owns the data model (including `clm_document_versions.search_text` and the text status columns), encryption, ACL and events; spec 2 owns document and version storage, signature recording and the lifecycle. This spec adds behaviour only and ships no migration.
> **Series:** spec 3 of 4. Next: [`2026-12-08-clm-4-crm-tabs.md`](2026-12-08-clm-4-crm-tabs.md).
> **Related:** `2026-10-21-document-structure-extraction.md` (text extraction this spec consumes), `2026-09-15-fulltext-driver-list-document-ids.md` (list search contract), `2026-11-03-attachment-direct-reader-owner-access.md` (owner access for the worker principal).

## TLDR

**Key Points:**
- An empty repository has no value. This spec lets a team import its existing PDF and Word contracts, each as a Contract Record with its primary document and version 1, either as a draft or as an already signed contract whose state follows from its dates. It makes the beginning of every document version's text searchable (the first 20,000 characters by default) and adds free-text search to the records list and to global search.
- Text is extracted by the existing document-structure extraction (with OCR where configured), copied into an encrypted column on the version, and indexed only as hashed tokens. No plaintext leaves the database.

**Scope:**
- Import: one file per request, up to 20 per batch from the browser, with a record type chosen for the batch. Per file the user marks "already signed" (then version 1 is the signed copy, `signedOn` is asked, and the state is `awaiting_effective_date`, `active` or `expired` from the dates) or leaves it as a `draft`. Every import is `needs_review` until a person confirms the metadata. Our default legal entity is preselected (spec 1 A31).
- Text extraction for every stored version (uploads, new versions, signed copies, imports) through a polling worker; text status and retry per version.
- `search` on `GET /api/clm/records` over record metadata and the start of the text of any version; records in global search for `clm.view` holders.

**Concerns:**
- Contract text is sensitive: encrypted at rest, `tokens` strategy only, never returned by any API.
- Extraction can be slow, fail, or be unavailable; saving, transitions and signing never wait for it.

## Resolved assumptions specific to this spec

Shared assumptions live in spec 1; A21, A22, A24, A25, A28 and A31 there are implemented here. Labels as in spec 1.

| # | Question | Chosen answer | Rationale |
|---|----------|---------------|-----------|
| C1 | Which versions are extracted? | Every new `clm_document_versions` row whose text is not already `ready`: versions from `document.create` and `add_version`, signed copies uploaded by `sign`, replacements written by a document correction (spec 2 B19), and imports. Voided versions keep their text columns but are no longer indexed (Search configuration). A signed copy that references the attachment of an existing version (spec 2 B6) gets that version's text columns; if they are `ready` nothing is re-extracted. | Signed scans are often the only copy of a legacy contract; the same stored bytes never need extracting twice. |
| C2 | Versions left `pending` from before this spec shipped | The versions drawer offers "Retry text extraction" on any version `pending` whose last request (`text_requested_at`, or `created_at` when never requested) is more than 10 minutes old, as for drivers without delay support. No backfill job. | No one-off upgrade command (root AGENTS rule); the same recovery path already exists. |
| C3 | Legal entity on import | Same as create (spec 1 A31): the request may pass `ourLegalEntityId`; omitted means the organization default. Imports stay `needs_review`, so a person confirms which of our entities signed a legacy contract. | Legacy contracts may have been signed by a non-default entity; review is the existing safeguard. |
| C4 | Search over our legal entity | Not a token source. Users filter by our legal entity with the spec 1 list filter. | Keeps the token sources to the record's own text; the entity list is short and filterable. |
| C5 | Record type on import | Chosen once for the batch on the import page, required, active types only (`422 clm.errors.recordTypeInvalid` / `recordTypeInactive`). **Confirmed.** | Every record needs a type (spec 1 A12); a batch of legacy contracts is usually of one kind, and the first review can still change the type, even on signed imports (spec 1 A10). |
| C6 | Already signed imports | Per file. When set: `signedOn` is required, Effective and Expiration Dates are optional; version 1 (`origin = 'import'`, `is_signed_copy = true`, `signature_snapshot` from the chosen legal entity and links, nullable parts allowed) is the signed copy; the primary document is `signed`; the state is `deriveDateState` (spec 2). Otherwise the record is a `draft` with an unsigned version 1. **Confirmed.** | Most imports are signed legacy contracts; they must land as running or ended contracts, not as drafts that pretend to be in preparation. |
| C7 | Completeness guard on signed imports | Not applied. The signed import records what already happened outside the system; missing items (counterparty, legal entity, owner details) are listed in the "Needs review" notice instead. **Default.** | Blocking an import on metadata the importer does not have means the contract never enters the system. `needs_review` keeps the gap visible. |
| C8 | Worker and queue name | `clm-version-text` (`workers/clm-version-text.ts`). **Default.** | Text belongs to document versions; the name says what the job processes. |
| C9 | What does search find? | Records, through their metadata (title, description, record number), their counterparty snapshot names (only for callers holding the matching CRM view feature, spec 1 A16) and the text of any non-deleted version of any non-deleted document, including superseded versions. Only the beginning of each version's text is searchable: the tokens strategy indexes the first `maxFieldChars` characters of a field (`DEFAULT_SEARCH_MAX_FIELD_CHARS = 20_000` in `packages/shared/src/lib/search/config.ts`, set platform-wide with `OM_SEARCH_MAX_FIELD_CHARS`), within its token caps per field and per record (`packages/search/AGENTS.md`). The full text up to 500,000 characters is still stored, so a later search design can index the rest without re-extracting. The search box and the versions drawer say that contract text is searched from the beginning of each document. **Confirmed** (any version's text, first 20,000 characters, stated in the UI). | Parties, subject, term and price usually sit at the start of a contract, so the start covers the common searches without raising platform limits or adding token rows. A clause negotiated away in version 3 still finds the record when it sat in that version's indexed start. |
| C10 | Legacy amendments on import | An import always creates a main record. Signed amending agreements that come with a legacy contract are added to it as `supporting` documents, and the current terms are entered in its metadata while `needs_review` (spec 1 A9 allows it). No amendment records are created by import. **Default.** | Rebuilding a legacy contract's amendment history as records would ask the importer for dates and values nobody has; the signed files stay with the contract and the current terms are what matters from day one. |
| C11 | Amendments in search | Amendment records are indexed like any record. The records list search follows the list's `relationType` filter (main records by default), so it finds the parent; global search also returns amendments, labelled "Amendment to {number}". **Default.** | Users look for the contract; the amendment is one click away on the parent's Amendments tab. |

## Overview

The most common start is a migration: existing signed PDFs and Word files are imported, each becomes a Contract Record whose state matches reality, their text is extracted so they become findable, and their metadata is confirmed by a person. After that, every version added to a record becomes searchable by what its opening pages say.

## Problem Statement

1. Existing contracts are scanned PDFs and Word files; without text extraction they can only be found by file name.
2. Moving dozens of files into the system one form at a time is too slow to happen.
3. Imported legacy contracts are already signed and running; importing them as drafts would make every list and CRM tab wrong.
4. Users search by words from the contract, a customer name, a product or a record number, not by an internal title.

## Proposed Solution

- **Import** through a compound command `clm.record.import` (create + document create + optional signature) and an import page that sends files one by one.
- **Text** through the public `attachmentDocumentStructureService` (`requestExtraction`, `getStats`, `getNormalizedText`). A contracts worker copies the text into `clm_document_versions.search_text` once extraction completes.
- **Search** through `search.ts` with the `tokens` strategy for `clm:contract_record`, `clm:contract_document_version` and `clm:contract_record_counterparty` (counterparty names, searchable only with the matching CRM feature), and list search through `findEntityIdsBySearchTokensAcrossSources`, as the customers list does.

### Alternatives considered

| Alternative | Why rejected |
|-------------|--------------|
| Import every file as a `draft` and sign later | Legacy contracts would show as in preparation until someone clicks through the lifecycle for each; lists and CRM tabs would be wrong for weeks. |
| Apply the full completeness guard to signed imports | Blocks importing contracts whose metadata is incomplete, which is most legacy material (C7). |
| Index sections through `attachments:attachment_document_section` and the partition's `indexDocumentSections` flag | Requires a partition opt-in that sends plaintext section text to fulltext and vector stores, and depends on another module's search records. |
| Fulltext (Meilisearch) or vector search for contract text | Sends plaintext contract text to an external store. Deferred until an explicit opt-in design. |
| A new "extraction completed" event in attachments | Cross-module contract change outside this series; polling through the public service keeps the boundary. |
| AI metadata suggestions on import | Adds provider cost and failure modes; the brief asks for user-confirmed metadata. |
| Server-side batch import job | More surface than needed; per-file requests are normal undoable commands. |

## User Stories / Use Cases

- **A sales manager** imports 15 legacy signed PDFs as Sales Contracts, marks them already signed with their signature dates, assigns them to a company in one step, and later confirms each one's metadata from the "Needs review" filter; contracts whose Expiration Date has passed show as Expired.
- **Anyone with access** searches for words from the opening clauses of a contract and finds the record whose earlier version contained them.
- **A user** types a record number into the search box and lands on the record.
- **A user** sees that a scanned file could not be read because OCR is not configured, and still finds the record by its title.

## Architecture

```mermaid
flowchart LR
  subgraph clm["@open-mercato/clm"]
    IMP["POST /api/clm/records/import"] --> CMD["commands<br/>record.import, document.create,<br/>document.add_version, record.sign,<br/>version.sync_text"]
    CMD -->|after commit| Q["queue clm-version-text"]
    Q --> W["worker: sync text"]
    W --> CMD
    S["search.ts (tokens)"]
  end
  subgraph core["@open-mercato/core (unchanged)"]
    DSS["attachmentDocumentStructureService"]
    QI["query index + search_tokens"]
  end
  CMD -->|requestExtraction| DSS
  W -->|getStats / getNormalizedText| DSS
  CMD -->|side effects| QI
  S --> QI
```

### Commands

| Command | Effect | Undo |
|---------|--------|------|
| `clm.record.import` | Compound, one transaction: the record number is claimed first (spec 1 A14) and the record id is generated before storage, so `attachmentService.createScoped` can store the file with owner `clm:contract_record` / that id; its `persistLink(tx, attachmentId)` callback then inserts the record, the document and the version inside the attachment's transaction (`packages/core/src/modules/attachments/lib/scoped-upload-service.ts`). Uploads are refused while an unguarded attachment reader exists (spec 2 B9). Contents: spec 1 `create` (`source = 'import'`, `needs_review = true`, record type per C5, legal entity per C3) + a primary `contract` document in the package with version 1 (`origin = 'import'`). With "already signed" (C6): version 1 is the signed copy with its snapshot, the document is `signed` with `signed_on`, and the record moves from `draft` to `deriveDateState` without the completeness guard (C7). Emits `clm.record.created`, `clm.document.created`, `clm.document.version_added`, and for signed imports `clm.document.signed` and `clm.record.state_changed` (`actor: 'user'`); index side effects for the record, its counterparty rows and the version. | Soft-deletes the imported record with its document and version (the stored file is kept), while the record's `updated_at` still equals the command's after-state; removes the version's tokens. |
| `clm.version.sync_text` | System command used by the worker and the retry route: writes `search_text`, `text_status`, `text_status_reason`, `text_synced_at` (on completion) or `text_requested_at` (on a new request) on one version, then emits the `clm:contract_document_version` index side effect, which rebuilds that version's tokens. Does not touch the record's `updated_at` and is allowed in every state, including on signed documents (derived data, not version content; spec 1 Data Models). | Not undoable (derived data, like extraction requests in attachments). |
| `document.create`, `document.add_version`, `document.correct_version`, `sign` (spec 2, extended) | After commit, for each new version per C1 (including the replacement written by a document correction, spec 2 B19): `requestExtraction({ ocr: 'auto' })`, set `text_requested_at = now()` and enqueue `clm-version-text`. | Unchanged. |

Extraction requests and job enqueueing run after commit; a failure leaves `text_status = 'pending'` with the retry path.

### Text sync worker

Queue `clm-version-text`, worker `workers/clm-version-text.ts`, payload `{ versionId, tenantId, organizationId, actorUserId, attempt }`.

1. Load the version with `findOneWithDecryption`, with `id`, `tenantId`, `organizationId` and `deletedAt: null` in the `where` and without the lazy `search_text`. Skip if missing or already `ready`.
2. Resolve `attachmentDocumentStructureService` with `tryResolve`. Absent: `unavailable`, reason `extraction_unavailable`, stop.
3. Build the principal with `buildAttachmentAccessAuth({ userId: actorUserId, tenantId, organizationId })` (exported by attachments) so owner access is evaluated as the user who added the version. Owner-protected attachments are denied on the principal-less path.
4. `getStats`: `pending`/`processing` → re-enqueue with `delayMs = min(30s × 2^attempt, 10 min)`, up to 24 attempts, then `failed` (`timeout`). `completed`/`partial` → read `getNormalizedText` in 64 KiB windows up to 500,000 characters and run `version.sync_text` with `ready` (reason `truncated` when capped). `skipped` → `unavailable` with the skip reason (`unsupported_type`, `no_text_layer_ocr_disabled`, `too_large`, `encrypted_pdf`). `failed` → `failed` (`extraction_failed`). `null` (the principal cannot read the attachment, or it is gone; the service does not tell the two apart) → `failed` (`not_readable`).
5. If the queue driver rejects the delay (`unsupported_delay`), the version stays `pending`; the versions drawer offers retry.

### Search (`search.ts`)

- `clm:contract_record`: `strategies: ['tokens']` only, `aclFeatures: ['clm.view']`, token fields `record_number`, `title`, `description`; it holds no counterparty name (spec 1 A16), so no `clm.view` holder can match a name through it; `formatResult` shows record number, title and state; `resolveUrl` to `/backend/clm/records/<id>`.
- `clm:contract_record_counterparty`: `strategies: ['tokens']` only, token fields `company_name`, `person_name`, `deal_title`; `shouldIndex` only when the row and its record are not deleted. Access combines the two gates the search package offers. The coarse entity gate (`canReadSearchEntity`, `packages/shared/src/lib/search/entityAccess.ts`) evaluates one `aclFeatures` list per entity type, all-of by default, any-of with `aclFeaturesMode: 'any'` (`packages/shared/src/modules/search.ts`), so it cannot express "`clm.view` and the feature of this row's kind". The entity therefore declares `aclFeatures: ['customers.companies.view', 'customers.people.view', 'customers.deals.view']` with `aclFeaturesMode: 'any'`, which keeps the entity out of the query for callers with none of them, plus `filterResults`, which keeps a hit only when the viewer holds `clm.view` and the feature of the row's `kind`, evaluated with `authorizeFeatures` (wildcard-aware) in the row's organization, and drops unknown kinds (fail closed). This is the polymorphic pattern of `sales:sales_note` (`filterVisibleSalesPolymorphicRecords` in `packages/core/src/modules/sales/search.ts`). `SearchService` applies `filterResults` after merging and before presenter enrichment and drops every result of the entity when the search has no viewer or the hook throws (`packages/search/src/service.ts`), so a caller without the right features never sees a hit, a presenter or a count for that name. `formatResult` shows the record number and title (the record loaded by `record_id` through the context's query engine) and the matched name, which only an authorized viewer reaches; `resolveUrl` to the record.
- `clm:contract_document_version`: `strategies: ['tokens']` only, `aclFeatures: ['clm.view']`, `search_text` declared as a long-text field (indexed up to `maxFieldChars`, C9), `shouldIndex` only when `text_status = 'ready'`, the version is not voided (spec 2 B19: a wrongly attached file must not make the record findable by its text) and the version, its document and its record are not deleted; `formatResult` shows record number and title, document title and version number, never text; `resolveUrl` to the record.
- No `buildSource` text for any of the three entities (`packages/search/AGENTS.md`: never put encrypted fields in `buildSource`).
- Delete (spec 1/2) soft-deletes versions and emits their index side effects, which remove their tokens; undo re-indexes them (spec 1 → Events).

## Data Models

No changes. Uses `clm_records.source`, `needs_review`, the `clm_record_counterparties` table, the `clm_documents` signature columns and the `clm_document_versions` origin, signed-copy and text columns (including `text_requested_at`) defined in spec 1.

## API Contracts

Conventions as in spec 1.

### `GET /api/clm/records` (extension)

Adds `search`: ids from one `findEntityIdsBySearchTokensAcrossSources` call (`packages/shared/src/lib/search/tokenLookup.ts`), whose sources are `clm:contract_record`, `clm:contract_document_version` (mapped through `mapToEntityIds` to `clm_document_versions.record_id`) and, when the caller may see at least one kind, `clm:contract_record_counterparty` (mapped to `clm_record_counterparties.record_id`) with `fields` limited to the columns of the kinds the caller may see: `company_name` with `customers.companies.view`, `person_name` with `customers.people.view`, `deal_title` with `customers.deals.view` (wildcard-aware, from the features already resolved for the request, spec 1 A16). The lookup filters tokens by field (`st.field = any(...)`), so a name of a kind the caller may not see never matches, alone or as one word of a multi-word query; a caller with none of the three features gets no counterparty source at all. Tenant and organization columns are passed, and the ids are merged into the `ids` filter as `customers/api/utils.ts` does. No match or tokens unavailable returns an empty page, never an unscoped `ilike` on ciphertext.

### `GET /api/clm/records/:id/documents/:docId/versions` (extension)

Items add `textStatus`, `textStatusReason`, `textRequestedAt`, `textSyncedAt`. `search_text` is never selected or returned. `GET /api/clm/records/:id/documents` adds `textStatus` to `currentVersion`.

### `POST /api/clm/records/import` (`clm.manage`)

Multipart via `attachmentService.readUploadForm`: `file` (required; PDF or DOCX by sniffed type and extension, plus PNG or JPEG when `alreadySigned`), `recordTypeId` (required, C5), `title?` (default: file name without extension), `companyId?`, `personId?`, `dealId?`, `ourLegalEntityId?` (C3), `alreadySigned?` (boolean, default false), `signedOn?` (required when `alreadySigned`, rules of spec 2 B12), `effectiveDate?`, `expirationDate?`. Link, record type and legal entity validation as in spec 1 `POST /api/clm/records`. `alreadySigned` additionally requires `clm.sign` (`403` otherwise). Response `201 { id, recordNumber, documentId, versionId, state, ourLegalEntityId, textStatus: 'pending' | 'unavailable', updatedAt }`.

### `POST /api/clm/records/:id/documents/:docId/versions/:versionId/text-sync` (`clm.manage`)

Re-requests extraction (`force: false`), resets the version to `pending` with `text_requested_at = now()` through `clm.version.sync_text`, and enqueues the job with the caller as actor. Allowed in every record state and on signed documents (derived data). Response `202 { textStatus: 'pending', textRequestedAt }`. Not a record write, so no lock header.

## Internationalization (i18n)

Adds under `clm.*` in all locales: import page texts (record type for the batch, "Already signed", signed-on date, Effective and Expiration Date fields per file), per-file upload states, "Needs review" chip, filter and notice (with the list of missing items), text statuses and reasons (`unsupported_type`, `no_text_layer_ocr_disabled`, `too_large`, `encrypted_pdf`, `timeout`, `extraction_unavailable`, `extraction_failed`, `not_readable`, `truncated`), "Retry text extraction", search placeholder ("Search title, number, customer or contract text"), the search depth hint `clm.search.textDepthHint` ("Contract text is searched in the first {count} characters of each document"), global search presenter labels.

## UI/UX

Design-system rules as in spec 1.

### Import (`/backend/clm/records/import`)

Batch settings: record type (required select of active types), optional company, person, deal and our legal entity (default preselected), applied to the whole batch. `FileUploadArea` accepting PDF and DOCX (PNG and JPEG for files marked signed), up to 20 files per batch. Each file is a `FileUploadCard` with title, an "Already signed" switch (shown to `clm.sign` holders) that reveals signed-on date (required), Effective Date and Expiration Date, and its status (waiting, uploading, done with the resulting state badge, error with retry). Files are sent one by one as `POST /api/clm/records/import`. After the batch the page links to the list filtered by "Needs review". Toolbar entry "Import" on the list and an Import action in the list empty state.

### Records list (extension)

Search box bound to `search`, with the `clm.search.textDepthHint` help text under it (`{count}` from the platform search config). "Needs review" chip on the title and the needs-review filter (already in the spec 1 query).

### Workspace (extension)

The versions drawer shows text status per version, with the same search depth hint for `ready` versions whose text is longer than the indexed part: `Alert` for `failed`/`unavailable` with the translated reason, and "Retry text extraction" for those and for versions whose last request is more than 10 minutes old (C2); a retry restarts that window. While any version of the open document is `pending`, the drawer polls the versions route every 10 seconds for at most 10 minutes. The header shows a "Needs review" notice on imported and copied records until the metadata is saved, listing the missing items for signed imports (C7).

### Frontend Architecture Contract

| Route / surface | Server root | Client islands | Data owner |
|-----------------|-------------|----------------|------------|
| `/backend/clm/records/import` | `page.tsx` | `RecordImportClient` | `POST /api/clm/records/import` |

`"use client"` ledger: `RecordImportClient` (file selection, per-file options and sequential upload state); the text-status extension stays inside `DocumentVersionsDrawer` from spec 2. Budgets as in spec 1.

## Configuration

No new environment variables. Behaviour depends on existing configuration: OCR provider and limits for scanned PDFs (`OCR_MODEL`, `OM_ATTACHMENT_TEXT_EXTRACTION_*`), queue driver delay support, and the tokens search strategy (`OM_SEARCH_*`).

## Migration & Compatibility

No migration. New queue name `clm-version-text` and the search entity registrations become STABLE on release.

## Implementation Plan

1. Extraction request after `document.create`, `add_version` and `sign`; text copy for signed copies of existing versions; queue, worker and `version.sync_text`; `text-sync` route. Test: worker unit tests for every extraction status, delay backoff, `unsupported_delay`, missing service, denied principal, copied `ready` text not re-extracted; TC-CLM-018.
2. `clm.record.import` and `POST /api/clm/records/import`; import page. Test: TC-CLM-019, TC-CLM-020.
3. `search.ts` for the three entities, with the counterparty `filterResults`; list `search` with per-feature counterparty fields. Test: unit tests for `filterResults` (each kind with and without its feature, without `clm.view`, wildcard grants, unknown kind dropped, other-organization row dropped) and for the field selection of the list search; TC-CLM-021.

### Integration test coverage (Playwright, `packages/clm/src/modules/clm/__integration__/`)

Self-contained as in spec 1. This spec owns TC-CLM-018 to 021.

| Id | Covers |
|----|--------|
| TC-CLM-018 | `POST …/versions/:versionId/text-sync` and the worker: a text PDF version reaches `ready`; an unsupported type reaches `unavailable`; retry re-queues; an uploaded signed copy is extracted; a signed copy picked from a `ready` version is `ready` at once without a new extraction request; a version of a signed document on a closed record can be retried without a lock header; a retry sets `textRequestedAt`, and the retry action is not offered again until 10 minutes later. |
| TC-CLM-019 | `POST /api/clm/records/import`: a PDF and a DOCX import create `draft` records with `needsReview`, `source = 'import'`, the batch record type, the default legal entity, a primary `contract` package document and version 1 with `origin = 'import'`; missing or inactive record type → 422; an explicit active entity is kept, an inactive one → 422; `alreadySigned` without `signedOn` → 422 and without `clm.sign` → 403; signed imports without dates → `active`, with a future Effective Date → `awaiting_effective_date`, with a past Expiration Date → `expired`, each with a signed primary document and a signed-copy version; a signed import without a company succeeds and stays `needsReview`; while it still needs review, `PUT` moving its Expiration Date into the past returns `state: 'expired'` with a `state_changed` event (`actor: 'user'`) and moving it to the future returns `active` (spec 2 re-evaluation), and moving its Effective Date into the future returns `awaiting_effective_date`; saving metadata clears `needsReview`, after which an Expiration Date change → 409 `amendmentRequired` and an Effective Date change → 409 `effectiveDateLocked`; undo removes the record, document and version. |
| TC-CLM-020 | UI: multi-file import with the batch record type required, one file marked already signed with a signed-on date, per-file status showing the resulting state, a failed file retried, our legal entity applied to the batch; the "Needs review" filter lists the imports. |
| TC-CLM-021 | `GET /api/clm/records?search=`: match on title, on the record number, and on words that exist only in the extracted text of version 1 after version 2 was uploaded (all words must match; word order is not checked); a word that appears only after the first `OM_SEARCH_MAX_FIELD_CHARS` characters of a long version is not found, and the search box shows the `clm.search.textDepthHint` text; counterparty search on a record linked to a company, a person and a deal: a user with `clm.view` and `customers.companies.view` finds it by a company-name word and by that word plus a title word, but not by a person-name word or a deal-title word; a user with `clm.view` and all three features finds it by each; a user with `clm.view` only finds it by none of the three names (empty page) while still finding it by title; a user with `customers.companies.view` but no `clm.view` gets 403 on the list; a user granted `customers.*` matches all three names (wildcard); a deleted record is not found and is found again after undo; after a document correction (spec 2 B19) words only in the voided version no longer find the record and words of the replacement do once its text is ready; no cross-organization hits. Global search (`GET /api/search/search`): the `clm.view`-only user gets the record for a title word and no result at all for the company name; the user with `clm.view` and `customers.companies.view` gets a `clm:contract_record_counterparty` hit for the company name that opens the record, and none for the person name; a user with `customers.companies.view` but no `clm.view` gets nothing; a user without `clm.view` gets nothing for a title word either. |

## Edge Cases & Failure Scenarios

| Scenario | What the user sees |
|----------|-------------------|
| Scanned PDF and no OCR provider configured | File stored; `unavailable` (`no_text_layer_ocr_disabled`) with an explanation; the record is still searchable by metadata. |
| Extraction slow or stuck | `pending`; after the retry window `failed` (`timeout`) with retry. |
| Queue driver without delay support | Stays `pending`; retry available after 10 minutes. |
| Encrypted (password-protected) PDF | `unavailable` (`encrypted_pdf`); file still downloadable. |
| Text sync finishes while a user edits | No conflict: sync never bumps the record's `updated_at`. |
| Text sync on a signed document or a closed record | Allowed; text is derived data, the version content is unchanged. |
| Uploader loses access before sync | `failed` (`not_readable`); a current user's retry runs as that user. |
| Words searched sit beyond the indexed start of a long document | Not found; the search box and the versions drawer say only the first characters are searched (C9). |
| Very large file | Text capped at 500,000 characters; `ready` with reason `truncated`. |
| Import with no legal entity configured | Draft imported without one; sending for signature later asks for one (spec 2). A signed import keeps a snapshot without our legal entity and shows it under "Needs review". |
| Signed import with an Expiration Date in the past | Lands as `expired`; closing it is a separate action. |
| No active record type | The import page cannot start and links to settings. |
| One file of a batch fails | Its card shows the error and retry; other files are unaffected. |

## Risks & Impact Review

### Data integrity failures

Import is one compound command; a storage failure rolls back the record. Signed imports set document signature and state in the same transaction. Text sync writes only derived columns of one version.

### Cascading failures and side effects

Extraction or OCR outages never block saving, transitions or signing. Search token writes are retried by the query-index machinery and never fail a command.

### Tenant and data isolation

The worker carries scope in its payload and acts as a real user principal; search tokens are scoped by tenant and organization and filtered by `aclFeatures`.

### Migration and deployment

No migration. Versions stored before this spec shipped are recovered by retry (C2).

### Operational

OCR on scanned imports costs money and time; bounded by existing attachments OCR limits and per-request import. Search tokens grow with extracted text of every version, capped at 500,000 characters per version.

### Risk register

#### Contract text exposed beyond record viewers
- **Scenario:** Extracted text becomes readable to users without `clm.view` through global search or external stores.
- **Severity:** High
- **Affected area:** Global search, search stores.
- **Mitigation:** Tokens-only indexing (hashes, no plaintext egress); `aclFeatures` on every entity; counterparty names only in `clm:contract_record_counterparty`, gated by the CRM features plus `filterResults` requiring `clm.view` and the row's kind feature; the list search names only the counterparty fields the caller may see; presenters never show text; `search_text` excluded from all responses; TC-CLM-021.
- **Residual risk:** Organization-wide visibility for `clm.view` holders (spec 1 A6, confirmed). `filterResults` runs after the strategy limit, so a global search page can hold fewer results than requested when counterparty hits are dropped (documented behaviour of `filterResults` in `packages/shared/src/modules/search.ts`; the service retries one token page when everything was dropped).

#### Text never becomes searchable
- **Scenario:** Extraction stays pending (worker down, driver without delays, OCR disabled).
- **Severity:** Medium
- **Affected area:** Content search.
- **Mitigation:** Visible text status, retry, bounded backoff; metadata search unaffected.
- **Residual risk:** Imports made while workers are down need a retry per version.

#### Signed imports with wrong dates or parties
- **Scenario:** A legacy contract is imported as signed with a wrong Expiration Date or the default legal entity, and lands in the wrong state with a wrong snapshot.
- **Severity:** Medium
- **Affected area:** Record accuracy, state filters.
- **Mitigation:** `needs_review` with the list of missing items; dates editable with immediate re-evaluation (spec 2); batch-level entity choice.
- **Residual risk:** The signed-copy snapshot keeps what the importer chose; edits during review and later Data Corrections (spec 1 A39) show in History, not on the snapshot.

## Final Compliance Report — 2026-12-09

### AGENTS.md files reviewed
- `AGENTS.md` (root), `packages/core/AGENTS.md`, `packages/core/src/modules/attachments/AGENTS.md`, `packages/search/AGENTS.md`, `packages/queue/AGENTS.md`, `.ai/specs/AGENTS.md`, `.ai/qa/AGENTS.md`.

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Tenant and organization scoping | Compliant | Worker payload, search lookups, import validation. |
| root AGENTS.md | No one-off upgrade commands | Compliant | C2 uses the existing retry path. |
| root AGENTS.md | Integration tests ship with the feature | Compliant | TC-CLM-018..021. |
| packages/core AGENTS.md | Writes through commands; side effects after commit | Compliant | Including the worker write. |
| packages/core AGENTS.md | Soft-optional peers via `tryResolve` | Compliant | Structure service. |
| attachments AGENTS.md | Public DI contracts only | Compliant | |
| packages/search AGENTS.md | No encrypted fields in `buildSource`; `formatResult` for tokens; `aclFeatures` | Compliant | `aclFeaturesMode: 'any'` on the counterparty entity comes with the required `filterResults` (`canReadSearchEntity` fails closed without it). |
| packages/queue AGENTS.md | Workers idempotent | Compliant | Skips `ready` and deleted versions. |

### Internal consistency check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | |
| API contracts match UI/UX | Pass | |
| Commands defined for all mutations | Pass | |
| Risks cover all write operations | Pass | |

### Non-compliant items

None. Decisions marked "Default" (C7, C8, C10, C11) are open to change.

### Verdict

Approved for implementation after specs 1 and 2.

## Changelog

### 2026-12-09
- Specification, spec 3 of 4.
