---
pr: 11942
---

## Private attachment parent authorization (#11942)

Clients can receive 403 or policy-dependent 404 responses from private attachment file, image, metadata and mutation endpoints, and see fewer rows in library, search or attachment service results. Attachment permissions alone no longer grant access to private files with an unknown or inaccessible parent. Handle denied downloads and missing rows. For custom modules using private attachments, register a scoped owner resolver using `data/attachment-access.ts` for the stored entity ID. For generated custom entities, configure the appropriate records permissions. The customer and sales-note aliases follow the concrete customer kind or sales-note document context. Sync Excel upload reads require `sync_excel.view`, and deletion requires `sync_excel.run`.

Uploads now require permission to manage the primary owner and any supplied assignment destinations before storing bytes. A read-only parent grant does not authorize an upload. The current uploaded sidebar logo remains available for inline rendering by authenticated users in its organization without granting general organization-file access.

Operators should inventory private attachment owner IDs and affected integrations before rollout, deploy owning modules with regenerated registrations, and review scoped role grants. Verify access with an authorized account and with an attachment-only account. Existing attachment bytes and links stay stored. An unresolved legacy owner may need a resolver for its historical entity ID or a reviewed reassignment to a valid, scoped owner before clients can access its files. The old attachment-only access path exposed private files and allowed unauthorized mutations. Roll forward with the correct registration and role configuration.
