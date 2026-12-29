# Pre-Implementation Analysis — CRM company identifiers

## Executive Summary

Conditional go on main `d897da2158`. The identifiers slice is independent of the contact-points work and the policy decisions in the Phase 1 map. The original design predates the shipped VAT field. Reconcile it with the November [VAT bridge](../2026-11-10-crm-company-tax-id.md) before writing code.

## Backward Compatibility

### Violations Found

| Surface | Issue | Severity | Proposed fix |
| --- | --- | --- | --- |
| Company payload and storage | Existing tax IDs have no country and may include spaces. The October model cannot identify a primary tax row. | High | Keep `taxId`, `tax_id` and `profile.taxId`. Add one optional primary per company and an unqualified `generic_tax` bridge. Retain the original value and never infer country. |
| Company editor | An unrelated company edit or undo can restore a stale tax ID. | High | Recheck the company version under its lock, preserve omitted values and only undo a tax change when its recorded child still matches. |
| Existing company deletion | The physical delete and create undo currently know nothing about identifier children. | High | Snapshot active and deleted children under the same company lock. Refuse creation undo on drift and restore rows after restoring the parent. |

The migration and compatibility section exists. Additive changes cover discovery entries, types, routes, events, indexes, table and generated projections. Existing function signatures, paths, widget spots, DI keys, ACL features, notification IDs, agent/tool IDs and CLI commands stay intact. The single VAT field remains supported. No removal or narrowing is required.

## Spec Completeness

### Missing Sections

All required sections exist. There was no prior readiness audit for this capability.

### Incomplete Sections

| Section | Gap | Recommendation |
| --- | --- | --- |
| API and UI | New companies do not yet have IDs for duplicate preview. | Accept an authorized single-organization preview before creation. Accept bounded drafts on company creation only. |
| Model | The existing VAT field accepts 64 characters. Identifiers accept 128. | Allow longer secondary values without truncation. Enforce the mirror limit on a primary. |
| Search and cache | Encrypted fields and equality keys need explicit handling downstream. | Keep identifier text out of search, disable list caching and exporting, and invalidate company and child projections after commits. |

## AGENTS.md Compliance

| Rule | Location | Fix |
| --- | --- | --- |
| Same-scope access | List, mutation, preview and replay | Authorize the parent and constrain actual queries by tenant and organization before pagination or version errors. Apply parent field restrictions. |
| Encrypted equality | Identifier lookup | Use the framework lookup helper with organizational context and only keyed digests. A separate derived digest keeps disabled and enabled encryption modes consistent. |
| Guarded writes | Commands and detail tab | Reuse the CRUD factory and existing company permissions. Use the child's own version and recheck under the parent lock. |

## Risk Assessment

### High Risks

A partial VAT migration, destructive undo or hidden-company match would corrupt or disclose customer data. Use a scoped resumable upgrade, transaction-bound snapshots, guarded reads before limiting matches and isolated database coverage.

### Medium Risks

Missing lookup secrets and legacy null digests require a bounded paged comparison with an explicit incomplete indicator. Ensure competing inserts serialize even without a hash. Test cache refresh and removal of optional descriptors.

### Low Risks

An additional tab can overflow on mobile. Reuse the existing tab navigation, accessible row controls and translated states.

## Gap Analysis

### Critical Gaps (Block Implementation)

Resolve the VAT bridge and pre-create ownership above in the capability specification. No lifecycle, consent or enrichment decision blocks this slice.

### Important Gaps (Should Address)

Keep duplicate warnings independent from same-company conflicts. Include actual encryption, concurrency, undo and mobile coverage in the implementation.

### Nice-to-Have Gaps

A provider-specific descriptor and an enrichment UI can use the separate enrichment spec later.

## Remediation Plan

### Before Implementation (Must Do)

Record the primary, country, length, snapshot and pre-create decisions in the capability spec.

### During Implementation (Add to Spec)

Check `customers.company.created`, `customers.company.updated` and `customers.company.deleted` side effects, `customers.companies.view` and `customers.companies.manage` authorization, company form and detail extension hosts, and the scoped query plan. Record the migration and evidence.

### Post-Implementation (Follow Up)

Check the upgrade in isolation, rerun the owning package and browser tests and obtain independent code review.

## Recommendation

Proceed after the focused clarifications. The implementation belongs in the existing customers module as specified by #7820. No new dependencies or external provider are needed.
