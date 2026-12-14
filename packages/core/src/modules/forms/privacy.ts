import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'forms.submissions',
      subjectKinds: ['customer_accounts:user', 'auth:user', 'customers:person'],
      identifierKinds: ['portal_user_id', 'user_id', 'person_id', 'email'],
      tables: [
        'forms_form_submission',
        'forms_form_submission_revision',
        'forms_form_submission_actor',
        'forms_form_attachment',
        'forms_form_access_audit',
        'forms_invitation',
        'forms_consent_record',
      ],
      handler: 'formsPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    forms_form: {
      reason: 'Form definition catalog; created_by is a staff audit reference and contains no respondent personal data.',
    },
    forms_form_version: {
      reason: 'Immutable compiled form schema versions; published_by is a staff audit reference and contains no respondent personal data.',
    },
    forms_distribution: {
      reason: 'Form publication channel configuration; contains no respondent personal data.',
    },
    forms_encryption_key: {
      reason: 'Per-organization KMS-wrapped envelope encryption keys; cryptographic infrastructure with no personal data.',
    },
  },
}

export default privacy
