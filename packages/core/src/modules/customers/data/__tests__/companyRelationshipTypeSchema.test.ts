import {
  companyCreateSchema,
  companyMergeValuesSchema,
  companyRelationshipTypeListSchema,
  companyUpdateSchema,
  dealCreateSchema,
  personCreateSchema,
} from '../validators'
import english from '../../i18n/en.json'

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const id = '33333333-3333-4333-8333-333333333333'
const distinct = Array.from({ length: 32 }, (_, index) => `type-${index}`)

describe('company relationship types', () => {
  it('trims, lowercases and deduplicates tokens before applying the distinct limit', () => {
    const raw = [...distinct, ...distinct.map((token) => ` ${token.toUpperCase()} `)]
    expect(companyRelationshipTypeListSchema.parse(raw)).toEqual(distinct)
  })

  it.each([101, 150])('accepts a normalized token of length %i', (length) => {
    const token = 'a'.repeat(length)
    expect(companyRelationshipTypeListSchema.parse([` ${token} `])).toEqual([token])
  })

  describe.each([
    { operation: 'create', schema: companyCreateSchema, payload: { ...scope, displayName: 'Example' } },
    { operation: 'update', schema: companyUpdateSchema, payload: { id } },
  ])('$operation', ({ schema, payload }) => {
    it('distinguishes an omitted field from clearing or setting types', () => {
      expect(schema.parse(payload)).not.toHaveProperty('relationshipType')
      expect(schema.parse({ ...payload, relationshipType: [] }).relationshipType).toEqual([])
      expect(schema.parse({ ...payload, relationshipType: [' Partner ', 'PARTNER'] }).relationshipType).toEqual(['partner'])
    })

    it.each([
      { input: null, reason: 'invalid' },
      { input: 'partner', reason: 'invalid' },
      { input: {}, reason: 'invalid' },
      { input: [null], reason: 'invalid' },
      { input: [5], reason: 'invalid' },
      { input: ['partner', ' '], reason: 'invalid' },
      { input: ['part\u0000ner'], reason: 'invalid' },
      { input: Array<string>(65).fill('partner'), reason: 'tooMany' },
      { input: [...distinct, 'extra'], reason: 'tooMany' },
      { input: ['a'.repeat(151)], reason: 'tooLong' },
    ])('reports a translated $reason issue on the field for $input', ({ input, reason }) => {
      const result = schema.safeParse({ ...payload, relationshipType: input })
      const i18nKey = `customers.companies.relationshipTypes.errors.${reason}`
      const i18nFallback = english[i18nKey as keyof typeof english]
      expect(i18nFallback).toEqual(expect.any(String))
      expect(result.error?.issues).toEqual([
        expect.objectContaining({
          path: ['relationshipType'],
          code: 'custom',
          message: i18nFallback,
          params: { i18nKey, i18nFallback },
        }),
      ])
    })
  })

  it('preserves unknown-key stripping for people and deals', () => {
    const input = { ...scope, relationshipType: null }
    expect(personCreateSchema.parse({ ...input, firstName: 'Alex', lastName: 'Example' })).not.toHaveProperty('relationshipType')
    expect(dealCreateSchema.parse({ ...input, title: 'Example deal' })).not.toHaveProperty('relationshipType')
  })
})

describe('companyMergeValuesSchema relationship types', () => {
  const base = {
    displayName: 'Acme', description: null, ownerUserId: null, primaryEmail: null, primaryPhone: null, status: null,
    lifecycleStage: null, source: null, temperature: null, renewalQuarter: null, isActive: true, nextInteraction: null,
    legalName: null, brandName: null, domain: null, websiteUrl: null, industry: null, sizeBucket: null, annualRevenue: null,
    taxId: null, bankName: null, bankAccountMasked: null, paymentTerms: null, preferredCurrency: null,
  }
  it('requires and normalizes the relationship type list', () => {
    expect(companyMergeValuesSchema.safeParse(base).success).toBe(false)
    const parsed = companyMergeValuesSchema.parse({ ...base, relationshipType: [' Customer ', 'customer'] })
    expect(parsed.relationshipType).toHaveLength(1)
  })
  it('does not accept the parent company id', () => {
    expect(companyMergeValuesSchema.safeParse({ ...base, relationshipType: [], parentCompanyId: null }).success).toBe(false)
  })
})
