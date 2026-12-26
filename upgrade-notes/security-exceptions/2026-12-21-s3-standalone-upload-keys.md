---
pr: 13578
surface: "Standalone S3 upload custom key contract (STABLE API)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-07-10-atomic-storage-quota-reservations.md
---

## Emergency security exception: standalone S3 upload key scope (#2387)

- **Contract and compatibility impact:** The optional custom `key` on `POST /api/storage-providers/s3/upload` must use `[pathPrefix/]uploads/org_<orgId>/tenant_<tenantId>/<object-name>` with valid path segments. Existing stored objects retain their original paths; ordinary server-generated keys and the response schema remain supported.
- **Qualifying rationale:** Accepting arbitrary top-level namespaces or malformed/leading-slash/traversal `key` overrides on the standalone upload route allows an uploader to place objects outside the prefix-scoped tenant quota scan and bypass per-tenant quota enforcement without scanning the entire shared bucket. Retaining the old acceptance path through a deprecation bridge, flag, or toggle would keep that quota-bypass vulnerability exploitable throughout the deprecation window.
- **Client and operator migration:** See `upgrade-notes/unreleased/2026-12-21-s3-standalone-upload-keys.md`.
- **Core-team approval:** Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-26 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13578#issuecomment-8093839679)).
