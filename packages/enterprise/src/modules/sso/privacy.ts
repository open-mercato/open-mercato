import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'sso.staff_attribution',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'SSO configuration records follow identity-provider administration and accountability needs.',
      },
      subjectKinds: ['auth:user'],
      identifierKinds: ['user_id'],
      tables: ['sso_configs', 'scim_tokens', 'sso_domain_proofs'],
      handler: 'ssoActorPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['erase', 'retention'],
    },
    {
      id: 'sso.identities',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Identity mappings and provisioning records follow account administration and access investigation needs.',
      },
      subjectKinds: ['auth:user'],
      tables: [
        'sso_identities',
        'sso_role_grants',
        'sso_user_deactivations',
        'scim_provisioning_log',
      ],
      handler: 'ssoPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
  ],
  tenantPurge: {
    sso_identities: {
      kind: 'nullable_tenant_fallback',
      links: [
        { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
        { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
      ],
    },
    sso_role_grants: {
      kind: 'nullable_tenant_fallback',
      links: [
        { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
        { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
      ],
    },
    sso_user_deactivations: {
      kind: 'nullable_tenant_fallback',
      links: [
        { column: 'user_id', parentTable: 'users', parentColumn: 'id' },
        { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
      ],
    },
    scim_provisioning_log: {
      kind: 'nullable_tenant_fallback',
      links: [
        { column: 'sso_config_id', parentTable: 'sso_configs', parentColumn: 'id' },
      ],
    },
  },
}

export default privacy
