import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'customers.people',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller reviews CRM records against active relationships, outstanding obligations and the documented CRM retention period.',
      },
      subjectKinds: ['customers:person'],
      tables: [
        'customer_entities',
        'customer_people',
        'customer_addresses',
        'customer_comments',
        'customer_activities',
        'customer_interactions',
        'customer_tag_assignments',
        'customer_label_assignments',
        'customer_person_company_links',
        'customer_person_company_roles',
        'customer_entity_roles',
        'customer_todo_links',
        'customer_email_conversation_shares',
        'customer_deal_people',
        'customer_deals',
      ],
      handler: 'customersPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'root',
      eraseOrder: 100,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['email', 'phone', 'person_id', 'tax_id'],
    },
  ],
  exemptTables: {
    customer_companies: { reason: 'Company entities; not a natural person' },
    customer_company_identifiers: { reason: 'Identifiers belong to the company profile and are retained independently of linked people' },
    customer_company_billing: { reason: 'Company billing settings; no personal data' },
    customer_company_link_types: { reason: 'Company relationship type configuration; no personal data' },
    customer_company_links: { reason: 'Company-to-company relationship links; not a natural person' },
    customer_company_relationship_types: { reason: 'Company type assignments; not a natural person' },
    customer_deal_companies: { reason: 'Company-to-deal links; no personal data' },
    customer_deal_stage_transitions: { reason: 'Deal stage transition history; no personal data' },
    customer_pipelines: { reason: 'Pipeline configuration; no personal data' },
    customer_pipeline_stages: { reason: 'Pipeline stage configuration; no personal data' },
    customer_dictionary_entries: { reason: 'Dictionary reference entries; no personal data' },
    customer_dictionary_kind_settings: { reason: 'Dictionary kind configuration; no personal data' },
    customer_settings: { reason: 'Module settings; no personal data' },
    customer_tags: { reason: 'Tag catalog; no personal data' },
    customer_labels: { reason: 'Label catalog; no personal data' },
  },
}

export default privacy
