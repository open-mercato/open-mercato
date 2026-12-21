---
pr: 12996
surface: "Legacy Sync Excel owner access on generic attachment APIs (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Historical Sync Excel upload protection (#8763)

Existing `sync_excel:upload` owners need durable authorization when their module is disabled during an upgrade. Without the named resolver requirement, the generic host can authorize historical rows without checking their live owner. Keeping that behavior through a bridge would preserve the authorization gap. The backfill applies only to partitions that can serve historical primary or assigned Sync Excel owners and preserves existing resolver requirements.

A named core-team acknowledgment is pending for this replacement. See the [source review](https://github.com/open-mercato/open-mercato/pull/9879#pullrequestreview-6310949789), [upgrade instructions](../unreleased/2026-12-17-sync-excel-attachment-protection.md), and [compatibility rationale](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#private-parent-authorization-extension-11942).
