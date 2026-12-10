# Pre-Implementation Analysis: CLM Contract Repository (specs 0–4)

Audited: `.ai/specs/2026-12-08-clm-0-contract-repository.md` (index), `2026-12-08-clm-1-records-and-legal-entities.md` (S1), `2026-12-08-clm-2-files-and-lifecycle.md` (S2), `2026-12-08-clm-3-import-and-search.md` (S3), `2026-12-08-clm-4-crm-tabs.md` (S4). Date: 2026-12-09. No earlier `ANALYSIS-*` file exists for this series.

## Executive Summary

The series is well structured, scoped and grounded in the codebase. Every platform API it relies on exists, and the module adds only new contract surfaces. It is **not yet implementable as written**: five data-model defects would produce raw 500s or wrong data (amendment date check, undo against the one-open-amendment index, record-number transaction claim, `changedFields` lost after apply, record-delete undo resurrecting deleted rows), two columns that specs 2–3 need are missing from the spec 1 migration, and one spec 2 integration test depends on spec 3. All are fixable by targeted spec edits. **Verdict: conditional** — fix the High items in the specs before starting spec 1.

## Backward Compatibility

### Violations Found

None. The series adds a new package and module; it changes no existing auto-discovery convention, type, signature, import path, event id, widget spot id, API URL, table, DI name, ACL feature, notification id, AI id, CLI command or generated-file contract (all 14 categories of `BACKWARD_COMPATIBILITY.md` checked; no dated exception entry applies).

### Missing BC Section

None. S1 "Migration & Compatibility" lists the new surfaces that become FROZEN/STABLE (module id, entity ids, event ids, ACL features, routes, table ids, queue names, schedule ids, widget id). No `UPGRADE_NOTES.md` entry is required for a purely additive module beyond the `yarn mercato auth sync-role-acls` note already in S1.

## Spec Completeness

### Missing Sections

None. Every spec has TLDR, Overview, Problem Statement, Proposed Solution, Architecture, Data Models, API Contracts, UI/UX, Implementation Plan, integration coverage, Risks, Final Compliance Report and Changelog.

### Incomplete Sections

| # | Spec | Section | Gap |
|---|------|---------|-----|
| 1 | S2 | Integration coverage | TC-CLM-014 needs "an imported signed record still `needs_review`", which only exists after S3 (signed import). Not implementable in the S2 PR. Use a fixture reachable in S2 or move that case to S3. |
| 2 | S1 | Data Models | Missing columns needed later, breaking "later specs ship no migrations": `applied_changes` on amendments (finding H4) and `text_requested_at` on versions (finding M10). |
| 3 | S1 | Implementation Plan step 1 | Does not say the workspace package must compile `.tsx` and export the deepest generated page paths (lesson `workspace-packages-with-backend-pages-must-build-and`). |
| 4 | S1 | Implementation Plan step 2 | Says to add the entities to `packages/core/src/__tests__/optimistic-lock-editable-entities.test.ts`, but that guard reads only `packages/core/src/modules/*` and is keyed by class name. Add a guard test in `packages/clm` (classes `ContractRecord`, `ContractRecordType`, `LegalEntity`). |
| 5 | S2 | Compliance matrix | Lists TC-CLM-011..017 only; S2 also owns 023 and 024. |

## AGENTS.md Compliance

### Violations

None that would ship a rule violation. Name and precision corrections (from codebase grounding):

| # | Spec text | Actual |
|---|-----------|--------|
| 1 | `VersionHistory` UI (S1 A17, UI/UX) | `VersionHistoryPanel` / `VersionHistoryAction` / `useVersionHistory` from `@open-mercato/ui/backend/version-history`. |
| 2 | `runAfterSuccess` as a helper (S1, S2 API conventions) | Method on the result of `runRouteMutationGuards`: `await result.runAfterSuccess(id)` after commit. |
| 3 | `audit_logs` table (S1 A17) | Module `audit_logs`; table `action_logs` (`context_json`). |
| 4 | `makeCrudRoute` `entityId`, `afterList` | `list.entityId`, `hooks.afterList`. |
| 5 | Search `tokens` strategy | `strategies: ['tokens']`. |
| 6 | Encryption map "type" | Type is `ModuleEncryptionMap`; `defaultEncryptionMaps` is the exported array. |
| 7 | "Reads use `findWithDecryption` with tenant and organization" (S1 Encryption) | State that `tenantId`/`organizationId` (and `deletedAt: null`) go in the `where`, not only the decryption `scope` argument (lesson `decryption-scope-argument-is-not-a-where-filter`), including locking reads and child loads by FK. |
| 8 | Record-number pattern "as `warranty_claims` does" | Its claim runs through `em.getConnection().execute`, outside the caller's transaction (see H3). |

## Risk Assessment

### High Risks

