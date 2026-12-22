# Declare webhook ACL feature dependencies

Source doc: .ai/specs/2026-05-27-acl-dependency-bundles.md (§6.26)

## Goal

Show role editors which companion webhook permissions are missing, as specified by issue #2166.

## Scope

Add dependency metadata to the existing webhook feature descriptors and exercise it with the shared ACL resolver. Preserve feature IDs, role defaults, and route authorization.

## Implementation Plan

### Phase 1: Webhook ACL declarations

1.1 Declare the three dependencies from §6.26 and cover the resulting warnings and complete grants.

### Phase 2: Validation

2.1 Verify the focused regression and record the validation gate results.

## Risks

A misspelled dependency could produce an unknown catalog reference. The resolver test checks the declared targets and the warnings for partial grants.

## Progress

PR: #13049

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Webhook ACL declarations

- [x] 1.1 Declare the three dependencies from §6.26 and cover the resulting warnings and complete grants. — 26f700b95e

### Phase 2: Validation

- [ ] 2.1 Verify the focused regression and record the validation gate results.

The scoped Jest regression and webhook package typecheck passed. The repository test gate stops at `TC-DOCS-GDPR-001` because `storefront-ui` is missing from the GDPR sub-processor inventory. The same test fails on base `6a77ed30ba`. See PR #13049 for the validation results.
