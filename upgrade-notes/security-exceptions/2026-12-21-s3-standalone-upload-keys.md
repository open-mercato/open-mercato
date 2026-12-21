---
pr: 13578
surface: "Standalone S3 upload custom key contract (STABLE API)"
classification: STABLE
spec: .ai/specs/2026-07-10-atomic-storage-quota-reservations.md
---

## Requested emergency security exception: standalone S3 upload key scope (#2387)

- **Contract and compatibility impact:** The optional custom key on the standalone multipart S3 upload must use the active upload namespace. Existing stored objects retain their original paths; ordinary server-generated keys and the response schema remain supported.
- **Reason for exception request:** Consistent tenant-scoped key validation and quota accounting require removing the unsupported legacy key acceptance from the upload contract. Keeping the old acceptance path during a bridge period would retain the security concern that this repair addresses.
- **Client and operator migration:** See `upgrade-notes/unreleased/2026-12-21-s3-standalone-upload-keys.md`.
- **Core-team approval:** Pending explicit named human sign-off in PR #13578. This record requests the exception and does not record approval.
