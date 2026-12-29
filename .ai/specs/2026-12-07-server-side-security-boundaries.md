# Enforce server-side security boundaries

**Status**: Implementation under review

**Date**: 2026-12-07

## TLDR

Enforce the existing authorization and scope decisions at each database read, state change, notification delivery, and workflow execution boundary. Keep request formats, the database schema, and the trusted server event contract. Return the existing refusal semantics or documented status codes when an operation exceeds its scope.

## Overview and problem

Several sibling paths perform the same operation with different authorization or validation. A message recipient does not automatically inherit access to another module's record. Project access applies to search and aggregate results as well as direct record reads. Workflow editing and validation are separate from executing a step under a grant.

## Proposed solution

| Issues | Server behavior | Regression evidence |
| --- | --- | --- |
| #10597 | Revalidate retained grants on execution-changing edits. Require the editor of an ungranted definition to be its original creator or assign an authorized grant; unattended `CALL_API` / `INVOKE_AGENT` execution no longer falls back to the creator and fails closed without a declared `grantedFeatures` grant (superseded by #13891). | Definition edit and grant authorization suites |
| #9147, #10617 | Require the advance feature for manual transitions and the update-context feature for context changes. Check the current phase before advancing. Evaluate start rules in validation mode with actions disabled. | Advance route, validate-start, and workflow-step integration coverage |
| #10618, #10608 | Project published milestone data at the browser SSE boundary. Propagate internal ancestry for child workflows, with cycle rejection and a maximum depth of 16. | SSE stream and workflow step handler suites |
| #10607 | Resolve structured JSON template values without letting interpolated values modify the request structure. | Business rules action executor suite |
| #10622, #10691 | Check the record type's declared viewer permissions before resolving its preview or returning a stored snapshot. | Message detail route and recipient permission integration |
| #10619, #10685, #10600 | Check the locked entry for report closure before segment changes. Check linked projects in report operations. Apply live project access to aggregate widgets and search results. | Staff project access, report, segment, dashboard, and search coverage |
| #10616 | Restrict advanced filters and unmapped client sorts to projected and explicitly permitted fields. Keep custom-field dispatch and protect native columns from custom-field aliases. Apply authorization inside routes that consume filter trees themselves. | CRUD factory and module route tests, Staff time-entry permissions integration |
| #10610 | Restrict index clear and purge to permitted organizations. Require unrestricted authority to recreate the whole index. | Reindex route and indexer scope suites, maintenance role integration |
| #10611 | Resolve new Sales status entries in the owning tenant and organization, including cached values. Reject invalid selections before they replace a stored value. | Sales command and lookup suites, order status integration |
| #7828 | Recheck the invitation deadline at runtime and cap token issuance and renewal at that deadline. | Public Forms principal and invitation integration |
| #10613 | Reserve the existing external email quota before provider delivery, with a refusal that releases the send claim. | Quota and Inbox Ops send route suites |

## Architecture and data models

The batch reuses the existing RBAC service, scoped record reads, report locks, and Messages quota store. Purpose-specific field policy and provider capabilities are additive. Workflow ancestry is internal optional instance metadata. No schema migration or backfill is required.

Staff dashboard authorization uses a bound server-only SQL predicate supplied by the existing interceptor metadata path. Project and organization restrictions remain conjunctive with the requested widget filters. Report visibility requires at least one permitted project and no forbidden project through scoped `EXISTS`/`NOT EXISTS` subqueries, rather than materializing historical report IDs. The same predicate participates in cache identity and aggregate, currency and encrypted-group source queries. The public widget request schema strips client-supplied predicates; only registered server interceptors can supply one.

## API contracts

Protected message object results use the existing nullable preview and snapshot fields. Both signed-in message reads and access-link reads require the linked record type's explicit view policy before returning stored snapshots. Search clear and purge use an explicit scoped provider capability, and tenant index recreation returns 403 to organization-restricted actors. The CRUD factory rejects advanced filters on unavailable fields with 400 and falls back to the configured sort when the requested field is unavailable. Full exports continue honoring the route's visibility predicate. Staff time-entry widgets enforce timesheet and project grants per organization, and report reads and mutations verify access to every linked project.

