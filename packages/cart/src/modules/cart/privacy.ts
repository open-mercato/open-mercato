import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'cart.carts',
      subjectKinds: ['customers:person', 'customer_accounts:user'],
      identifierKinds: ['person_id', 'portal_user_id', 'email'],
      tables: [
        'carts',
        'cart_lines',
        'cart_promotion_applications',
        'cart_merge_logs',
        'cart_idempotency_keys',
      ],
      handler: 'cartPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
}

export default privacy
