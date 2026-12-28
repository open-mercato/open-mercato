import type { CompanyIdentifierDraft } from '../../data/validators'
import { identifierValues, initialCompanyIdentifiers, legacyTaxIdentifier } from '../companyIdentifierValues'

const translate = (key: string) => key
const tax: CompanyIdentifierDraft = { category: 'tax', type: 'eu_vat', country: 'DE', value: ' de-00 12 ' }
const registration: CompanyIdentifierDraft = { category: 'registration', type: 'de_hrb', country: 'DE', value: 'HRB 5' }

describe('company identifier values', () => {
  it('mirrors the first representable tax identifier and keeps the original spelling', () => {
    const rows = initialCompanyIdentifiers(null, [registration, tax, { ...tax, value: 'DE45' }], 'org', translate)
    expect(rows.map(({ isPrimary }) => isPrimary)).toEqual([false, true, false])
    expect(rows[1]).toMatchObject({
      value: 'DE0012', rawValue: ' de-00 12 ', verifiedAt: null, verificationSource: null, normalizationVersion: 1,
    })
  })

  it('keeps a legacy VAT ID intact without inferring the country', () => {
    const original = 'PL ab-00 89'
    const rows = initialCompanyIdentifiers(original, [tax], 'org', translate)
    expect(rows[0]).toMatchObject({
      type: 'generic_tax', country: null, category: 'tax', rawValue: original, value: original, isPrimary: true,
    })
    expect(rows[1].isPrimary).toBe(false)
    expect(legacyTaxIdentifier(original, 'org')).toEqual(rows[0])
  })

  it('rejects duplicate drafts after normalization, while preserving distinct types', () => {
    expect(() => initialCompanyIdentifiers(null, [tax, { ...tax, value: 'DE0012' }], 'org', translate))
      .toThrow(expect.objectContaining({ status: 409, body: expect.objectContaining({ code: 'company_identifier_duplicate' }) }))
    expect(initialCompanyIdentifiers(null, [tax, { ...tax, type: 'other', value: 'DE0012' }], 'org', translate)).toHaveLength(2)
  })

  it('accepts long secondaries and protects the compatibility value', () => {
    const long = { ...tax, value: 'A'.repeat(128) }
    const rows = initialCompanyIdentifiers(null, [long, tax], 'org', translate)
    expect(rows[0]).toMatchObject({ isPrimary: false, value: long.value })
    expect(rows[1]).toMatchObject({ isPrimary: true })
    expect(() => identifierValues(long, 'org', translate, { editingPrimary: true }))
      .toThrow(expect.objectContaining({ status: 422 }))
  })

  it('reports the rejected descriptor field separately from a conflict', () => {
    expect(() => identifierValues({ ...tax, country: 'US' }, 'org', translate))
      .toThrow(expect.objectContaining({ status: 422, body: expect.objectContaining({
        fieldErrors: { country: 'customers.identifiers.errors.country' },
      }) }))
  })
})
