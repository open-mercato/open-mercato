import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

/**
 * Data Exit declaration for the Enterprise `encryption_keys` module.
 *
 * Preserves standard Data Exit table-json behavior (no custom strategies, no
 * `denyFields`, no `includeTenantSharedRowsInOrgScope`, and explicit exclusions
 * only for the four Enterprise KMS tables already denied globally by Data
 * Exit's `DENIED_TABLES`).
 *
 * Policy exemptions (`exclude`, matching `DENIED_TABLES`):
 * - `encryption_keys:enterprise_kms_binding` (`enterprise_kms_bindings`):
 *   deployment-level Enterprise KMS binding metadata, allowed KEK references
 *   (`allowed_kek_refs`), driver/profile configuration, and maintenance fence
 *   state with no tenant ownership.
 * - `encryption_keys:enterprise_kms_scope` (`enterprise_kms_scopes`):
 *   deployment-wide KMS scope custody registry (`scope_kind`, `logical_key_id`,
 *   active key generation and wrapper revisions) spanning system and tenant
 *   scopes.
 * - `encryption_keys:enterprise_kms_dek_envelope` (`enterprise_kms_dek_envelopes`):
 *   wrapped data-encryption key material (`wrapped_dek_blob`), KEK references
 *   (`kek_ref`), context digests, and envelope metadata; cryptographic key
 *   material must never be exported.
 * - `encryption_keys:enterprise_kms_maintenance_checkpoint`
 *   (`enterprise_kms_maintenance_checkpoints`): operational KMS adopt/rewrap/
 *   rotate checkpoint state, cross-scope inventories (`scope_inventory`), and
 *   host-operator recovery artifact references (`recovery_artifact_ref`).
 *
 * External object & attachment audit:
 * - External KMS provider custody (AWS KMS, Vault, GCP KMS, Azure Key Vault,
 *   local master key) and offline operator recovery artifacts referenced by
 *   `recovery_artifact_ref` are cryptographic/host-operator artifacts — never
 *   tenant-returnable external objects (`gdprReturn.externalObjects` omitted).
 * - This module owns no `attachments:attachment` rows or tenant-owned storage
 *   files.
 */
export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'encryption_keys:enterprise_kms_binding': {
      reason:
        'Deployment-level Enterprise KMS binding metadata, KEK allowlists, and maintenance fence state are cryptographic infrastructure excluded from tenant exports.',
    },
    'encryption_keys:enterprise_kms_scope': {
      reason:
        'Enterprise KMS scope custody registry and key generation metadata are cryptographic infrastructure excluded from tenant exports.',
    },
    'encryption_keys:enterprise_kms_dek_envelope': {
      reason:
        'Wrapped data-encryption key envelopes (wrapped_dek_blob) and KEK references are cryptographic key material that must never be exported.',
    },
    'encryption_keys:enterprise_kms_maintenance_checkpoint': {
      reason:
        'Operational KMS adopt/rewrap/rotate checkpoints, cross-scope inventories, and recovery artifact references are cryptographic maintenance internals excluded from tenant exports.',
    },
  },
}

export default dataExit
