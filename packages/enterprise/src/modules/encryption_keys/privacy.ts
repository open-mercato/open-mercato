import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    enterprise_kms_bindings: { reason: 'Tenant KMS provider binding configuration; cryptographic infrastructure metadata only' },
    enterprise_kms_dek_envelopes: { reason: 'Wrapped data-encryption key envelopes; cryptographic key material must never be exported' },
    enterprise_kms_maintenance_checkpoints: { reason: 'Operational KMS rewrap and rotation checkpoint state; no personal data' },
    enterprise_kms_scopes: { reason: 'Tenant KMS scope configuration; cryptographic infrastructure metadata only' },
  },
  tenantPurge: {
    enterprise_kms_bindings: { kind: 'global', reason: 'Singleton instance KMS driver binding metadata.' },
    enterprise_kms_maintenance_checkpoints: { kind: 'global', reason: 'Instance-level KMS key maintenance checkpoints.' },
    enterprise_kms_scopes: {
      kind: 'discriminator_scope',
      discriminatorColumn: 'scope_kind',
      discriminatorValue: 'tenant',
      tenantColumn: 'logical_key_id',
    },
    enterprise_kms_dek_envelopes: {
      kind: 'discriminator_scope',
      discriminatorColumn: 'scope_kind',
      discriminatorValue: 'tenant',
      tenantColumn: 'logical_key_id',
      extraParentLinks: [{ column: 'scope_id', parentTable: 'enterprise_kms_scopes', parentColumn: 'id' }],
    },
  },
}

export default privacy
