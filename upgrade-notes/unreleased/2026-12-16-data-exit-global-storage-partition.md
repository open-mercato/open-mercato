---
pr: 12644
---

## Data exit: archives use only the global `data_exit` storage partition (#12644)

No database migration. `data_exit` has not been in a tagged release yet, so this affects only installs running `main` or canary builds.

- **Behaviour change.** Data exit archive parts are written, downloaded, swept and erased only through the global `data_exit` attachment partition (`tenant_id` and `organization_id` empty). Organization- or tenant-scoped `data_exit` rows and per-organization storage credentials are no longer used.
- **Behaviour change.** The global `data_exit` partition must stay private. If it is public, every export, download, expiry sweep and erasure fails with `storage_unavailable`. A superadmin can fix it with `PUT /api/attachments/partitions` and `isPublic: false`.
- **Behaviour change.** Uploads through `POST /api/attachments` can no longer target the `data_exit` partition, either with the `partitionCode` form field or through a custom field's `partitionCode`; they return `400`.
- **Behaviour change.** Organization- or tenant-scoped `data_exit` and `formLogos` rows can be deleted again when no attachment uses them. The global rows of those codes stay protected.

**Action if you created a scoped `data_exit` partition or per-organization storage credentials for it:**

1. Before deploying, have users download the archives they still need, then delete those runs' archive files from the organization's storage yourself. After the upgrade, downloads from those runs fail, and the expiry sweep marks their parts deleted without removing the files from the organization's storage.
2. Configure the storage driver and credentials of the global `data_exit` partition.
3. Make sure the global `data_exit` partition is private.
4. Delete the now unused scoped `data_exit` partition rows.