**H1. Date check breaks amendments** (S1:268, S1:77, S2:47). An amendment's `expiration_date` holds the proposed parent value while `effective_date` is its own date, so `expiration_date >= effective_date` fails for a value-only amendment on an expired parent or any amendment dated after the parent's current expiration → raw 500. Fix: scope the check to `relation_type is null`, mirror it in zod, add `clm.errors.dateRangeInvalid` to i18n, and validate the proposed expiration against the parent's Effective Date.

**H2. Undo against the one-open-amendment index** (S1:192, S1:261, S1:268, S2:44, S2:208). Undo of an amendment delete or `cancel` checks only the amendment's own `updated_at`. If a new amendment was created meanwhile, the restore hits the partial unique index (500); if it was cancelled meanwhile, `in_amendment` stays false and the next create fails on the index instead of `409 amendmentInProgress`. Fix: these undos re-check the parent's freshness and open-amendment state, re-set `in_amendment`, and map the unique violation to `409 clm.errors.amendmentInProgress`.

**H3. Record number is not transactional** (S1:55, S1:588, S1:602). The cited warranty pattern autocommits the counter claim, so a rolled-back create leaves a gap and no row lock is held; the spec text and the "consecutive numbers" test (S1:539) are wrong. Decide: (a) claim with the transactional EM (`em.execute`) — gap-free, but serializes creates (and S3 imports spanning the attachment write) per organization until commit; or (b) keep autocommit and state "unique, monotonic, may have gaps". Update A14, Edge Cases and the test accordingly.

**H4. `changedFields` is empty after apply** (S2:240, S2:248). `proposedChanges`/`changedFields` compare the amendment with the parent's current values, which equal the amendment once applied, so the Amendments tab shows nothing for applied amendments. Fix: add `applied_changes jsonb null` (encrypted, `{ field: { from, to } }`) to `contract_records` in the S1 migration, written by `clm.amendment.apply`.

**H5. Record-delete undo resurrects earlier deletions** (S1:192, S2:214). Restoring "the record's documents and versions" revives rows deleted before the record delete (e.g. a former primary), violating the primary-document partial unique index. Fix: the undo payload lists the ids this command soft-deleted and restores only those (same for amendments and `in_amendment`).

### Medium Risks

| # | Risk | Fix |
|---|------|-----|
| M1 | Termination apply on an `expired` parent (S2:143, S2:49, S2:223): after a failed first attempt the parent can become `expired`; B16 still accepts it, `deriveDateState` keeps `expired`, and the `termination_date` check fails every night. | Reject `expired` in B16 with a translated error, or let `deriveDateState` return `terminated` from `expired`. |
| M2 | Stuck amendments (S2:49, S2:383): an amendment whose parent was closed stays `awaiting_effective_date` forever, retried and reported every night, with no action but delete. | Stop retrying once the parent is terminal (mark as failed/`applyFailed` without daily `reportError`), or allow `cancel` from `awaiting_effective_date` when the parent no longer accepts it. |
| M3 | Promote/demote in one flush (S1:200, S2:205): partial unique indexes cannot be deferred; MikroORM does not guarantee the demote is sent first → intermittent violation mis-mapped to `legalEntityDefaultConflict`. | Demote first (`nativeUpdate` or its own flush) inside the same transaction, then promote. |
| M4 | `version_number` reuse after undo (S1:334, S2:204): `max+1` over live rows collides with the soft-deleted version under the full unique index. | Compute over all rows with the document row locked, or make the index partial. |
| M5 | Legal-entity encryption (S1:342–362): only `contact_email` is encrypted; for sole traders `legal_name`, `tax_id`, `registration_number`, `address_street` are personal data, and `customers` encrypts the equivalents. | Encrypt at least `tax_id`, `registration_number`, `address_street` (with `hashField` where exact search is needed, replacing the plaintext `ilike` settings search), or record the GDPR rationale for plaintext. |
| M6 | Decrypting `search_text` (≤ 500k chars) on every version read (S2:270, S3:168 polls every 10 s). | `lazy: true` or `list.fields` projection; load it only in `sync_text` and the indexer. Same projection for `signature_snapshot`, `counterparty_snapshot`, `description` on list pages. |
| M7 | Copy carries amendment state (S1:76): A35 "not carried" omits `in_amendment`, `applied_at`, `parent_record_id`, `relation_type`, `amendment_kind`. | List them as reset; assert in TC-CLM-010. |
| M8 | Amendment delete side effects on the parent unspecified (S1:192). | Bump the parent's `updated_at` and emit `clm.record.updated`, consistent with `amendment.create` and `cancel`. |
| M9 | Seeding resurrects deleted record types (S1:531). | Seed a code only when no row with that code exists, deleted or not. |
| M10 | Retry window needs a request time (S3:31, S3:168): no column records when extraction was last requested. | Add `text_requested_at timestamptz` in the S1 migration. |
| M11 | S4 reads `pendingTermination` from list items (S4:76), but S2 returns it on detail only (S2:240). | Add `pendingTermination` and `applyFailed` to list `afterList` (one grouped query per page), or drop the chip from the tab. |
| M12 | Deterministic schedule id (S2:222): "stable uuid derived from `clm:state-sweep:<organizationId>`" without RFC 4122 version/variant bits is rejected by the scheduler trigger API (lesson `deterministic-schedule-ids-must-pass-scheduler-validators`). | Specify a v5-style id and a round-trip test through the scheduler validators. |
| M13 | Constraint names (S1:268, S1:311, S1:334) are needed to map 23505 to `legalEntityDefaultConflict`, `amendmentInProgress`, `recordTypeCodeTaken`. | Name them (≤ 63 characters). |

