import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `backups` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * `denyFields`, no `includeTenantSharedRowsInOrgScope`, and explicit exclusion
 * only for `backups:backup_run` whose table `backup_runs` is already policy-
 * exempt globally in Data Exit's `GLOBAL_TABLES`).
 *
 * Table & operational artifact classification:
 * - `backups:backup_run` (`backup_runs`): instance-scoped whole-database backup
 *   execution ledger with no `tenant_id` or `organization_id` column. Tracks
 *   cluster-wide physical backup archives (`storage_prefix`,
 *   `storage_target_fingerprint`, `storage_provider_id`, `manifest_sha256`,
 *   `recipient_set_fingerprint`), local recovery workspaces
 *   (`recovery_workspace`), deletion claims (`deletion_claim`), execution/verify
 *   attempt ownership, and superadmin trigger metadata spanning every tenant in
 *   the PostgreSQL cluster. Excluded from both standard and `gdpr_return`
 *   tenant/organization exports to prevent cross-tenant and host-infrastructure
 *   disclosure.
 *
 * External object & attachment audit:
 * - Encrypted whole-database backup archives stored on pluggable backup storage
 *   providers (local/S3/custom), temporary local recovery workspaces, and
 *   rotation-verification journals/reports are cluster-wide disaster-recovery
 *   artifacts spanning all tenants — never tenant-owned files and explicitly
 *   excluded from `gdprReturn.externalObjects`.
 * - This module owns no `attachments:attachment` rows or tenant-owned storage
 *   files.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'backups:backup_run': {
      reason:
        'Instance-scoped whole-database backup execution ledger and operational run metadata without tenant ownership; spans all cluster tenants and is excluded from tenant exports.',
    },
  },
}

export default dataExit
