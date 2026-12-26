## Protect staff addresses and support requests

Apply the staff migration before deploying the new writers. It adds a nullable JSONB column for coordinates and extends existing encryption maps for addresses, job histories, activities, comments, tasks and customer snapshots. The numeric coordinate columns remain readable for existing records. The address API still exposes numeric latitude and longitude.

1. Back up the affected tenant and verify that tenant encryption and the key service are available. Restart workers after the migration to pick up the new maps.
2. Run the **Encrypt coordinates** upgrade action for each organization with legacy staff addresses. It moves coordinates only when a sealed value is ready. An unavailable key, a missing map or a concurrent change aborts the transaction. Resolve the cause and retry.
3. For historical plaintext fields, leave `TENANT_DATA_ENCRYPTION_OLD_KEY` unset. Preview with `yarn mercato entities rotate-encryption-key --tenant <tenantId> --dry-run` and review the scope. Run the same command without `--dry-run` and repeat the preview to verify completion.
4. Rebuild the tenant's query and search projections with `yarn mercato query_index reindex --tenant <tenantId> --force` and, where search is enabled, `yarn mercato search reindex --tenant <tenantId> --force`. Let the indexing jobs finish before verifying task title searches and address reads.

Keep the new column and map entries when rolling back application code. Older builds cannot read the protected coordinate column. Restore the matching backup if a full rollback is required.
