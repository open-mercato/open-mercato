---
pr: 12768
spec: .ai/specs/2026-10-21-attachments-transfer-max-ids.md
---

## Attachment transfer batch size (#12768)

`POST /api/attachments/transfer` accepts up to 100 IDs in `attachmentIds`. A larger request returns `400` before transferring any attachments.

**Clients.** Split larger batches into requests of at most 100 IDs. Backend pages can use `transferAttachmentsInChunks` from `@open-mercato/core/modules/attachments/lib/transferClient`.

**Operators.** Review access logs for new `400` responses on this route after upgrading and update the affected integrations. The change requires no data migration.

The named Emergency Security Exception acknowledgment is pending. See the [compatibility rationale](../../.ai/specs/2026-10-21-attachments-transfer-max-ids.md#migration--backward-compatibility).
