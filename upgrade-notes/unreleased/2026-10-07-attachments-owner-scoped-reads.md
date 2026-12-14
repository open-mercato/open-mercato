---
pr: 9682
spec: .ai/specs/2026-10-06-attachments-owner-scoped-reads.md
---

## Pay link logos and owner-scoped attachment reads (#9682)

No database migration.

The public pay payload (`GET /api/checkout/pay/{slug}`) used to set `logoPreviewUrl` to
`/api/attachments/image/{id}`, which refuses anonymous reads of tenant-scoped files, so an uploaded
logo never showed on a published pay page. When a logo attachment is set, `logoPreviewUrl` is now
`/api/checkout/pay/{slug}/logo` (with `?preview=true` on a preview), a new public route that serves the
640×240 raster rendition of the link's own logo; a preview of it is limited to the caller's tenant
and organization. The payload's shape is unchanged; a custom pay page that renders `logoPreviewUrl` gets
the fix without changes. One that built the image-route URL itself from `logoAttachmentId` should
switch to `logoPreviewUrl`.

`AttachmentService` gained an optional `readScopedForOwner(input)` method and the exported
`ReadScopedAttachmentForOwnerInput` type, for module code that publishes its own files without a
signed-in user. It is pinned to `expectedPartitionCode`, or, when that is omitted, to the
partition the upload route uses by default for the owner entity. Its optional `rendition` returns a
resized raster through the same pipeline as
`GET /api/attachments/image/{id}`, which now lives in `attachments/lib/imageRendition`. The image
route returns `422` with a localized error for stored images Sharp cannot decode.
Clients should stop retrying `422`. Other rendering failures still return `500` and report telemetry.
The OpenAPI response and the optional service method and rendition exports are additive. A third-party
`AttachmentService` implementation does not need to add the method; the pay
link logo route returns `404` when the method is absent. See
[the spec](../../.ai/specs/2026-10-06-attachments-owner-scoped-reads.md).
