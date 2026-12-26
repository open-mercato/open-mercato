---
pr: 4076
---

## StorageService signed-upload proxy URLs (#4076, #4837)

No database migration.

- `StorageService.getSignedUrl({ operation: 'upload', ... })` in `@open-mercato/storage-s3` returns an **application-relative one-time proxy route** (`/api/storage-providers/s3/signed-upload/<token>`) together with `reservationId`, rather than a direct S3 pre-signed URL. `POST /api/storage-providers/s3/signed-url` returns the same one-time proxy route resolved against the request origin.
- `operation: 'download'` continues to return an **absolute provider-signed URL** pointing directly to S3.
- Routing uploads through the one-time application proxy enforces atomic tenant quota reservations, reserved `size` upper bounds (`413`), dangerous executable and active-content MIME checks (`400`), and single-use token invalidation (`410`).
- **Required consumer updates:**
  - Any server/Node caller passing the returned upload `url` to `fetch()` or `new URL()` MUST resolve it against the application origin (`new URL(url, process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL)`) because relative paths fail `new URL(url)` and Node `fetch(url)` without a base.
  - Browser callers can `PUT` directly to `new URL(url, window.location.origin).toString()` without assuming an S3 host or S3-specific CORS rules.
  - Server-side callers that already have the bytes in memory should prefer `storageService.upload(...)` directly.
- See `apps/docs/docs/user-guide/storage-hub.mdx` ("Signed-upload proxy URLs vs. provider-signed download URLs") for full browser and server examples.
