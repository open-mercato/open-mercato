# CRM contact points review fixes

This plan records the remaining work from [PR #13799](https://github.com/open-mercato/open-mercato/pull/13799) and [the review of 172ba67500](https://github.com/open-mercato/open-mercato/pull/13799#pullrequestreview-6456249392).

## Goal

Keep the primary email and phone interfaces compatible while protecting secondary contacts during concurrent edits, deployment and rollback.

## Scope

Resolve the conflicts with main, enforce per-resource guards, protect parent deletion and replay, and check the new behavior against the [contact points spec](../specs/2026-10-22-crm-contact-points.md).

## Non-goals

Matching secondary destinations, approving product decisions and merging the PR remain outside this change.

## Assumptions and risks

During a mixed deployment, operators can route parent deletes and audit replay to upgraded instances. A previous instance can return an error until the request reaches an upgraded one. The maintainer decisions listed in the spec still require independent review.

## Progress

### Phase 1 — Existing implementation

- [x] 1.1 Add typed contacts for people and companies with legacy primary fields — 172ba67500

### Phase 2 — Review corrections

- [x] 2.1 Preserve CRM, privacy and query index changes from main — 3b66a048b8
- [x] 2.2 Check guards for dependent writes and cover atomic rejection and callbacks — 4d0d286460
- [x] 2.3 Prevent older instances from deleting contacts or partially restoring parents and cover both version transitions — 4d0d286460

## Verification

Run the customer and query index tests, PostgreSQL migration and encryption tests, module fact checks and the repository CI workflow. Check the enterprise record lock scenarios for blocked and successful promotions, legacy changes and reconciliation.
