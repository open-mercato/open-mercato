import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'sso.identities',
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
  exemptTables: {
    sso_configs: {
      reason: 'Organization identity-provider configuration; authorization_user_id is a staff configuration reference with no subject personal data.',
    },
    scim_tokens: {
      reason: 'Organization SCIM provisioning bearer-token hashes; created_by is a staff actor reference with no subject personal data.',
    },
    sso_domain_proofs: {
      reason: 'Organization DNS domain-ownership verification records; verified_by_user_id/released_by_user_id are staff references with no subject personal data.',
    },
  },
}

export default privacy
