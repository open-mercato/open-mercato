import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'promotions.customer_usages',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Promotion usage records follow redemption limits, reconciliation and dispute needs.',
      },
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id'],
      tables: [
        'promotion_code_reservations',
        'promotion_code_usages',
        'promotion_usages',
      ],
      handler: 'promotionsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    promotions: {
      reason: 'Promotion campaign catalog; no personal data.',
    },
    promotion_benefits: {
      reason: 'Promotion benefit configuration; no personal data.',
    },
    promotion_codes: {
      reason: 'Promotion coupon code configuration; no personal data.',
    },
    promotion_generated_codes: {
      reason: 'Generated coupon code pool; no personal data.',
    },
    promotion_rule_groups: {
      reason: 'Promotion rule-tree grouping configuration; no personal data.',
    },
    promotion_rules: {
      reason: 'Promotion eligibility rule configuration; no personal data.',
    },
  },
}

export default privacy
