## Reconcile historical Akeneo attachment sizes

Akeneo imports from before [#7566](https://github.com/open-mercato/open-mercato/pull/7566) can overstate or understate the size charged to a tenant. The operator script checks the size of locally stored files tied to active Akeneo mappings and corrects the attachment size used by tenant quota. It reports when the attachment's stored driver differs from its partition's current driver. A verified local file keeps its `local` driver. The script leaves the bytes, MIME type and other metadata alone.

Run the script from a checkout of this release with dependencies installed. Use a database operator session for the intended database with `DATABASE_URL` supplied through the deployment environment. Pause attachment writes and workers for the maintenance window and back up the database and volume before applying. Specify one tenant, one organization, and the absolute path to the historical **partition directory**, including any configured partition-root override.

```bash
node packages/sync-akeneo/scripts/reconcile-attachment-sizes.mjs \
  --tenant TENANT_UUID --org ORG_UUID --partition productsMedia \
  --root /path/to/attachment/storage/productsMedia
```

The preview prints changes and unresolved attachment IDs as JSON lines, followed by totals. After reviewing the output, repeat with `--apply`. The update can be rerun and has no effect on a size that already matches. Repeat for `privateAttachments` if the organization imported files into that partition, using its corresponding historical root. Missing, unreadable, out-of-scope, and oversized files are left untouched and result in exit code 2. A driver mismatch by itself is informational. Review any unresolved rows and rerun after restoring the correct volume or resolving the reported issue.

No schema migration or startup configuration change is required.