`POST /api/search/reindex` retains `409` for an existing fulltext job. Its formerly required `lock` object is now absent when the caller cannot see that job's organization scope; authorized progress keeps the existing object shape. The omitted job action, start time and counts would themselves disclose foreign progress if retained during a compatibility bridge.

## Migration & Backward Compatibility

- Review custom workflows and roles. Grant `workflows.instances.advance` only to roles that may progress manual steps, and retain the separate context-update permission. Approval, task completion, and signal flows use their existing dedicated paths. Have the creator update older ungranted workflows, or assign a grant through an authorized editor. For unattended `CALL_API` / `INVOKE_AGENT` runs (event triggers, error handlers, process event/schedule starts, or legacy instances without `initiatedBy`), declare an explicit `grantedFeatures` execution grant — ungranted definitions no longer fall back to `definition.createdBy` (#13891).
- Browser milestone listeners can use the instance identifier and milestone metadata. Load authorized details through the workflow API. Internal persistent handlers retain full milestone data.
- Integrators can configure `list.advancedFilterFields` to admit additional public fields outside the projection. Declared `sortFieldMap` selectors remain available. Fulltext providers can add `clearOrganization` for org-scoped maintenance.
- Fulltext reindex clients must guard access to `response.lock` on `409` and show the generic conflict error when progress is hidden. Operators must deploy updated custom clients first, audit previously retained foreign-job progress and verify both foreign-progress refusal and unchanged authorized progress. Restoring the foreign object through a flag, bridge or rollback would restore the disclosure. This narrow STABLE API-response exception is recorded separately in `BACKWARD_COMPATIBILITY.md`; named core-team acknowledgment remains required and pending, independently of the FROZEN milestone-event exception.
- Use status entries belonging to the target Sales organization and redeem a new Forms token after extending an expired invitation. Enable the Messages quota provider for outbound Inbox Ops replies and handle 429 for budget exhaustion and 503 for provider unavailability.
- Treat message previews and snapshots as nullable and verify that custom linked record types declare their viewer requirements.

## Risks and verification

Coverage checks permitted and denied scope, ordinary valid transitions, expired invitation handling, and safe retries. Shared filter configuration can affect custom routes with virtual query fields. Provider overrides can retain tenant-wide maintenance and must explicitly implement scoped deletion to support delegated maintenance. The SSE projection is covered in local delivery and before the browser-only cross-process envelope is serialized. Internal payloads stay available to subscribers.

### Review regression coverage

- The generated-app activation fixture imports the built Messages registrar with native Node. The Messages integration exercises owner and manager leave-request previews alongside the same-organization recipient boundary.
- The workflow API integration checks retained-grant changes, original-author edits, foreign-organization edits and independent manual-advance and context-update grants.
- The Staff API integration checks project membership through search, single and batch dashboard requests, report sheet/export/close/unlock, and a segment write concurrent with report close.
- The Staff widget regression creates and removes 20,001 owned historical reports, then verifies a small single/batch report count still succeeds while a mixed-project report remains hidden. Query-builder tests preserve authorization in currency and encrypted-group reads, and the route regression rejects client-supplied raw scope predicates.
- The fulltext integration uses Meilisearch to verify that an organization-scoped maintenance role can purge one entity and clear its organization without removing another organization's records.

## Changelog

- 2026-12-25 — Updated #10597 workflow unattended-actor note to align with #13891 (ungranted definitions no longer fall back to `definition.createdBy` for unattended `CALL_API` / `INVOKE_AGENT` execution).
- 2026-12-08 — Applied review findings on Staff project authorization, workflow advancement and milestone delivery, filter scoping, linked message snapshots, outbound quota subjects, and search maintenance and progress.
- 2026-12-07 — Replaced historical report-ID enumeration with scoped server-only SQL predicates; added large-history, query-path and client-injection regressions from review #11886.
- 2026-12-07 — Documented the reindex conflict progress removal, client/operator migration and separate pending named security-exception acknowledgment from review #11886.
- 2026-12-07 — Implemented the server-side authorization, query filtering, and execution boundary fixes in one batch.
