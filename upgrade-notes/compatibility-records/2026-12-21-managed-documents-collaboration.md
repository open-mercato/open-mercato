---
kind: compatibility-record
---

## Documents collaboration startup and recovery (2026-12-21)

[Issue #13685](https://github.com/open-mercato/open-mercato/issues/13685) adds the optional `collaborationStatus` field to `GET /api/documents/[id]/collab-token` (§7). The editor accepts older responses without the field. The nullable URL, token, capabilities and generation semantics remain compatible.

The `documents doctor` command (§12) is additive. Standalone projects retain `documents:collab` and the existing public URL setting. Managed development is an opt-in for existing installations and the default for new Documents-enabled templates. Production requires explicit selection for managed startup. See the [specification](../../.ai/specs/2026-12-21-managed-documents-collaboration.md) for mode selection and rollback.
