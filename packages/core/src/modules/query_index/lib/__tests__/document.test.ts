import { buildIndexDocument, omitCustomerLookupHashes } from '../document'

describe('omitCustomerLookupHashes', () => {
  const row = {
    display_name: 'Example',
    relationship_health: 'monitor',
    relationship_health_hash: 'health-digest',
    primary_email_hash: 'email-digest',
    primary_phone_digits_hash: 'phone-digest',
    domain_hash: 'domain-digest',
  }

  it.each([
    'customers:customer_entity',
    'customers:customer_person_profile',
    'customers:customer_company_profile',
  ])('removes lookup hashes before building the %s document and search text', (entityType) => {
    expect(omitCustomerLookupHashes(row, entityType)).toEqual({ display_name: 'Example', relationship_health: 'monitor' })
    const document = buildIndexDocument(row, [], {}, { entityType })
    expect(document).not.toHaveProperty('relationship_health_hash')
    expect(document.search_text).not.toContain('health-digest')
    expect(row.relationship_health_hash).toBe('health-digest')
  })

  it('leaves other entity types untouched', () => {
    expect(omitCustomerLookupHashes(row, 'example:record')).toBe(row)
  })
})
