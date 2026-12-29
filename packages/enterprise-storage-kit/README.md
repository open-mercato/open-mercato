# Enterprise Storage Driver Kit

`@open-mercato/enterprise-storage-kit` is the internal authoring kit and conformance test suite shared by Open Mercato Enterprise cloud storage drivers (`cloudflare-r2`, `gcs`, `azure-blob`, and licensed custom Enterprise drivers).

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## What this package provides

- **Enterprise activation gate**: `assertEnterpriseStorageEnabled()` enforcing `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed with `StorageDriverError('edition_unavailable')`.
- **Canonical tenant+namespace key-scope helpers**: `buildStorageObjectKey()`, `assertStorageKeyScoped()`, `assertStorageListPrefixScoped()`, and `filterScopedObjects()` enforcing `{pathPrefix}{namespace}/org_<orgId>/tenant_<tenantId>/<ts>_<uuid>_<safeName>` isolation.
- **Hardened SSRF endpoint guard**: `assertStaticallySafeStorageEndpoint()`, `assertSafeStorageEndpoint()`, and `safeStorageFetch()` with DNS resolution validation, blocking loopback, RFC1918, link-local, cloud metadata (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`), IPv4-mapped IPv6, and HTTP redirects (`OM_STORAGE_ALLOW_INTERNAL_ENDPOINTS=true` opt-in).
- **Custody file validator**: `assertSafeCustodyFile()` enforcing `0600` (or stricter owner-only) non-symlink regular files for cloud credential key files.
- **Streaming temp file helper**: `toLocalPathFromStream()` creating `0700` temp directories and `0600` temp files with atomic cleanup on error and returned `cleanup()`.
- **Zero-SDK SigV4 streaming client**: `SigV4StorageClient` supporting `PutObject` with `If-None-Match: *`, 8 MiB multipart uploads with abort-on-error, `deletePendingUpload` (`ListMultipartUploads` + `AbortMultipartUpload` + `DeleteObject`), `GetObject` (buffer and stream), `DeleteObject`, `ListObjectsV2`, `HeadBucket` probe, and SigV4 query-string presigning (`getSignedUrl`).
- **Conformance suite** (`@open-mercato/enterprise-storage-kit/conformance`): re-exports and extends `describeStorageDriverContract()` from `@open-mercato/shared/lib/storage/testing`.

## License

Commercial software — see [LICENSE.md](LICENSE.md) and the [Enterprise README](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).