### Low Risks

- Require `@Check({ name, expression })` and `@Index({ name, expression })` decorators (precedent `documents/data/entities.ts`, `customers/data/entities.ts`) so checks live in the snapshot and `yarn db:generate` stays clean.
- Add checks `relation_type is null or state not in ('expired','terminated','closed')` and `relation_type is not null or applied_at is null`.
- `recordNumber` sort is lexicographic on varchar; add an int `record_sequence` for sorting.
- Document the exact counter SQL; give `contract_record_sequences` `id`, `created_at`, `updated_at` like `WarrantyClaimSequence`.
- Indexes: the text-status partial index is unused (worker is queue-driven); prefer `(organization_id, tenant_id, state, effective_date|expiration_date) where deleted_at is null` for the sweep; state that unindexed list filters are acceptable at contract volumes.
- `current_version_id` without FK: undo of `add_version` restores the previous pointer only while it is live; readers fall back to the highest live version.
- Enforce `contract_document_versions.record_id` = its document's record (composite FK or command assertion).
- Spec 1 UI (S1:487): Details read-only in `closed` and `cancelled` but not `applied` (A9 and S2 include it).
- i18n source labels (S1:469) miss `clm.source.amendment`.
- Formatting: S1:530 missing line break before "- ACL:"; S2:49–50 missing blank line before "## Overview"; S3 assumption rows ordered C10, C11, C9.
- Leftover history wording: S1 A20 "(renamed from start and end)", S1 compliance "the dictionaries dependency is gone", S3 C8 "Text belongs to versions now".

## Gap Analysis

### Critical Gaps (Block Implementation)

None.

### Important Gaps (Should Address)

H1–H5, the two missing columns (H4, M10), TC-CLM-014 ordering, M1, M2, M11.

### Nice-to-Have Gaps

Remaining Medium and Low items.

## Remediation Plan

### Before Implementation (Must Do)

1. Fix H1 (scope the date check), H2 (amendment undo rules), H3 (decide gap-free vs gaps; fix A14, edge case, test), H5 (undo restores only its own ids).
2. Add `applied_changes` and `text_requested_at` to the S1 data model.
3. Move or re-fixture the `needs_review` signed-record case of TC-CLM-014.
4. Decide M1/M2 (termination on `expired`, stuck amendments) and M11 (list fields for the CRM tab).

### During Implementation (Add to Spec)

M3–M10, M12, M13; the AGENTS.md name corrections; workspace-package build and the clm-local optimistic-lock guard test; decorator-based checks and named constraints.

### Post-Implementation (Follow Up)

Index tuning once real volumes are known; organization timezone (A20); retention/hard erasure (S1 risk register).

## Recommendation

**Conditional.** Revise the specs with `om-spec-writing` for the "Before Implementation" items, then implement spec 1 with the repo-local `om-implement-spec` skill (`.ai/skills/om-implement-spec/SKILL.md`).

## Resolution (2026-12-09)

All findings above were addressed in the specs. Product owner decisions: record numbers may have gaps (S1 A14, claim outside the create transaction); an amendment whose parent no longer accepts it is cancelled by the system with `cancel_reason = 'parent_not_accepting'` (S1 A36, S2 B16, which also resolves M1 and M2); legal-entity tax id, registration number and street are encrypted with keyed hashes for exact search (S1 Data Models, Encryption). The remaining High, Medium and Low items were fixed as proposed: scoped date check, amendment undo parent checks with `clm_records_open_amendment_uq` mapping, `applied_changes` and `text_requested_at` columns, delete undo restoring only its own ids, demote-before-promote, version numbers over all rows, lazy `search_text` and list projections, copy resetting amendment columns, parent bump on amendment delete, seeding that never recreates deleted types, list `pendingTermination` / `applyFailed`, v5 schedule ids, named constraints with decorators, `record_sequence` sort, explicit counter SQL, sweep indexes, composite FK on versions, clm-local optimistic-lock guard, workspace-package build rule, TC-CLM-014 split with the needs-review case in TC-CLM-019, name corrections and formatting. **Verdict after resolution: go** for spec 1.
