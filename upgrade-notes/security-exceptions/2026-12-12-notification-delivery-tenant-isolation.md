---
surface: GET/POST /api/notifications/settings
classification: STABLE
pr: 9809
spec: .ai/specs/2026-11-18-notification-delivery-tenant-isolation.md
---

## Notification delivery tenant isolation (2026-12-12)

Global writes and arbitrary external links permit cross-tenant tampering; retaining the old behavior as a bridge retains the vulnerability. Tenantless reads now return 403. POST also rejects disabling the in-app database channel and malformed or CR/LF mailboxes with 400.

The named human maintainer waiver of deprecation steps 1–3 remains pending. Automation has not supplied or inferred that approval. Protected personal QA also remains required on the exact head.

Client and operator migration instructions are retained in [the upgrade note](../unreleased/2026-12-12-notification-delivery-tenant-isolation.md), including operator auditing of existing global settings and client adoption of authenticated tenant scope, trusted origins and valid mailbox values. No data migration is performed.
