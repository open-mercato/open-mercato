# Sales audit snapshot storage

Issue [#2980](https://github.com/open-mercato/open-mercato/issues/2980) identified two independent sources of audit-log growth. Enterprise retention now uses the owning audit-log pruner and the per-tenant `audit_logs.retention.actionLogDays` setting under the [privacy retention contract](capabilities/privacy-retention-contract.md). The published Sales document commands still write identical before and after graphs twice, once in the snapshot columns and again inside `command_payload.undo`.

## Change

Write each graph once for Sales document commands whose undo envelope contains only the same `before` and `after` graphs as the snapshot columns. Keep the existing redo input, audit metadata and stored snapshot shape. The existing `extractUndoPayload` path reads the snapshot columns when an undo envelope is absent and continues to read older log entries containing the original envelope.

This applies to order and quote update and delete, individual line and adjustment upsert and delete, and invoice and credit memo creation, update and deletion. Order and quote creation and bulk order line writes carry stable line identities in their undo envelope. Quote conversion carries quote and order fields in its existing envelope. Those readers require the existing layout for rolling-version compatibility.

## Verification

- Characterize the stored before and after record and the registered command's undo and redo result on synthetic fixtures before changing the writer.
- Exercise order and quote update, line and adjustment changes, and delete and restore against the real command bus and PostgreSQL. Verify the logged snapshots, undo token and redo input as well as record state after replay.
- Check invoice and credit memo snapshot-only creation, update and deletion and read pre-change undo envelopes in the same suite. Re-run existing order and quote create and bulk-line replay tests to check stable line identities.
- Compare serialized command payload sizes using the same synthetic snapshots. Inspect supported patch branches independently.

## Compatibility

The change is local to Sales log metadata. It adds no migration and keeps the existing command IDs, routes, audit API shape, scoped mutations and replay guards. Existing supported readers already accept both stored forms. Previously persisted entries are left in place.

## TLDR & Overview

Reduce newly written Sales audit payloads by removing only redundant undo graphs. The snapshot columns remain the source of the graph; the existing shared reader provides compatibility. This is a writer optimization, not a new storage service.

## Problem Statement

For the commands listed above, `command_payload.undo.before` and `command_payload.undo.after` duplicate the corresponding snapshot columns. Large documents therefore amplify audit storage without adding replay information. Retention and historical-row compaction are separate concerns and are not changed here.

## Proposed Solution & Architecture

Change only eligible `buildLog` implementations in `packages/core/src/modules/sales/commands/documents.ts`. Preserve `snapshotBefore`, `snapshotAfter`, action labels, resource and tenant/organization metadata, and the command bus's `__redoInput` envelope. Keep `packages/shared/src/lib/commands/undo.ts` and the audit log service unchanged.

Eligibility is structural: remove the undo envelope only when its keys are a subset of `before` and `after` and its values are the identical graphs written to the snapshot columns. An envelope carrying `lineIds`, `quote`, `order`, or any other replay metadata remains unchanged. Do not introduce generic audit compaction or deduplication infrastructure.

## Data Models & API Contracts

No entity, table, column, privacy classification, public type, command ID, event ID, DI key or HTTP contract changes. Existing snapshot serialization, encryption, scoped mutations and replay guards remain in force. There are no new monetary values or user-facing strings.

There are no new endpoints or UI routes in this design. The existing document command consumers continue to invoke the same command IDs; tests exercise those registered commands and the actual command bus/audit persistence boundary. API and UI behavior must remain identical, including errors and authorization.

## Acceptance Criteria

1. Every eligible new log stores each available graph once in its snapshot column and does not repeat it in `commandPayload.undo`. Absent before/after graphs retain their current null/absent semantics.
2. With the same synthetic snapshots and redo input, the serialized command payload is smaller by the removed undo envelope. Report actual byte counts; do not claim a fixed percentage reduction for whole rows or databases.
3. Persisted snapshot graphs, undo tokens, redo input, action labels, command IDs and tenant/organization metadata are unchanged.
4. The real command bus can undo and redo the covered document operations after reading their logs back from PostgreSQL; old envelope-bearing fixtures produce the same restored state.
5. Create, bulk-line and conversion envelopes retain all auxiliary fields and stable identities. Their existing regression tests continue to pass.

## Implementation & Integration Coverage

Ship characterization and PostgreSQL regression coverage with the implementation, using synthetic, self-contained fixtures and teardown. Prefer the existing Sales command test suites rather than adding a second harness.

- Cover order/quote updates and deletes, individual line upsert/delete and adjustment upsert/delete. Assert both logged representation and the complete undo/redo document state.
- Cover invoice/credit memo creation, updates and deletion, including one-sided snapshots and delete/restore behavior.
- Exercise a legacy envelope-bearing row and a new snapshot-only row through `extractUndoPayload` and the command bus. Include database JSON round-tripping, not only direct `buildLog` calls.
- Re-run order/quote create, bulk order line and quote conversion replay coverage; assert their extra envelope keys survive unchanged.
- Use existing affected API/UI regressions for document editing, deleting/restoring and undo/redo as compatibility checks. If implementation changes an API path or a UI flow beyond log metadata, enumerate and cover that surface in the implementation PR before approval.
- Retain wrong-scope and stale-state rejection in the relevant command fixtures. This optimization must not relax existing authorization or replay guards.

## Risks & Impact Review

| Failure scenario | Severity / affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Removing an envelope with additional keys loses replay identities | High / create, bulk-line or conversion replay | Limit changes to proven snapshot-only writers; assert excluded envelopes and replay results | New writers require the same eligibility review |
| A deployed reader cannot consume snapshot-only rows | High / rolling deployment or rollback | Verify the existing fallback in every supported target branch before changing its writer; test old and new representations | Unsupported historical releases are not assumed compatible |
| JSON round-trip or one-sided snapshots change replay state | High / document restoration | PostgreSQL command-bus tests compare before/after and restored graphs, including create/delete | Test fixtures cannot represent every customized installation |
| Payload metrics overstate storage savings | Low / operational expectations | Compare the same synthetic graphs and distinguish payload bytes from complete row/database size | Existing rows and retained redo input remain unchanged |

## Rollout, Rollback & Observability

Deliver tests and writer changes together after the spec is approved. Inspect supported patch branches independently: do not infer compatibility from main. Do not backport the writer change to a reader that lacks the fallback. No data migration, background job, retention change or rewrite of stored rows is required.

Rollback restores the former writer; both old and newly written rows remain readable by the supported readers verified above. Record the payload byte comparison in the implementation PR and inspect existing command/audit failures during rollout. Do not log full customer document graphs as measurement evidence. Existing retention and privacy controls continue to own the stored snapshots.

## Migration & Backward Compatibility

The existing snapshot fallback is the compatibility bridge. Keep public API response fields, snapshot shapes and persisted historical entries intact; this spec authorizes removal only of redundant internal Sales log metadata. Before implementation, check consumers of the affected envelopes and stop if a consumer requires their exact redundant layout. Such a consumer requires a compatibility design rather than a silent removal.

## Final Compliance Report

- Scope: Sales command log writers and their tests; shared command and audit services remain unchanged.
- Contracts: no migrations, new endpoints or renamed public surfaces; old and new persisted forms remain readable.
- Security/privacy: tenant and organization guards, encryption and retention behavior remain unchanged; synthetic fixtures avoid personal data.
- Delivery: this PR is design-only. Acceptance and integration evidence are requirements for the implementation, not claims that it has shipped.

## Changelog

- 2026-12-20: Defined snapshot-only Sales log storage and verification scope; added explicit eligibility, acceptance, failure, compatibility and rollout criteria during review.
