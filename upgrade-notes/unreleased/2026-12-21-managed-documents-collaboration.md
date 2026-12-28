---
spec: .ai/specs/2026-12-21-managed-documents-collaboration.md
---

## Start Documents collaboration with the app

Upgrade the CLI and Documents packages together and run `yarn generate`. No database migration is needed. Existing installations keep their current behavior unless you opt in.

- For local development, set `DOCUMENTS_COLLAB_DEV_AUTO=true` with the mode and both URL settings empty, then run `yarn dev`. Clear legacy `DOCUMENTS_COLLAB_REDIS_URL` and `DOCUMENTS_COLLAB_PORT` defaults if you want single-node use and automatic port selection. New standalone templates already do this.
- For a single production process group, set `DOCUMENTS_COLLAB_MODE=managed`, an HTTPS `APP_URL` and a persistent, distinct `DOCUMENTS_COLLAB_JWT_SECRET_V2` of at least 32 UTF-8 bytes. Proxy WebSocket upgrades at `/documents-collab` to the private loopback port. Preserve the original Origin header and query string.
- For separate services, set `DOCUMENTS_COLLAB_URL` at runtime to the browser’s WebSocket URL. A configured URL selects external operation unless a mode is explicit. Legacy `NEXT_PUBLIC_DOCUMENTS_COLLAB_URL` still works. See the [deployment guide](../../packages/documents/README.md#run-a-separate-server) for Compose and Redis requirements.

Check `yarn mercato documents doctor` and verify **Live**, named cursors and two-way editing in separate browser profiles. Editors can use **Retry collaboration** after a failed initial connection. Resolve any pending save conflicts first.

To roll back, have editors synchronize or save recovery copies, drain the managed process and restart in `external` mode with the previous service or in `off` mode for single-user editing. Stored documents keep their format.
