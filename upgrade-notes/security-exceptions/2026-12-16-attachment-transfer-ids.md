---
pr: 12768
surface: "POST /api/attachments/transfer attachmentIds (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-21-attachments-transfer-max-ids.md
---

## Attachment transfer batch size (2026-12-16)

Accepting an unbounded `attachmentIds` array allows a caller with `attachments.manage` to create unbounded work in a single request. A deprecation bridge that accepts the old input would keep that exposure during the deprecation period.

The route returns `400` for batches over 100 IDs before loading or moving any attachments. Clients can split larger batches into requests of at most 100 IDs. Operators can use access logs to identify clients that need updating.

The named core-team waiver is pending. See the [upgrade note](../unreleased/2026-12-16-attachment-transfer-ids.md) and [compatibility rationale](../../.ai/specs/2026-10-21-attachments-transfer-max-ids.md#migration--backward-compatibility).
