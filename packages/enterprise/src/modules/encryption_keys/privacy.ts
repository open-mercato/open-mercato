import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    enterprise_kms_bindings: { reason: 'Tenant KMS provider binding configuration; cryptographic infrastructure metadata only' },
    enterprise_kms_dek_envelopes: { reason: 'Wrapped data-encryption key envelopes; cryptographic key material must never be exported' },
    enterprise_kms_maintenance_checkpoints: { reason: 'Operational KMS rewrap and rotation checkpoint state; no personal data' },
    enterprise_kms_scopes: { reason: 'Tenant KMS scope configuration; cryptographic infrastructure metadata only' },
  },
}

export default privacy
