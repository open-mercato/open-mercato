import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'sso.staff_attribution',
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
}

export default privacy
