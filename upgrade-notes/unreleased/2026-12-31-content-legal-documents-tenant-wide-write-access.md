---
pr: 14679
---

## Legal document writes require all-organization access (#14679)

No database migration.

- Creating, updating, deleting, publishing, and replaying (undo/redo) tenant-scoped legal documents (`POST`/`PUT`/`DELETE /api/content/legal-documents`, `POST /api/content/legal-documents/:id/publish`, and `content.legal_documents.{create,update,delete}` commands/replay) now require unrestricted all-organization `content.legal_documents.manage` authority across the tenant via `requireTenantWideWriteAccess`.
- Administrators restricted to specific organizations and API keys bound to a single organization now receive HTTP `403` on these writes and replays instead of modifying tenant-wide legal documents. Read access (`GET /api/content/legal-documents`, `GET /api/content/legal-documents/current`, `GET /api/content/legal-document-domains`), verified superadmin instance-scope operations, and auth-less CLI imports (`mercato content import-legal-documents`) are preserved.
- Superadmin verification in `@open-mercato/content` (`resolveIsSuperAdminActor`) now always verifies live RBAC via `rbacService.loadAcl` instead of short-circuiting on a stale token `isSuperAdmin` claim.
- Compatibility: route URLs, HTTP methods, response fields, command IDs, and ACL feature IDs are unchanged. Operators delegating legal document authoring must assign an intentionally unrestricted role (or tenant-wide API key without a single-organization binding).
