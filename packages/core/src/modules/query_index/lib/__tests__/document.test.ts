import { buildIndexDocument, filterIndexDocumentForStorage, omitCustomerLookupHashes } from '../document'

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

describe('nested secret stripping in query_index documents', () => {
  it('strips nested providerSettings and secretKey from stored documents and search_text', () => {
    const raw = {
      id: 'method-1',
      name: 'Stripe Card',
      metadata: {
        providerSettings: {
          secretKey: 'sk_live_nested_secret',
          publishableKey: 'pk_live_123',
        },
        gatewaySettings: {
          webhookSecret: 'whsec_nested_secret',
        },
        safeNote: 'visible-note',
      },
    }
    const stored = filterIndexDocumentForStorage(raw)
    expect(JSON.stringify(stored)).not.toContain('sk_live_nested_secret')
    expect(JSON.stringify(stored)).not.toContain('whsec_nested_secret')
    expect((stored.metadata as Record<string, unknown>).safeNote).toBe('visible-note')

    const built = buildIndexDocument(raw, [], {}, { entityType: 'sales:sales_payment_method' })
    expect(JSON.stringify(built)).not.toContain('sk_live_nested_secret')
    expect(JSON.stringify(built)).not.toContain('whsec_nested_secret')
  })
})
