import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'marketing_automation.contacts',
      subjectKinds: ['customers:person'],
      identifierKinds: ['person_id', 'email'],
      tables: [
        'marketing_consents',
        'marketing_consent_events',
        'marketing_contact_preferences',
        'marketing_customer_score_entries',
        'marketing_message_sends',
        'marketing_message_send_events',
        'marketing_product_watches',
        'marketing_referral_codes',
        'marketing_referral_redemptions',
        'marketing_survey_prompts',
        'marketing_subject_erasures',
      ],
      handler: 'marketingAutomationPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 55,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    marketing_campaigns: {
      reason: 'Authored marketing campaign definitions; no personal data.',
    },
    marketing_campaign_revisions: {
      reason: 'Versioned campaign definition snapshots; actor_id is a staff audit reference.',
    },
    marketing_campaign_runs: {
      reason: 'Operational campaign workflow run state; free-form trigger_context is encrypted and aged out.',
    },
    marketing_campaign_triggers: {
      reason: 'Campaign event and schedule trigger projections; no personal data.',
    },
    marketing_content_blocks: {
      reason: 'Reusable author-created HTML content blocks; no personal data.',
    },
    marketing_dispatch_dead_letters: {
      reason: 'Operational failed-dispatch queue bounded by age retention.',
    },
    marketing_inbound_hooks: {
      reason: 'Signed inbound webhook configurations; no personal data.',
    },
    marketing_job_runs: {
      reason: 'Background job execution counters; no personal data.',
    },
    marketing_score_rules: {
      reason: 'Lead-scoring rule expressions; no personal data.',
    },
    marketing_segment_snapshots: {
      reason: 'Daily aggregate segment size counts; no personal identifiers.',
    },
    marketing_segments: {
      reason: 'Reusable audience condition expressions; no personal data.',
    },
    marketing_value_boundaries: {
      reason: 'Aggregate RFM quintile cut points per organization; no personal identifiers.',
    },
  },
}

export default privacy
