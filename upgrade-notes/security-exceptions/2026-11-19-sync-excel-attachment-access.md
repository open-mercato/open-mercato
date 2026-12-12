---
pr: 9879
surface: "Generic attachment read APIs for sync_excel:upload (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-11-19-sync-excel-attachment-access.md
---

## Sync Excel upload access (2026-11-19, #8763)

STABLE §7: Generic attachment routes bypassed `sync_excel.view` for `sync_excel:upload` attachments; they now require it plus a live upload row in the attachment's tenant and organization. A deprecation bridge would keep the disclosure.

Named human maintainer waiver of deprecation steps 1–3 is pending. See the [upgrade guide](../unreleased/2026-11-19-sync-excel-attachment-access.md#sync-excel-attachments-enforce-upload-view-permission-8763) and [compatibility rationale](../../.ai/specs/2026-11-19-sync-excel-attachment-access.md#-migration--backward-compatibility).
