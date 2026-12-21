# CRM classification and safe field consolidation

**Date:** 2026-10-22 · **Status:** Draft. The health slice is being implemented under the [Health slice implementation contract](#-health-slice-implementation-contract--2026-12-18), in two PRs: health core first, then health reconciliation. Lifecycle and renewal decisions still need separate confirmation, and each slice needs its own approval. · **Issue:** [#7700](https://github.com/open-mercato/open-mercato/issues/7700)

## 📝 TLDR

Give CRM operators distinct lifecycle, health, and renewal fields without losing classifications already stored by tenants. This document defines three independently approved and deployed slices: lifecycle reconciliation, relationship-health promotion, and renewal consolidation. Each has its own mapping version, preview/apply job and cutover; health can ship while lifecycle/renewal decisions remain unresolved. Company relationship types, hierarchy, contact consent, lead intake, and deal closure ship under separate specifications.

## Resolved assumptions (autonomous defaults)

| ID | Question | Default and rationale | Confirmation |
|---|---|---|---|
| C1 | What lifecycle vocabulary ships? | Seed `lead`, `prospect`, `customer`, `former_customer`, `disqualified`; preserve tenant-defined values and the existing lenient API. A dropdown default is not a new closed enum. | ⚠ NEEDS HUMAN CONFIRMATION — issue calls the mapping blocking. |
| C2 | May migration infer consent or discard classifications? | Preserve `subscriber`, `other`, unknown values and contradictory legacy facts for review. Never create consent from a lifecycle label. | ⚠ NEEDS HUMAN CONFIRMATION — intentionally safer than destructive proposal rows. |
| C3 | How does `Q1` become year-qualified? | Preserve it as unresolved until an operator supplies a year. Never use migration year, current year, or record creation year as invented evidence. | ⚠ NEEDS HUMAN CONFIRMATION |
| C4 | One document for classification and hierarchy? | Split hierarchy into its own spec because either capability works alone. | Reversible scope split; coverage retained. |
| C5 | How long do old writes work? | Keep old fields/custom-field keys readable and writable through bridges for at least one minor release. UI stops offering new legacy choices; it does not delete the underlying API contract. | Compatibility default. |
| C6 | Are company relationship types part of this consolidation? | No. Independent review identified a separate data model/UI/filter capability; split into [Company relationship types](2026-10-22-crm-company-relationship-types.md). | Reversible scope split; coverage retained. |
| C7 | Must lifecycle, health and renewal ship together? | No. Use the independent slice/version/gate table below; share only normalization and journal conventions from the umbrella. | Review-requested boundary; no C1–C3 approval is inferred for health. |

## 📝 Overview

This is legacy customer-classification consolidation: each slice's migration, compatibility bridge, and editing surfaces use the same preservation and precedence conventions without sharing a release gate. New company relationship types are specified separately. This does not change a customer into the separate Lead staging object described in [Customers Lead Funnel](2026-04-03-customers-lead-funnel.md).

The audit baseline is `main` at `0c886d0a14c02106ff2abc9728be36c04c5a2ccd`. `CustomerEntity` already owns `status`, `lifecycleStage`, `temperature`, and `renewalQuarter`; `customFieldDefaults.ts` seeds company `relationship_health` and `renewal_quarter`. Person health is new. Company `annual_revenue_currency` already appears as a custom field in the detail page and remains untouched, consistent with the issue's exclusion of revenue-currency work.

## 📝 Problem Statement

Different classifications answer different questions: lifecycle describes commercial progression, relationship types describe why the company is in the CRM, health describes the relationship assessment, and renewal quarter describes a dated expectation. Collapsing all four into status makes reporting ambiguous; merely deleting overlapping fields loses tenant-specific meaning. Yearless renewal data and `subscriber` cannot safely supply missing facts about a year or marketing permission.

HubSpot documents lifecycle separately from lead status and activity dates ([default contact properties](https://knowledge.hubspot.com/properties/hubspots-default-contact-properties)). A [HubSpot community report](https://community.hubspot.com/t/improvements-to-leads-sales-workspace/126943) describes operator confusion across lead and lifecycle terminology. This is qualitative evidence, not a prevalence claim. The design implication is explicit field purposes and one authoritative lifecycle input, not copying another CRM's vocabulary wholesale.

## 📝 Proposed Solution

Use the existing customers dictionary and aggregate command patterns. Prefer a single editable lifecycle in first-party forms, retain deprecated fields under a read-only legacy-details section, and preserve custom dictionary options on display. Person buying-role custom fields and company-link roles remain unchanged; company relationship types are handled by their separate specification.

### Independent approval and deployment slices

| Slice / mapping version | Approved scope and activation gate | Independent deployment result |
|---|---|---|
| `lifecycle` / `crm-lifecycle-v1` | Confirm C1–C2 / umbrella A2 for vocabulary and legacy mappings; review only lifecycle/status/temperature migration. | Seed approved lifecycle defaults, reconcile lifecycle, and retire first-party status/temperature editing while preserving APIs. No health or renewal change. |
| `health` / `crm-relationship-health-v1` | Approve health fields, dictionary and native/CF precedence in its implementation PR; preview/reconcile only health. C1–C3 / A2–A3 are not prerequisites and are not implicitly approved. | Add health schema/encryption/hash, APIs/filter/export and UI; bridge/hide only the health CF duplicate. Existing lifecycle/status/temperature and renewal behavior remains available. Ships in two PRs, health core then health reconciliation (health contract, delivery split). |
| `renewal` / `crm-renewal-quarter-v1` | Confirm C3 / umbrella A3 for yearless-source handling and any authorized year mapping; preview/reconcile only renewal. | Promote the existing renewal column and its CF bridge, year-qualified selector and unresolved-value UI. No lifecycle or health change. |

Each slice ships as a complete working migration/API/UI/test PR and records its own approval, mapping version, reconciliation report and rollback evidence. There is no all-fields apply or shared classification cutover. Any slice may be delayed or rolled back without disabling another approved slice. The umbrella's A4 consent/sender gate remains separate. Shared conventions are documented in the [umbrella](2026-10-22-crm-field-model-phase-1.md); reuse code only where needed, not a new generic migration platform or a prerequisite implementation of the other slices.

Alternatives rejected: hard enum replacement would reject existing integration payloads; copying all legacy values into the new field would create conflicts; using relationship types as roles or permissions would change authorization semantics; silently translating `Q1` into this year's first quarter would invent data.

## 📝 Architecture

Changes remain under `packages/core/src/modules/customers/`: `data/entities.ts`, `data/validators.ts`, `commands/{people,companies}.ts`, API projections, dictionary configuration, `customFieldDefaults.ts`/`ce.ts`, and existing person/company forms. No shared-package domain helper, new production dependency, or cross-module business import is needed.

`customers.people.*` and `customers.companies.*` commands own all writes and snapshots. Extend the existing `withAtomicFlush` phases of the people and company commands for the deployed slice so its native values and retained custom-field mirrors commit together; the undeployed slices retain current behavior. Capture immutable before/after values from that exact transaction for audit/replay; command-bus log persistence retains its existing post-domain-write lifecycle rather than pretending it commits in the domain transaction. An absent key preserves a value; explicit `null` clears a nullable scalar. New fields take precedence when both new and legacy keys are present. Snapshot both representations, and undo restores both atomically; redo reapplies the same normalizer without restoring unrelated slice fields. Publish existing customer CRUD/index/cache side effects after commit, including custom-field reset snapshots. No new lifecycle events are needed for this design.

## 📝 Data Models

| Owner | Property / column | Type and rule |
|---|---|---|
| `CustomerEntity` | `relationshipHealth` / `relationship_health` | Nullable text, single customers dictionary value, seeded `healthy`, `monitor`, `at_risk`; people and companies. |
| `CustomerEntity` | `relationshipHealthHash` / `relationship_health_hash` | Nullable text blind-index sibling for exact matching; internal, absent from APIs. |
| `CustomerEntity` | `lifecycleStage` / existing `lifecycle_stage` | Existing nullable text retained; seed C1 vocabulary, keep existing tenant-defined options and historical values. |
| `CustomerEntity` | `status`, `temperature` | Existing columns and values retained; deprecated in first-party editing, still API-compatible. |
| `CustomerEntity` | `renewalQuarter` / existing `renewal_quarter` | Preferred company renewal source. New first-party choices use `YYYY_q[1-4]`; legacy yearless text stays readable and API-accepted during the bridge. Existing person values are preserved. |

Relationship health uses the builtin kind and route `relationship_health`. The [health contract](#-health-slice-implementation-contract--2026-12-18) H1 supersedes the earlier hyphenated identity-mapped route, so no existing custom slug is remapped. Renewal reuses the existing `renewal-quarters` route and its existing `renewal_quarter` kind mapping. Preserve existing entries/settings, including intentionally empty dictionaries; seed only a previously absent kind under a scoped mutation lock. Newly seeded renewal choices are explicit year-qualified values for 2026–2028; later years can be added normally, never by rewriting existing options. Health options are read through the generic dictionary route `/api/customers/dictionaries/relationship_health`. Its guard already accepts any customers view feature. The `classification-options` route proposed here is dropped (see the health contract, H1). Deleting an option must not erase record values; unresolved values render as retained legacy options.

Relationship health is an assessment about a person as well as a company. Add `relationship_health` with `hashField: 'relationship_health_hash'` to the `customers:customer_entity` default encryption map; use the scoped hash index through the one predicate builder in the health contract's H2, never plaintext comparison against ciphertext or hand-rolled hashing. Lifecycle/status storage remains unchanged. Reads use decryption helpers. No free-text migration diagnostic enters search/logs/telemetry; old CF values stay in existing protected snapshots.

### Migration and Backward Compatibility

Create an additive schema migration and matching customers snapshot; no old table, column, index, custom-field definition, or API key is dropped. `status` and `temperature` remain readable, writable, and filterable for at least one minor version with deprecation documentation and an `upgrade-notes/unreleased/` fragment. The proposal's later removal is a separate change requiring the full deprecation protocol, not a scheduled deletion in this implementation.

For the health slice, reconciliation ships in a follow-up PR ([health contract](#-health-slice-implementation-contract--2026-12-18) H5), which settles its storage, including how this value-free item wording applies. Run a resumable, tenant/org-scoped reconciliation for exactly one approved slice/version through customers commands in the standard queue/progress framework. A dry run reports counts and conflicts before a maintainer-authorized apply; it never logs names or contact data. Persist its immutable preview items in internal `customer_classification_migrations`: UUID `id`, `tenant_id`, `organization_id`, `entity_id`, `preview_job_id`; text `slice` (`lifecycle`, `health`, `renewal`), `migration_version`, `input_fingerprint`, `decision_code`, `state` (`preview`, `applied`, `skipped`); bounded JSONB `applied_fields` (field names only, restricted to that slice); timestamptz `expected_updated_at`, nullable `applied_updated_at`; and `created_at`/`updated_at`. Unique `(preview_job_id, entity_id)` identifies the reviewed items; a partial unique `(tenant_id, organization_id, entity_id, slice, migration_version) WHERE state='applied'` makes retries converge independently. Items contain no raw values. Fingerprints cover only that slice's inputs, including its relevant CF values, using existing canonical serialization; they are internal and never returned. The preview ProgressJob pins scope, slice, exact mapping version and expiry (24 hours). Apply must reference that successfully completed, unexpired preview job; it cannot substitute a slice/version or recalculate a new record set from current data. Under each record's command transaction, re-read and compare both original fingerprint and expected aggregate version, skip/report differences, recompute the deterministic approved action only for an exact match, then mark applied in the same transaction. Even an unrelated edit can invalidate the aggregate version and require a fresh preview; never bypass optimistic locking to run two slices together. Existing command snapshots retain reversible values. Reruns skip applied items only for their own slice/version; new/edited records require a new preview.

| Slice | Legacy input | Safe migration result |
|---|---|---|
| lifecycle | `status=archived` | Preserve an already-false `isActive`; if currently true, report a contradictory-state conflict for explicit operator decision. Never silently deactivate it. |
| lifecycle | `status=inactive` | If lifecycle is empty, `lead`, or `prospect`, propose `disqualified`; preserve `customer`, `former_customer`, and custom/unknown values and report conflicts. |
| lifecycle | `status=active` or `pending` | No lifecycle mutation. |
| lifecycle | `lifecycleStage=churned` | Map to `former_customer`, retain original in the undo snapshot/journal decision. |
| lifecycle | `lifecycleStage=subscriber`, `other`, or unknown | Preserve; present review-needed classification. No consent write and no clearing. |
| health | Company `cf_relationship_health` with empty native value | Copy the nonempty value; keep the CF definition/value during bridge. Preserve custom tokens. |
| health | Both health representations differ | Native wins for display; retain CF, report conflict, do not overwrite either during reconciliation. |
| renewal | Native renewal empty and CF already `YYYY_q[1-4]` | Copy to column, keep CF bridge. |
| renewal | Yearless CF/native renewal or competing values | Retain original(s); require explicit operator selection of year and winning value. |

After a slice's reconciliation and approval, its first-party paths write its native fields. A legacy CF write for that deployed slice carried by the customers company API/command maps into the native field and updates the legacy mirror, unless an explicitly supplied native key wins. Normalize both supported `cf_` and `cf:` prefixes and customValues forms before splitting fields. The generic `/api/entities/records` route currently rejects table-backed system entities with `SYSTEM_ENTITY_RECORDS_BLOCKED_CODE`; preserve and test that boundary rather than inventing a new cross-module writer. Audit any additional supported import/data-engine writer before each slice's activation and ensure its customers command path applies the same normalization; direct database mutation is unsupported. A legacy renewal value remains yearless; the bridge cannot invent a year. Custom-field keys/definitions stay installed and addressable; first-party layouts hide only the deployed slice's duplicates without removing frozen field/group IDs or injection spots. Health deployment never hides status/temperature or renewal inputs and never clears `subscriber`.

## 📝 API Contracts

Existing `POST/PUT /api/customers/people` and company create/update gain optional nullable `relationshipHealth`. Existing `lifecycleStage` and `renewalQuarter` requests stay lenient and clearable through additive normalized inputs. Health remains bounded lenient text (maximum 150 characters), matching dictionary value bounds and preserving previously accepted legacy CF tokens; dictionaries supply choices rather than a new closed validation boundary. Historical-token recognition considers both native and CF representations, so copying or round-tripping an unknown token is valid. Native UI offers scoped dictionary options plus the record's retained historical option. Unknown legacy options need not be silently added to every tenant's dictionary.

`GET /api/customers/people`, `GET /api/customers/companies`, and their `[id]` detail routes add health using existing list snake_case/detail camelCase conventions. `relationshipHealth` belongs to the top-level `person`/`company` record, not the nested profile; `normalizeProfilePayload` remains unchanged. Health equality filters use the health contract's H2 predicate builder (the hash sibling, kept current in both storage modes) before pagination; counts and exports share that predicate. No health text-search/order on ciphertext is offered. Existing status filters retain their meaning, not aliases for lifecycle.

Use existing view/manage features per resource, `makeCrudRoute` indexing, and updated `openApi` schemas. Unauthorized/missing parents follow existing 403/404 behavior, malformed values produce translated 400 field errors, and stale versions produce the standard 409 conflict bar. Return fresh `updatedAt` after inline edits. No client-supplied tenant or organization wins over authenticated scope.

`POST /api/customers/classification-reconcile` is the sole new action route. Preview input is a strict discriminated union `{ mode: 'preview', slice: 'lifecycle', mappingVersion: 'crm-lifecycle-v1' }`, `{ mode: 'preview', slice: 'health', mappingVersion: 'crm-relationship-health-v1' }`, or `{ mode: 'preview', slice: 'renewal', mappingVersion: 'crm-renewal-quarter-v1' }`. Apply is `{ mode: 'apply', previewJobId: UUID }` and inherits exactly that preview's slice/version. Reject wrong slice/version pairs, undeployed slices and all-fields requests with translated 400 field errors and no job/domain mutation. A deployment registers only its approved implemented slices; registering health neither registers nor activates lifecycle/renewal. No global classification mapping version remains.

The action operates only in the selected tenant/org and requires `customers.settings.manage`, `customers.people.manage` and `customers.companies.manage` through wildcard-aware guards. Apply verifies the preview's exact scope, slice, enabled mapping version, completion and expiry; a missing/inaccessible preview is 404 and an expired/incomplete or no-longer-enabled one is 409. Return `202 { ok: true, progressJobId }`; use existing progress reads for counts (`eligible`, `applied`, `unchanged`, `conflicts`, `failed`), never raw personal values. Wire mutation guards, trusted scope, modified-payload revalidation and after-success callbacks. The worker executes an internal per-record `customers.classification.reconcile` command with the preview's slice/version, bounded batches of 100 and the journal/version checks above. It may change only that slice's approved field set. Preview changes only progress/journal metadata. Cancellation stops between records, every job reaches terminal state, and retries skip applied entries for that slice/version. Settings offers separate Preview and explicit Apply confirmations showing slice and mapping version; there is no combined Apply. This design PR does not run Apply or approve a slice.

## 📝 UI/UX and Frontend Architecture Contract

After each respective slice deploys, person/company create and detail forms show its Lifecycle or Relationship health controls; companies show the year-qualified Renewal quarter when renewal deploys. An unresolved historical value stays visible with an explanatory `Alert` and a deliberate replacement action. Only the lifecycle cutover moves deprecated status/temperature fields to Legacy details; clearing one never clears a different field. Dictionary settings gains health and renewal kinds with their respective slices. Existing `CrudForm` groups, injection spots, and `DataTable` extension IDs stay stable.

Use shared `Select`, multi-select field, `StatusBadge`, `Alert`, `LoadingMessage`, `EmptyState`, and i18n in every shipped locale (currently en, de, es, ko, pl). Preserve semantic tokens; touched lines follow the Boy Scout rule. Dialogs support Escape and Cmd/Ctrl+Enter. Forms carry aggregate `updatedAt`; non-form inline writes use `useGuardedMutation`, scoped optimistic headers, and `surfaceRecordConflict`.

| Surface / client ledger | Boundary and justification |
|---|---|
| Existing person/company create and detail pages | Existing client roots remain temporary legacy exceptions; add no root directive or provider. Reuse their stateful form hosts, extract `CustomerClassificationFields` as a small client leaf for selection/dirty state. |
| Existing dictionary settings client | Existing stateful dictionary form; add data definitions, no new global state. |
| Existing list clients | Existing filter state; add column/filter metadata only. |

New client leaves stay below 300 LOC, add no heavy browser dependency, and introduce zero global providers. Before implementation merge, require client-boundary check, hydration/form smoke tests for every changed route, and a production bundle comparison showing no new shared chunk dependency and at most 10 KiB gzip route growth; investigate any larger delta. Existing oversized roots are an explicit exception; this change must not increase their orchestration complexity.

## 📝 Edge Cases & Failure Scenarios

An unrecognized legacy option is preserved, not replaced with a default. Classifications never propagate to linked people or child companies. Deleted dictionary options render retained text until deliberately changed. Migration abort/retry preserves already-applied records and reports conflict counts. Partial record failure cannot commit half of a native/CF pair; the atomic command rolls back. Migration undo checks the currently applied version and refuses to erase a subsequent edit.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Lifecycle migration changes sales meaning | High | Lifecycle-only C1–C2 gate, dry-run conflict report, restricted deterministic mappings, versioned undo. | Product owner must confirm semantics. |
| Custom-field writes bypass promoted-field bridge | High | Inventory supported import/API writers, normalize all customers CF payload forms, and preserve generic system-entity rejection. | Third-party direct SQL is outside supported writes. |
| Yearless renewal becomes fabricated date | High | Never infer year; retain legacy value until chosen. | Some records need operator review. |
| New classifications leak into permissions | Medium | No ACL derivation; ordinary customer feature guards remain. | None introduced. |

Rollback disables only the affected slice's editor/worker registration while retaining additive schema, mirrors and other deployed slices. Do not reverse migrated values blindly; command undo or journal-selected compensating writes use aggregate version checks and restore only the selected slice's fields. Never overwrite later health edits while compensating a lifecycle migration, or vice versa. No production migration is applied by this design PR.

## 🧪 Integration and Test Coverage

Ship self-contained fixtures and cleanup for every changed path: people/company POST/PUT/GET/list/detail; explicit null, omitted values, tenant/org isolation, unauthorized writes, stale 409, undo/redo, and compound native+CF conflicts. Test all customers CF payload forms, generic system-entity rejection, dictionary GET/POST/PATCH/DELETE, encrypted health equality before pagination and export parity. Test health option reads through the generic dictionary route for people-only, company-only and deals-only viewers, plus 150-character and unknown tokens and pre-existing dictionaries that are preserved. The renewal slice keeps its test of the existing `renewal-quarters` route mapping. Test classification-reconcile preview/apply, guards, 202 progress ID, preview binding/expiry/scope, edits after preview, worker failure/retry/cancellation, and conflict counts under local and async queue strategies. Migration tests cover all rows above, rerun, concurrent edit, failure rollback, and custom tokens absent from dictionaries. Browser tests cover person create/detail, company create/detail, their lists, and customer dictionary settings, including legacy replacement, Preview/Apply confirmation, progress and conflict recovery. Do not rely on seeded examples.

Each slice's implementation includes its affected subset of that matrix. Add a health-only deployment fixture with lifecycle and renewal unimplemented/unapproved: health CRUD/filter/export, encrypted equality, CF bridge, preview/apply, UI and undo work; lifecycle/status/temperature/renewal values, choices, editors and CF mirrors are unchanged. Exercise each valid slice/version pair, wrong pairs, undeployed slices and rejected all-fields requests. Assert previews/apply/receipts for one slice cannot select, write, mark applied or hide inputs for another, including separate reruns on the same record. When multiple slices are installed, concurrent applies serialize/conflict on aggregate versions, and undo/rollback of one cannot erase another slice's later edit. Browser confirmations identify the slice/version; health approval and deployment never imply C1–C3 confirmation. Test lifecycle-only and renewal-only deployments analogously, and scope yearless-value cases solely to renewal.

## 🩺 Health slice implementation contract — 2026-12-18

This section is the implementation contract for the `health` slice (`crm-relationship-health-v1`) on `main` at `966470cedd`. It was written after three cross-model specification reviews of the text above. Where it conflicts with an earlier section, this section wins **for the health slice only**. Lifecycle and renewal keep their earlier text and their C1–C3 gates. Nothing here approves or implements them.

**Delivery split (approved 2026-12-18).** The health slice ships in two PRs:

- *Health core* (this PR) delivers H1–H4 and H6–H9: the native field, the dictionary, encryption and the lookup hash, the API and the legacy bridge, filters, UI, privacy and tests.
- *Health reconciliation* (a follow-up PR) delivers H5: the preview and apply job that copies legacy custom-field values into the native field.

Until the follow-up ships, a legacy-only value stays visible and is marked "Not reconciled". Users promote or clear it one record at a time (H4), and the health filter matches only the native value. The earlier rule says each slice ships with its preview and apply in one PR. This split deviates from that rule within the health slice only. It adds no slice and does not touch lifecycle or renewal.

Baseline drift since 2026-10-22:

- Deal types, company relationship types, company hierarchy, company identifiers and creator provenance are now on `main`. Contact points (#12033) is not.
- People and company commands write through `withAtomicFlush` phases (`commands/people.ts`, `commands/companies.ts`), not `runCrudCommandWrite`.
- The generic dictionary reader now accepts any one of `customers.people.view`, `customers.companies.view`, `customers.deals.view` or `customers.settings.manage` (`api/dictionaries/context.ts`).
- The query engine evaluates list filters against base-table columns of `customer_entities`. It does not consult the query-index document for base columns.
- The repository ships five locales: `en`, `de`, `es`, `ko`, `pl`.

### H1. Dictionary identity, seeding and tag integration

- **Identity.** The kind is `relationship_health`, and so is the builtin route. A constant pair lives in `lib/relationshipHealthConstants.ts`.
  - This follows the precedent of deal types (`deal_types` → `deal_type`) and relationship types (`company_relationship_types` → `company_relationship_type`).
  - The custom-kind slug regex allows hyphens but not underscores, so this route can never collide with a tenant-defined kind. A pre-existing custom kind such as `relationship-health` stays a separate, untouched dictionary.
- **Registration.**
  - Register the route in `BUILTIN_DICTIONARY_ROUTE_KINDS` and `KIND_MAP`.
  - Add the kind to `CUSTOMER_DICTIONARY_KINDS`, `DICTIONARY_KINDS`, `KNOWN_DICTIONARY_KINDS` and `RESERVED_TAG_CATEGORY_KINDS`. Reserve both the route and the kind, as deal types do, so neither `ManageTagsDialog` nor `EntityTagsDialog` offers the seeded marker as a custom tag category.
  - Add three defaults, `healthy`, `monitor` and `at_risk`, labelled by `customers.dictionaries.defaults.relationship_health.<token>` in every shipped locale.
- **Seed.** `seedRelationshipHealth(em, scope)` follows `seedDealTypes` line for line:
  - it requires a transaction and takes `pg_advisory_xact_lock(hashtextextended('customers:relationship-health-seed:<tenant>:<org>', 0))`;
  - it seeds only the root organization of the chain (`resolveDealTypeOrganizationChain`) and returns `skipped` for child organizations;
  - an existing `CustomerDictionaryKindSetting` marker returns `present`;
  - otherwise it inserts the defaults only when no entry exists, using idempotent upserts on the unique normalized value;
  - it **upserts the marker on both the `seeded` and the `adopted` path**. A dictionary that existed before the seed gets marked, and an intentionally emptied dictionary is never seeded again;
  - it invalidates the dictionary cache after commit.
- **Read inheritance.** The generic dictionary GET adds the health kind to its organization-chain branch, exactly as `DEAL_TYPE_KIND` does. Child organizations read the root organization's entries.
- **Lock scope.** The seed takes a seed-only lock, as the merged deal-type and relationship-type seeds do. The umbrella's shared `customers_dictionary_kind` lock helper is not introduced: every kind shares the generic entry and kind-setting writes, and they are not transactional. Absent-only seeding holds for every ordinary outcome:
  1. The underscore slug cannot pre-exist as a custom kind.
  2. New scopes are seeded inside tenant creation, before any user can write.
  3. Existing scopes are seeded only by the upgrade action.
  4. Default inserts are idempotent upserts on the unique normalized value.
  5. The marker is written on every non-skipped outcome.

  One interleaving remains: an administrator creates the first health entry while the upgrade action seeds the same scope. The result is the defaults plus that entry. Nothing is overwritten or lost, and the marker prevents any later re-seed. Tests run both orderings and assert that the administrator's entry survives and the marker is present.
- **Setup and upgrade.** `setup.seedDefaults` calls the seed after the deal-type block. The upgrade action `customers.seed-relationship-health` is registered in `customers/upgrades.ts`:
  - file `upgrades/0.12.0-seed-relationship-health.ts`, version `0.12.0`, the current package version;
  - the upgrade-action framework runs it per tenant and organization, as it does for deal types.

  Health writes never call `ensureDictionaryEntry`, so an unknown token is never silently added to a dictionary.
- **Tags and headers.** The kind is a builtin tag category. `EntityTagsDialog` gains a `CATEGORY_DEFS` entry:
  - route and setting kind `relationship_health`;
  - `entityField: 'relationshipHealth'`;
  - both entity types, single selection.

  The person and company detail headers show a health badge beside temperature and renewal.
- No `GET /api/customers/classification-options` route is added. Forms and filters read `/api/customers/dictionaries/relationship_health`.

### H2. Storage, encryption and lookup

- `CustomerEntity` gains:
  - `relationshipHealth` / `relationship_health`: nullable `text`.
  - `relationshipHealthHash` / `relationship_health_hash`: nullable `text`, `hidden: true`, listed in `OptionalProps`.
- Add the index `customer_entities_relationship_health_hash_idx` on `(tenant_id, organization_id, relationship_health_hash)`, created by the generated migration and its snapshot.
- The encryption rule is `{ field: 'relationship_health', hashField: 'relationship_health_hash', requireKeyedHash: true }`, matching `primary_email` and `domain`. An explicit `null` clears the hash, and without a lookup pepper no unkeyed digest is stored in encrypted storage. The migration backfill appends `{ field, hashField }` to existing tenant maps, as every `buildEncryptionMapBackfillSql` call does; the encryption service reads `requireKeyedHash` from the module's declared map, so migrated and new tenants hash the same way.
  - The pepper resolves from `LOOKUP_HASH_PEPPER`, then `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, then `TENANT_DATA_ENCRYPTION_KEY`.
  - It is missing only when encryption keys come solely from KMS or Vault.
- The migration calls `buildEncryptionMapBackfillSql` for `customers:customer_entity`, adding the rule. Its `down()` is forward-only, as in the identifiers precedent, so existing tenants' active maps keep the rule.
- **The hash is written on every health write, in both storage modes.** One helper, `applyRelationshipHealth(entity, value)` in `lib/relationshipHealth.ts`, is the only writer of the two columns. It sets the normalized value and sets the hash to one of:
  - `hashForLookup(value)`, the platform helper called exactly as the encryption service calls it, with no context argument;
  - `null`, for an empty value.

  What happens next depends on the scope's encryption map:
  - **Map protects the field:** the encryption subscriber encrypts the value and recomputes the same hash. When no keyed pepper exists it stores `null` instead (`requireKeyedHash`).
  - **Map inactive, or tenant encryption off:** the value stays plaintext, and the helper's hash stays too.

  A row's hash therefore always matches its current value, whatever the storage mode was when it was written. Switching a tenant's map on or off never leaves a stale hash. Primary email and domain keep a hash only in encrypted storage, so `findBlindIndexMatches` has to try the hash and then the plaintext. Health keeps the hash in both modes, so one predicate is enough.
- `backfillLookupHashes.ts` adds `{ entityId: 'customers:customer_entity', table: 'customer_entities', field: 'relationship_health', hashField: 'relationship_health_hash' }`. `mercato customers lookup-hashes:backfill` then fills hashes that are `null` because no keyed pepper existed at write time. Every write recomputes the hash, so no non-null hash can be stale, and the backfill's `IS NULL` selection is sufficient.
- Normalization happens before persistence: trim, empty string becomes `null`, maximum 150 characters, case preserved for display.
- Equality is defined once: the trimmed token compared case-insensitively.
  - `hashForLookup` lowercases and trims before hashing, so hash equality is exactly this equality.
  - It is also the dictionary's own identity: `normalizedValue` is unique and lowercase, so two dictionary values can never differ only by case.
- Residual risk: a deterministic index over a vocabulary of about three values allows frequency analysis by someone with database access.
  - This matches the existing email/domain posture.
  - In plaintext storage the hash discloses nothing the value does not.
  - The column is excluded from API responses, exports, search and query-index documents.
- **One predicate builder** serves every filter entry point: `buildRelationshipHealthFilter(tokens, mode)`, where `mode` is `'any'` or `'none'`.
  - It returns `{ relationship_health_hash: { $in | $nin: <union of lookupHashCandidates(token)> } }`. The candidates cover the current keyed digest, the previous pepper and the legacy digest.
  - There is no storage-mode check and no per-organization branch, so multi-organization lists use the same predicate.
  - **Missing keyed pepper.** When tenant data encryption is enabled and `hashForLookup` yields no keyed digest, encrypted rows have `null` hashes and cannot match. The filter then fails closed with 400 `customers.errors.relationship_health_filter_unavailable` instead of silently missing rows.
    - This also refuses a tenant whose map is inactive, because the process cannot tell which rows were written while a map was active.
    - With tenant encryption disabled, both sides use the legacy digest consistently, and the filter works.
- **Filter entry points**, on both `GET /api/customers/people` and `GET /api/customers/companies`:
  - **The query parameter `relationshipHealth`:** a trimmed string of 1–150 characters, where empty means no filter. Its `any` predicate is appended to `filters.$and`, so it composes with the search `$or`.
  - **Advanced-filter rules on field `relationship_health`.**
    - The list column declares the `select` filter type, so the UI emits only `is`, `is_not`, `is_any_of`, `is_none_of` and `is_empty`. The API also accepts `is_not_empty`.
    - After `consumeAuthorizedAdvancedFilterState` authorizes the tree, `rewriteRelationshipHealthFilterRules(tree)` walks it. It rewrites each health rule in place and keeps the rule's group and position:
      - `is v` and `is_any_of vs` become `{ field: 'relationship_health_hash', operator: 'is_any_of', value: <candidates> }`;
      - `is_not v` and `is_none_of vs` become the same rule with `is_none_of`;
      - `is_empty` and `is_not_empty` stay on `relationship_health`, as a null test on the value column;
      - any other operator is rejected with a translated 400, `customers.errors.relationship_health_filter_operator`;
      - a value rule whose operand is not text, is longer than 150 characters, or has no non-blank value is rejected with a translated 400, `customers.errors.relationship_health_filter_value`, rather than dropped. Blank list entries are ignored, matching the filter editor, which applies a list with at least one non-blank value.
    - The rewrite only substitutes rules. Unlike the relationship-type rewrite, it materializes no ids, so no id budget applies.
    - The compiled `$in`/`$nin` on the hash column keeps the engine's existing semantics. `is_not` and `is_none_of` exclude records without health, as on every other select column.
  - No sort, search or text operator is offered on health.
- Counts, pagination and every `makeCrudRoute` export format reuse `buildFilters` and the rewritten tree, so they share the predicate.
- The filter matches only the native value. A company whose health exists only in the legacy custom field matches after a deliberate edit (H4) or after the health-reconciliation PR applies it. The list's filter help text says so.
- **The legacy company custom field is encrypted too.** Its default declaration in `customFieldDefaults.ts` gains `encrypted: true`, so a new tenant stores mirror values encrypted, like the native column. An existing tenant keeps its definitions until the tenant-wide upgrade action `customers.encrypt-legacy-relationship-health` runs (`scope: 'tenant'`, no `down`). It refuses to run without `deferAfterCommit`, so it never refreshes caches or the index before its transaction commits. Inside the upgrade transaction it:
  - loads every non-deleted `relationship_health` definition of `customers:customer_company_profile` and `customers:customer_entity` in the tenant with `PESSIMISTIC_WRITE` and `refresh`, so a concurrent definition edit is waited for and kept, then sets `configJson.encrypted = true` on each. Inactive definitions are flagged too, so a reactivated definition encrypts new writes;
  - when tenant data encryption is on and a key exists, keyset-pages stored values (500 per page, read without the identity map so memory stays bounded) through `lib/relationshipHealthLegacyValues.ts`. It seals only plaintext that an **active** definition covers, through `encryptCustomFieldValue`, whatever column holds it: text, multiline, integer, float or boolean. The sealed payload goes to `value_text`, and the other columns are cleared, as the custom-field writer stores encrypted values. Values that already have the encrypted payload shape are skipped, so a rerun never double-wraps. Values covered only by an inactive definition stay plaintext: reads decrypt with active definitions only, so sealing them would surface ciphertext;
  - replaces each page with one `UPDATE … FROM unnest(…)` statement that matches all five stored columns it read (compare-and-set), so a concurrent edit is never overwritten. A value that changed is re-read by id and sealed again, up to `RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS` (3) times; a value still changing after that is left to the post-commit pass;
  - collects the records to refresh. Past 500 records it keeps only the entity types and organizations, so memory stays bounded.

  After commit (`deferAfterCommit`), the refresh runs every step even when an earlier one fails:
  - invalidates the definition cache per scope;
  - runs the in-transaction pass again in a new transaction, so a plaintext value written with the old cached definition before invalidation is sealed;
  - emits `query_index.upsert_one` per record with `rethrowHandlerErrors`. A failed refresh reports `customers.relationship_health_index_refresh_failed` telemetry with the entity type and no values, then falls back to a persistent `query_index.reindex` for that record's entity type and organization, which is also what scopes past 500 records get;
  - on any failure, reports `customers.relationship_health_encryption_refresh_failed` telemetry with the failure count and no values, then throws an `AggregateError`, which the runner surfaces as a post-commit error.

  A plaintext write prepared with the cached definition that commits after the post-commit pass remains possible. Such values stay readable, and the next save encrypts them. The upgrade note documents this window and the reindex recovery command. Reads keep decrypting through the definition overlay, so a value is never shown as ciphertext. Equality and advanced filters on `cf_relationship_health` no longer match encrypted values; the native filter replaces them.

### H3. API read and write contract

- `relationshipHealth` is added to:
  - people and company create/update input, as optional `clearableStringSchema(150)`;
  - list items as `relationship_health`, added to `personListFields` and `companyListFields`. Company items keep the legacy value under its existing, distinct key `cf_relationship_health`. Both keys stay in list responses and in every export format.
  - detail as top-level `person.relationshipHealth` and `company.relationshipHealth`, not the profile;
  - the OpenAPI schemas.
- The hash is never returned.
- Omitted preserves the value and explicit `null` clears it. Existing 403/404/409 behaviour, optimistic locking and the fresh `updatedAt` are unchanged.
- People have no legacy health source. A tenant-defined person custom field with any key is never bridged or touched.
- **Company bridge.** It runs inside the existing company create and update commands:
  - It reads the merged `custom` map that `splitCustomFieldPayload` produces.
  - It keeps the existing alias precedence unchanged, and tests it: `cf_`, `cf:`, `customValues`, and a `customFields` object or array, with the last occurrence winning.
  - It resolves the legacy location with `resolveCompanyCustomFieldRouting`.
  - The *stored mirror* is the routed legacy value in the command's existing `loadCustomFieldSnapshot` before-state. On create it is `null`.

| Request carries | Native result | Legacy mirror result |
|---|---|---|
| neither key | unchanged | unchanged |
| native `v` or `null` (with or without a CF key) | `v` / `null` | `null` when native is `null` and the routed definition exists, whatever its kind; `v` when `v` is an allowed option of a routed select definition; otherwise unchanged. A CF key in the same request is ignored, because native wins. |
| CF key only, with a value equal to the stored mirror (H2 equality: trimmed and case-insensitive, arrays compared element-wise in any order; two empty values are equal) | unchanged | unchanged |
| CF key only, with a value `c` that differs from the stored mirror, including `null` | normalized `c`; an empty array clears it, and a value that cannot be a native token (not text, a non-empty array, or longer than 150 characters) leaves native unchanged | written as today |

- **Unchanged legacy value.** A client that re-sends the mirror it read expresses no change, so its write is a no-op for native. It cannot overwrite a native value it never saw. That includes a tenant-specific native token with no legacy option, which left the mirror behind. A legacy client that changes or clears the value is still authoritative.
- **Legacy validation is unchanged.** The legacy key keeps today's select validation. A value outside the definition's options is rejected with today's 400, and the whole write rolls back, so native is untouched. The historical-token leniency described under API Contracts applies only to the native `relationshipHealth` key.
- Native and mirror commit in the same `withAtomicFlush` transaction. Update and undo snapshots carry `relationshipHealth` alongside the custom-field maps, so undo and redo restore both representations together.
- Example and stress seeding in `cli.ts` write the native field as well as the CF.
- **Writer audit.** Health reaches the database only through two paths, and both use `applyRelationshipHealth`:
  - the people and company commands;
  - the CLI seeding above.

  `/api/entities/records` keeps rejecting table-backed system entities, and a test asserts it. Imports, data sync and workflows reach customers records only through these commands. The health-reconciliation PR adds its own writer through the same helper.

### H4. First-party surfaces during the bridge window

- APIs return the native value under the health keys, and the legacy value only under its existing custom-field key.
- **Effective value.** UI display uses an *effective* value: native if set, otherwise the legacy company value marked "Not reconciled". The list reads `relationship_health ?? cf_relationship_health`; the detail page reads the native field, then the routed legacy custom value. The effective value is used by:
  - the detail header badge;
  - the company list column;
  - the tags dialog's current-selection label.
- **One editable health control per form.**
  - First-party company create and edit forms (the `CrudForm` custom-field group) and the company detail `CustomDataSection` hide the routed legacy `relationship_health` CF control. They never submit its key.
  - The hide is a first-party presentation filter. The `CustomFieldDef`, its `formEditable`/`listVisible` config, group ids, injection spots and API addressability are unchanged. The entities admin and third-party clients still see the field.
  - Prefer a module-local filter. If `CrudForm` or `CustomDataSection` offers no hook, add one optional additive prop that defaults to hiding nothing, and record it in the upgrade notes.
- **Payloads.** Form controls start from the native value. Payload builders send `relationshipHealth` only when the user changed it, following the `initialRelationshipType` comparison in `buildCompanyPayload`:
  - a changed value is sent;
  - a deliberate clear sends `null`;
  - an untouched control sends nothing.

  `collectCustomFieldValues` output drops the legacy key.
- **Legacy-only alert.** When native is empty and a legacy value exists, the company forms and the company detail page show an `Alert` naming the legacy value. It offers two explicit user actions:
  - **"Use this value"** sets the native control to the legacy value.
  - **"Clear legacy value"** marks the control as an explicit clear. The payload then sends `relationshipHealth: null` even though the initial native value was empty, and the bridge's native row clears the mirror.

  On the create and edit forms both actions are saved with the form. The detail page edits each classification field inline, so there the health tile uses the same inline dictionary editor as lifecycle stage and source, and each alert action saves at once through that tile's guarded, optimistic-locked write.
- The tags dialog strips the legacy health key from the custom-field map it re-sends, and edits health only through its native `entityField` category.
- The company list suppresses only its own auto-generated `cf_relationship_health` column and filter, in favour of the native column and filter.
- Hiding or removing the legacy CF definition elsewhere is a later deprecation step under its own protocol.

### H5. Reconciliation — delivered by the follow-up PR

This PR implements no part of reconciliation. The follow-up PR owns it under its own spec revision and review. It covers:

- the `POST` and `GET /api/customers/classification-reconcile` route;
- the `customers.classification.reconcile` command, its queue and worker;
- the run and journal tables `customer_classification_runs` and `customer_classification_migrations`, with their encryption map and privacy class;
- the settings section.

It must also resolve the findings recorded against the round-3 draft:

- lock ordering between the worker and the command;
- journal value storage versus the umbrella's value-free wording;
- per-record mutation-guard enforcement inside a background job;
- receipt integrity after per-item failures;
- queue redelivery and stale-job handling;
- concurrent preview admission;
- checking at apply that the preview job completed;
- undo/redo receipt binding and actor attribution;
- interaction with undo of earlier company updates.

This PR gives the follow-up only the native field, the bridge and `applyRelationshipHealth`. It registers no slice, route, queue, table or encryption map for reconciliation, and the reconcile route under API Contracts stays unimplemented until then.

### H6. UI

- Header badges and the tags dialog: see H1 and H4.
- Person and company create and edit forms gain a `relationshipHealth` dictionary select in the classification group, next to lifecycle, using the shared `DictionarySelectField`. The retained historical token renders as an option.
- People and company lists add a native column:
  - `filterKey: 'relationship_health'`, filter type `select`, and dictionary options;
  - it produces only the select operators that H2 handles;
  - a browser test applies each operator through the column filter and gets results without an error.
- Dictionary settings adds a health section with `routeKind: 'relationship_health'`.
- No new global provider, no root `use client` directive, DS tokens only, and every string is localized in all five locales. Every dialog supports Cmd/Ctrl+Enter and Escape.

### H7. Privacy, export and search

- Person anonymization clears `relationship_health` and its hash through `applyRelationshipHealth`.
- Person privacy export and the `customers:customer_entity` `gdprReturn` `allowFields` include `relationship_health`. `denyFields` gains `relationship_health_hash`, and the data-exit guard test is updated.
- `query_index` documents drop the hash: it is added to `omitCustomerLookupHashes`.
- Health is not added to `search.ts`, vector sources or telemetry.
- Error messages and logs never carry health values or hashes.
- `ChangelogTab` lists `relationshipHealth` among its critical fields.
- This PR adds no table, so it declares no new data class.

### H8. Tests for the health slice

Unit:

- **The bridge table:**
  - an unchanged legacy value, including one that differs only by case, is a no-op;
  - a changed legacy value updates native;
  - a legacy `null` against a set mirror and against an empty mirror;
  - a tenant-only native token followed by a legacy client re-sending the stale mirror keeps native;
  - an unknown legacy token is rejected and native stays untouched;
  - a legacy key sent without a value, and a legacy array with blank entries, never change native;
  - all five custom-field payload forms and the alias precedence.
- **The legacy custom-field encryption action:**
  - It refuses to run outside a transaction or without a post-commit hook.
  - It locks and flips every definition, inactive ones included, and preserves their other config.
  - It seals only plaintext that an active definition covers, in every storage column, with one compare-and-set write per page.
  - It re-reads and seals a value changed during the run, and gives up after three attempts.
  - It skips sealed values, pages by id, and switches to entity and organization scopes past 500 records.
  - It leaves values alone when encryption is off or keyless.
  - Its post-commit refresh invalidates the cache before the straggler pass, then upserts or reindexes. A failed upsert falls back to a reindex. Every step runs after a failure, and the failures are reported once through telemetry and rethrown together.
- **Filters:** non-text, blank-only and overlong operands answer the translated `customers.errors.relationship_health_filter_value` 400, and blank list entries are ignored.
- **Person audit snapshots** keep the health that the create or update transaction wrote, even when another writer changes the person before `captureAfter`.
- **The company page's legacy alert** reports an unexpected save failure through telemetry, with a stable code and no health value, and still shows the error.
- **The stress-test seed** encrypts the legacy mirror and every other encrypted custom field before the bulk insert and the index document, and leaves unencrypted fields alone.
- The company audit snapshot after a write reflects that write even if another writer commits before the snapshot is read.
- **Payload builders:**
  - untouched, changed and cleared controls;
  - the "Clear legacy value" action sends `null` from an empty initial value;
  - the legacy key is never emitted;
  - the tags dialog's stripped map.
- Normalization, the 150-character bound and case-insensitive equality.
- `applyRelationshipHealth` in plaintext and encrypted storage, including `null` clearing.
- **The predicate builder and rule rewrite:**
  - every accepted operator;
  - nested `and`/`or` groups preserved;
  - rejected operators;
  - the missing-pepper 400;
  - previous-pepper candidates.
- **The seed:**
  - the present, adopted (marker written), skipped and seeded branches;
  - both orderings of the seed against a first entry create;
  - the upgrade action.
- The migration DDL, the encryption-map backfill and the forward-only `down()`.
- Data-exit and privacy coverage.

Encryption-action integration: `lib/__tests__/relationshipHealthLegacyEncryption.integration.test.ts`, a jest suite against a PostgreSQL testcontainer registered in core's `test:pg-integration`. It runs `encryptLegacyRelationshipHealth` in a real transaction over more than one page of values and checks that it:
- flips every definition of the tenant;
- seals and decrypts, by kind, only covered plaintext stored as text, multiline, integer zero, float or boolean `false`;
- leaves uncovered, deleted and other-tenant values alone;
- changes nothing on a rerun.

The suite also checks that:
- the page replacement updates only rows whose five stored columns still match;
- a concurrent definition edit holding the row lock is waited for and kept;
- the post-commit refresh seals a plaintext value written after commit and refreshes both records.

Migration integration: a jest suite against a PostgreSQL testcontainer, enabled by `OM_PG_INTEGRATION=1`, following `Migration20261122090000_customer_lookup_hashes.integration.test.ts`. It:

- starts from the schema before this migration, with populated people and companies, legacy CF values and an existing encryption map;
- runs `up` and asserts the columns, the index, the map now containing the health rule, and untouched existing data;
- runs `down` and asserts it is a no-op that keeps the columns, data and map;
- asserts that a schema diff of the customers entities against the migrated database is empty.

Integration, under `__integration__/TC-CRM-7700-relationship-health*.spec.ts`, self-contained with API fixtures and cleanup:

- **People and company CRUD:**
  - POST, PUT, GET list and detail with omitted, `null`, and unknown 150-character tokens;
  - a stale 409, undo/redo and the tags-dialog round-trip;
  - every legacy CF payload form through the bridge, including the no-op and the rejected unknown legacy token.
- **Filters:**
  - filtering before pagination, by query parameter and by each accepted operator through advanced rules, nested in `and`/`or` groups;
  - counts and CSV export parity;
  - hash non-disclosure;
  - a rejected operator returns 400.
- **Storage-mode switching**, on a fixture tenant:
  1. Write with the map active.
  2. Deactivate the map through `POST /api/entities/encryption`, then edit and create in plaintext.
  3. Reactivate the map and edit again.

  At each step, filtering finds every record by its current value, with mixed-case tokens and `null` clearing.
- The active encryption map of an existing tenant and of a newly created tenant contains the health rule.
- **Legacy custom-field encryption:** a native company save stores the mirror and its query-index value encrypted when tenant encryption is on, while list and detail return the plain token. The upgrade action is tested on two disposable tenants, each with an unencrypted definition and a plaintext mirror:
  - an organization-only administrator gets `403 UPGRADE_ACTION_TENANT_SCOPE_REQUIRED`, and nothing changes;
  - a superadmin run re-encrypts the target tenant's definition, mirror and index without changing the visible value;
  - the other tenant stays untouched.
- **Health filters** answer the translated 400 for blank, empty, non-text and overlong operands on both list routes.
- Dictionary GET, POST, PATCH and DELETE, the seeded defaults and child-organization inheritance.
- `/api/entities/records` rejection.
- **Isolation:** two tenants and two organizations, and a multi-organization admin whose selected organization differs from home, listing across organizations with the health filter.
- **Health-only deployment:**
  - lifecycle, status, temperature and renewal values, choices, editors and custom-field mirrors are unchanged by health writes;
  - `POST /api/customers/classification-reconcile` is not registered.
- **Browser:**
  - person and company create and detail, with exactly one editable health control and the legacy Alert with both actions;
  - the lists, with each column filter operator;
  - dictionary settings.

### H9. Compatibility and rollout

All changes are additive: two columns, an index, a dictionary kind, two upgrade actions, an encryption-map rule and the Encrypted flag on the legacy custom field. No existing field, route, event id, ACL feature, spot id or frozen identifier changes. The legacy CF keeps its definition and API behaviour, now bridged. A hide prop added under H4, if one is needed, is optional and additive.

**Rollback** is a compatibility release that keeps the bridge, never a raw revert past this release. Third-party clients can still write the legacy CF for at least one minor release. A release without the bridge would let legacy edits and clears diverge from native, with no record of which side changed. A compatibility release may hide the native UI, but it keeps `applyRelationshipHealth`, the bridge and the columns, so native and mirror cannot diverge. The upgrade notes state that reverting below this release is unsupported.

Upgrade notes go in `upgrade-notes/unreleased/2026-12-18-crm-relationship-health.md`. They cover:

- the encryption-map backfill;
- the lookup-pepper prerequisite, the missing-pepper filter error and `mercato customers lookup-hashes:backfill`;
- the upgrade action;
- the bridge rules and filter semantics;
- the rollback rule above;
- any additive hide prop;
- the legacy custom-field encryption and its tenant-wide upgrade action;
- reconciliation arriving in a later release.

No `@deprecated` annotation is added, because this slice deprecates nothing.

## Final Compliance Report — 2026-10-22

Reviewed root, core, customers, shared, UI/backend, events/cache/queue/progress, QA and specs guides, `BACKWARD_COMPATIBILITY.md`, and the spec-writing override. Independent review identified relationship types as separately deployable and they were split out. Its preview-binding, legacy-token and contradictory archived-state findings are resolved above. Aggregate commands, scoping, encrypted health/hash equality, CF snapshots, additive contracts, standard UI and integration coverage are specified. Data/API/UI/undo use consistent slice-specific precedence. Lifecycle needs C1–C2 confirmation; renewal needs C3; health needs its own contract approval with neither decision as a prerequisite. Verdict: design ready for review; the umbrella's A2–A4 draft gate remains and no slice is approved by this report.

## Changelog

- 2026-10-22 — Initial autonomous draft; corrected destructive migration assumptions and split independent hierarchy and relationship types. Independent review hardened preview binding, legacy token handling and archived conflicts.
- 2026-10-25 — Define independently approved/deployed lifecycle, health and renewal slices with separate mapping versions, journals, Preview/Apply jobs, field-limited undo and release gates; health does not imply C1–C3 approval.
- 2026-12-18 — Add the health slice implementation contract after a cross-model spec review against `main` `966470cedd`. Changes: an underscore builtin kind and route; a keyed-only hash plus an encryption-map backfill; an explicit hash-or-plaintext filter; the write bridge table; the bridge-window read model; a run-header table with single-winner apply; a value-free journal; the reconcile command, worker and undo contract; privacy, data-exit and search coverage; and the test matrix. The `classification-options` route is dropped because the generic dictionary reader now accepts any customers view feature. Lifecycle and renewal are unchanged and still gated.
- 2026-12-18 — Revise the health contract after the second cross-model review. The journal keeps the previewed values encrypted, as the umbrella's receipt rule requires. Apply compares them exactly, and runs carry fencing, a resumable cursor, lazy job reconciliation and one active run per scope. The command has explicit undo and redo, attributed to the apply requester. The filter uses one predicate builder per storage mode, with a missing-pepper error and advanced-rule rewriting. Legacy writes are authoritative, and first-party forms show a single health control. Other fixes: the seed marker on adoption, child-organization inheritance, reserved tag kinds, the run actor privacy class, a compatibility-release rollback, and tests in both storage modes.
- 2026-12-18 — Split the health slice into two PRs after the third cross-model review, with the maintainer's approval. Health core ships H1–H4 and H6–H9; reconciliation (H5) moves to a follow-up PR together with the round-3 findings against it. Core fixes: every health write keeps the lookup hash current in both storage modes, so one hash predicate serves every filter and storage-mode switching cannot leave stale hashes; advanced rules are rewritten rule by rule for every select operator, with no id materialization; a legacy write that re-sends the stored mirror is a no-op, while changed and cleared legacy values stay authoritative and keep today's select validation; the legacy-only alert gains an explicit clear, saved with the form on create and edit and at once by the detail page's inline health tile; list responses keep native and legacy health under distinct keys, because the query index no longer reads a bare document key in place of `cf:<key>` when that key is a native column; the seed is tested in both race orderings; a PostgreSQL migration test covers the upgrade boundary; and rollback keeps the bridge.
- 2026-12-19 — Encrypt the legacy company custom field after the fourth review round, with the maintainer's approval: the default declaration is encrypted and the tenant-wide action `customers.encrypt-legacy-relationship-health` flips existing definitions, seals covered plaintext and refreshes the definition cache and query index after commit. Round-4 fixes: a legacy key sent without a value is ignored instead of clearing native health; a legacy array with blank entries is never treated as a re-sent mirror; the audit snapshot after a company write is captured inside the write transaction; a legacy value that cannot become a native token shows only the clear action; and the people list reports a failed health dictionary lookup.
- 2026-12-19 — Close the fourth review round's encryption findings, as the maintainer asked:
  - the action seals values from every storage column with one compare-and-set write per page, and reconciles values that changed during the run;
  - it locks the definitions it flips, and keeps flipping inactive ones while leaving their values plaintext (documented);
  - it bounds the refresh list, requires the post-commit hook, and runs a post-commit straggler pass after invalidating the cache;
  - every refresh step runs after a failure, with one telemetry report and a recovery command in the upgrade note.
  Also in this round: invalid filter operands answer a translated 400; person audit snapshots keep the committed health; the company page's legacy alert reports save failures; the stress seed encrypts encrypted custom fields; and the upgrade action's integration test runs on disposable tenants with an organization-admin denial case.
- 2026-12-19 — Address the PR review: a failed inline index refresh now reports `customers.relationship_health_index_refresh_failed` telemetry before it falls back to a queued reindex.

## 📋 Phasing and Implementation Plan

1. **Choose and approve one slice.** Select health, lifecycle or renewal and its exact mapping version. Obtain only its approval from the gate table; do not combine their implementation PRs or wait for unrelated decisions. Shared journal/normalization conventions may be implemented by the first slice without enabling the others.
2. **Ship that slice end to end.** Add only its required schema/encryption/indexes/dictionaries and journal fields, its native/CF bridge and snapshots, its slice-bound preview/apply worker, APIs/OpenAPI and forms/settings. Ship its unit/API/browser tests together; prove 409, undo/redo, idempotency and independent rollback before cutover. Health adds no lifecycle rewrite or year mapping; lifecycle/renewal follow their approved mappings only.
3. **Verify and publish that slice's compatibility.** Run scoped tests plus configured gates using the selected runner, client/bundle checks, upgrade notes and deprecation annotations. Keep legacy surfaces functional through at least one minor release. Apply only in explicitly authorized environments and retain its reconciliation report.
4. **Repeat independently for another approved slice.** Reuse established conventions and existing journal schema without treating an applied receipt, UI deployment or approval from one slice as evidence for another. Removal still requires a later spec.
