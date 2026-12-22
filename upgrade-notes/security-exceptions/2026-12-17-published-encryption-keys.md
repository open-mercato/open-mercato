---
surface: Production runtime and full-app Compose configuration
classification: STABLE
waiver_by: pending
spec: .ai/specs/GDPR/2026-11-16-runtime-encryption-key-guard.md
---

## Published encryption keys

A production process exits before servicing traffic or jobs when an effective encryption key is published in the repository. Anyone with the published value could decrypt data protected by it. A compatibility window that continues accepting that value preserves the vulnerability. The development launcher explicitly marks its child processes as development deployments, and `mercato server start` clears that marker.

Use the [replacement runbook](https://docs.openmercato.com/user-guide/encryption#replace-a-published-key) and the [upgrade note](../unreleased/2026-12-17-runtime-encryption-key-guard.md) to migrate data and configure the required production Compose credentials and demo mode. Named core-team approval is required before merge.
