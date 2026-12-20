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
