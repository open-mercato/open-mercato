# Enterprise Backup Storage Driver Kit

`@open-mercato/enterprise-backup-storage-kit` is the internal authoring kit and conformance test suite shared by Open Mercato Enterprise backup storage drivers (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`, and licensed custom Enterprise drivers).

Part of the [Open Mercato Enterprise Edition](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).

## What this package provides

- **`describeBackupStorageDriverContract()`**: Shared Jest conformance suite validating Contract v1 behavior (`uploadFile`, `downloadFile`, `downloadArtifact`, `listUploadedPaths`, `verifyUploadedChunk`, `deleteArtifact`, `probe`, path-traversal refusal, and secret scrubbing).
- **Zero-SDK SigV4 streaming client**: Used by S3-compatible Enterprise drivers (such as Cloudflare R2) with streaming SHA-256 verification and multipart upload support.
- **Custody & path-containment primitives**: `assertPrivateCustodyFile()` (`0600` non-symlink checks), `ensurePrivateDirectory()` (`0700`), `ensureContainedLocalPath()`, `writeStreamToPrivateFile()` (enforcing `maxDownloadBytes` and disk reserve), and `computeCanonicalTargetFingerprint()`.
- **Enterprise activation gate**: `requireEnterpriseBackupStorageEnabled()` enforcing `OM_ENABLE_ENTERPRISE_MODULES` and `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`.

## Related documentation

- [Open Mercato Enterprise Edition & Subscription](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md)
- [Enterprise Backup and Recovery Operator Guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx)
- [Pluggable Backup Storage Providers Specification](../../.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md)

## License

Commercial software — see [LICENSE.md](LICENSE.md) and the [Enterprise README](https://github.com/open-mercato/open-mercato/blob/main/packages/enterprise/README.md).
