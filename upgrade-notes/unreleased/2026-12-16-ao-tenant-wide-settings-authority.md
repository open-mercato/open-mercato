---
pr: 12800
---

## Tenant-wide agent settings need tenant-wide authority (#12800)

No database migration.

- Auto-approval, trace capture, OTel export, web search and model price overrides are stored once per tenant and apply to every organization in it. Changing them now requires the write feature in **every** organization of the tenant (or a super admin, or a role/user ACL with no organization restriction). An administrator whose ACL is limited to some organizations keeps read access, but `PUT` on `/api/agent_orchestrator/{auto-approval,trace-capture,otel-export,web-search}/settings` and `POST`/`DELETE` on `/api/agent_orchestrator/pricing/overrides` now answer `403`. The settings screens show these values read-only with a short notice.
- An ACL that lists organizations explicitly must list every organization of the tenant that is not deleted, deactivated ones included, to keep write access. After you add an organization, extend those ACLs or the administrators lose write access until you do. An ACL with no organization restriction is unaffected.
- The settings `GET` responses add `canWrite` (the OTel export one also adds `canWriteContent`), `GET /api/agent_orchestrator/pricing/models` adds `canWriteOverrides`, and `GET /api/agent_orchestrator/pricing/history` adds `updatedAt` to each version. These fields are additive.
- Retiring a price override honours the optimistic-lock header: a retire sent with an older `updatedAt` answers `409`. Agent settings (`PUT /api/agent_orchestrator/agents/:id/settings`) and price-discrepancy reviews now check the version and write under a row lock, so two concurrent saves can no longer both pass the check.
- Web-search settings are saved through the new undoable command `agent_orchestrator.webSearchSettings.update`. The audit log entry, undo payload and redo input store adapter credentials as a placeholder, never the values. A save that replaced an adapter credential cannot be undone (`409`); save the previous settings again instead. If the stored settings cannot be read, the save now fails instead of overwriting them.
- Module code that imported `hasAutoApprovalWriteAccess` or `hasTraceCaptureWriteAccess` from `@open-mercato/enterprise/modules/agent_orchestrator/commands/*` must now pass the tenant id string as the third argument, not a `{ tenantId, organizationId }` object. An old-style call returns `false`.
