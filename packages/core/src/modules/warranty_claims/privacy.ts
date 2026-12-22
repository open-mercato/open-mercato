import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'warranty_claims.claims',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Claim files follow warranty servicing, dispute and recordkeeping needs.',
      },
      subjectKinds: ['customers:person', 'customer_accounts:user'],
      identifierKinds: ['person_id', 'portal_user_id', 'email'],
      tables: [
        'warranty_claims',
        'warranty_claim_lines',
        'warranty_claim_events',
        'warranty_claim_registrations',
      ],
      handler: 'warrantyClaimsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    warranty_claim_sequences: {
      reason: 'Claim numbering sequences; no personal data.',
    },
    warranty_claim_settings: {
      reason: 'Warranty claims module configuration; no personal data.',
    },
    warranty_claim_sla_signals: {
      reason: 'Operational SLA notification outbox; age-bounded, no standalone personal archive.',
    },
    warranty_claim_return_label_operations: {
      reason: 'Operational return-label provider idempotency and reconciliation records; no standalone personal archive.',
    },
    warranty_claim_troubleshooting_guides: {
      reason: 'Troubleshooting guide catalog; no personal data.',
    },
    warranty_claim_vendor_policies: {
      reason: 'Vendor warranty policy configuration (B2B vendor contact, not customer personal data).',
    },
  },
}

export default privacy
