# Execution plan — tenant-wide agent settings authorization (adopted from PR #10786)

**Origin:** Reconstructed on 2026-11-30 from [PR #10786](https://github.com/open-mercato/open-mercato/pull/10786), [issue #10700](https://github.com/open-mercato/open-mercato/issues/10700), and the [requested changes](https://github.com/open-mercato/open-mercato/pull/10786#pullrequestreview-6080606055).

**Author:** @Sarthak-madan334 · **Branch:** `fix/tenant-wide-agent-settings-scope` · **Base:** `main`

## Goal

Require tenant-wide grants for settings writes and command replay. Preserve organization-scoped permission for synthetic OTel test spans.

## Scope

Apply the exact-feature authorization at both settings routes and commands, retain the review's migration record, and cover command execution and test-span authorization in focused regressions.

## Non-goals

Changes to stored settings, client payloads, and organization-scoped diagnostics are outside this run.

## Assumptions and risks

The operator confirmed the previous runner stopped before the stale claim was recovered. Named human maintainer acknowledgement remains required for the security exception. The fork head uses GitHub checks for runtime validation.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR (reconstructed)

- [x] 1.1 Resolve feature-specific organization scope and document the compatibility exception — 7fd6117ec0

### Phase 2: Review follow-up

- [x] 2.1 Reconcile the compatibility and upgrade-note conflicts with main — 9045cc51e0
- [x] 2.2 Enforce tenant-wide grants in both setting commands and preserve scoped test spans — 975bd4fbdd
- [ ] 2.3 Verify the updated PR checks and obtain the named maintainer acknowledgement
