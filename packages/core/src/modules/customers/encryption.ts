import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const emailThreadSummaryEncryptionMap: ModuleEncryptionMap = {
  entityId: 'customers:customer_email_thread_summary',
  fields: [{ field: 'summary' }],
}

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'customers:customer_address',
    fields: [
      { field: 'name' },
      { field: 'company_name' },
      { field: 'address_line1' },
      { field: 'address_line2' },
      { field: 'city' },
      { field: 'region' },
      { field: 'postal_code' },
      { field: 'country' },
      { field: 'building_number' },
      { field: 'flat_number' },
      { field: 'custom_values' },
      { field: 'recipient_name' },
      { field: 'phone' },
    ],
  },
  {
    entityId: 'customers:customer_contact_point',
    fields: [{ field: 'value' }, { field: 'normalized_value' }, { field: 'delivery_source' }],
  },
  {
    entityId: 'customers:customer_entity',
    fields: [
      { field: 'display_name' },
      // Use findPeopleByAddresses for exact lookup. Existing scopes must reconcile this rule.
      { field: 'primary_email', hashField: 'primary_email_hash', requireKeyedHash: true },
      { field: 'primary_phone' },
      { field: 'relationship_health', hashField: 'relationship_health_hash', requireKeyedHash: true },
      { field: 'next_interaction_name' },
      { field: 'description' },
    ],
  },
  {
    entityId: 'customers:customer_deal',
    fields: [
      { field: 'title' },
      { field: 'description' },
    ],
  },
  {
    entityId: 'customers:customer_deal_line_item',
    fields: [{ field: 'name' }],
  },
  {
    entityId: 'customers:customer_deal_line_create_receipt',
    fields: [{ field: 'request' }, { field: 'response' }],
  },
  {
    entityId: 'customers:customer_activity',
    fields: [
      { field: 'subject' },
      { field: 'body' },
    ],
  },
  {
    // Interactions carry call/meeting notes and, for interactionType='email',
    // the email subject (title) and body — sensitive PII. Encrypt at rest like
    // the sibling customer_activity. Read paths use findWithDecryption; the
    // interactions list route decrypts title/body for the returned page.
    entityId: 'customers:customer_interaction',
    fields: [
      { field: 'title' },
      { field: 'body' },
      { field: 'meeting_url' },
      { field: 'meeting_details' },
      { field: 'participants' },
    ],
  },
  {
    entityId: 'customers:customer_comment',
    fields: [{ field: 'body' }],
  },
  {
    entityId: 'customers:customer_person_profile',
    fields: [
      { field: 'first_name' },
      { field: 'last_name' },
      { field: 'preferred_name' },
      { field: 'job_title' },
      { field: 'department' },
      { field: 'seniority' },
      { field: 'timezone' },
      { field: 'linked_in_url' },
      { field: 'twitter_url' },
    ],
  },
  {
    entityId: 'customers:customer_company_profile',
    fields: [
      { field: 'legal_name' },
      { field: 'brand_name' },
      // Use findCompaniesByDomains for exact lookup. Existing scopes must reconcile this rule.
      { field: 'domain', hashField: 'domain_hash', requireKeyedHash: true },
      { field: 'website_url' },
      { field: 'industry' },
      { field: 'tax_id' },
    ],
  },
  {
    entityId: 'customers:customer_company_identifier',
    fields: [{ field: 'value' }, { field: 'raw_value' }],
  },
  emailThreadSummaryEncryptionMap,
]

export default defaultEncryptionMaps
