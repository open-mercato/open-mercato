---
surface: "Undo and redo of historical action log entries containing credential payloads"
classification: STABLE
waiver_by: pending
spec: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md
---

## Historical audit credentials

Existing command payloads can contain passwords, tokens or hashes. Preserving replay for these entries during a deprecation period would keep the credentials available to readers and replay handlers. Encryption at rest still allows the application to recover them.

The migration clears the payload and undo token only for the six resource kinds listed in the [upgrade note](../unreleased/2026-12-17-audit-credential-cleanup.md). It preserves snapshots and unrelated entries. Operators must stop old writers before migrating. Clients must use the original business operation with fresh input if they need to repeat a stripped action.

Named core-team approval is pending.
