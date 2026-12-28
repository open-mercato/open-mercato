import {
  companyCreateSchema,
  companyIdentifierCreateSchema,
  companyIdentifierDraftSchema,
  companyIdentifierListSchema,
  companyIdentifierPreviewSchema,
  companyIdentifierUpdateSchema,
  companyUpdateSchema,
  type CompanyIdentifierDraft,
} from '../../data/validators'
import { listCompanyIdentifierTypes, normalizeCompanyIdentifier, registerCompanyIdentifierType } from '../companyIdentifierTypes'
import { companyIdentifierHashCandidates, hashCompanyIdentifier } from '../companyIdentifierLookup'

const companyEntityId = 'c0560842-d353-40d4-8d0b-de391eb019ba'
const draft: CompanyIdentifierDraft = { category: 'tax', type: 'us_ein', country: 'US', value: ' 00-1234567 ' }

describe('company identifier contract', () => {
  it('distinguishes previews and company drafts from persisted identifiers', () => {
    expect(companyIdentifierDraftSchema.parse({ ...draft, country: 'us' })).toEqual(draft)
    expect(companyIdentifierPreviewSchema.parse(draft)).toEqual(draft)
    expect(companyIdentifierCreateSchema.safeParse(draft).success).toBe(false)
    expect(companyIdentifierCreateSchema.safeParse({ ...draft, companyEntityId, verifiedAt: new Date() }).success).toBe(false)
    expect(companyIdentifierUpdateSchema.safeParse({ id: companyEntityId, companyEntityId, value: 'abc' }).success).toBe(false)
    expect(companyIdentifierUpdateSchema.safeParse({ id: companyEntityId }).success).toBe(false)
    expect(companyIdentifierListSchema.safeParse({}).success).toBe(false)
    expect(companyIdentifierListSchema.safeParse({ companyEntityId, pageSize: 101 }).success).toBe(false)
    expect(companyIdentifierListSchema.parse({ id: companyEntityId })).toMatchObject({ pageSize: 20 })
    const scope = { tenantId: companyEntityId, organizationId: companyEntityId, displayName: 'Acme' }
    expect(companyCreateSchema.parse({ ...scope, identifiers: [draft] }).identifiers).toEqual([draft])
    expect(companyCreateSchema.safeParse({ ...scope, identifiers: Array(33).fill(draft) }).success).toBe(false)
    expect(companyUpdateSchema.parse({ id: companyEntityId, identifiers: [draft] })).not.toHaveProperty('identifiers')
  })

  it.each([
    { country: 'ZZ' }, { country: 'ß' }, { country: 'uſ' }, { country: 'EU' }, { country: 'XK' }, { country: null }, { country: 'XX' },
    { value: ' \n ' }, { value: '123\u0000' }, { value: 'a'.repeat(129) },
    { type: ' bad type' }, { type: '/bad' }, { type: 'a'.repeat(65) }, { isPrimary: true },
  ])('rejects invalid or server-owned fields %j', (invalid) => {
    expect(companyIdentifierDraftSchema.safeParse({ ...draft, ...invalid }).success).toBe(false)
  })

  it('retains the input, punctuation and leading zeroes except as defined by a descriptor', () => {
    expect(normalizeCompanyIdentifier(draft)).toEqual({
      ...draft, value: '001234567', rawValue: draft.value, normalizationVersion: 1,
    })
    expect(normalizeCompanyIdentifier({ ...draft, type: 'eu_vat', country: 'PL', value: 'pl 00-123' }))
      .toMatchObject({ value: 'PL00123' })
    expect(normalizeCompanyIdentifier({ ...draft, type: 'gb_vat', country: 'GB', value: 'gb-9 0' }))
      .toMatchObject({ value: 'GB90' })
    expect(normalizeCompanyIdentifier({ ...draft, category: 'registration', type: 'gb_crn', country: 'GB', value: 'sc 001' }))
      .toMatchObject({ value: 'SC001' })
    expect(normalizeCompanyIdentifier({ ...draft, category: 'registration', type: 'de_hrb', country: 'DE', value: 'hrb 010' }))
      .toMatchObject({ value: 'HRB010' })
    expect(normalizeCompanyIdentifier({ ...draft, type: 'other:registration', value: ' 00a - / B ' }))
      .toMatchObject({ value: '00a-/B' })
  })

  it('checks category, country and syntax for known types', () => {
    expect(normalizeCompanyIdentifier({ ...draft, country: 'PL' })).toEqual({ error: 'country' })
    expect(normalizeCompanyIdentifier({ ...draft, category: 'registration' })).toEqual({ error: 'category' })
    expect(normalizeCompanyIdentifier({ ...draft, value: 'AA9999999' })).toEqual({ error: 'value' })
    expect(normalizeCompanyIdentifier({ ...draft, type: 'eu_vat' })).toEqual({ error: 'country' })
  })

  it('accepts only positive normalization versions that fit the database column', () => {
    const descriptor = { ...listCompanyIdentifierTypes()[0], type: 'example.tax' }
    for (const version of [0, 0.1, 2_147_483_648]) {
      expect(() => registerCompanyIdentifierType({ ...descriptor, version })).toThrow()
    }
    const remove = registerCompanyIdentifierType({ ...descriptor, version: 2_147_483_647 })
    remove()
  })

  it('passes only the four draft fields to descriptors even on a company-specific create', () => {
    const input = { ...draft, type: 'test.strict' }
    const normalize = jest.fn(({ value }: CompanyIdentifierDraft) => value.trim())
    const remove = registerCompanyIdentifierType({
      type: input.type, labelKey: 'example.tax', version: 1, category: 'tax', normalize,
      validate: (normalized) => companyIdentifierDraftSchema.safeParse(normalized).success,
    })
    try {
      const companyInput = companyIdentifierCreateSchema.parse({ companyEntityId, ...input })
      expect(normalizeCompanyIdentifier(companyInput)).toEqual(normalizeCompanyIdentifier(input))
      expect(normalize).toHaveBeenNthCalledWith(1, input)
    } finally {
      remove()
    }
  })

  it('applies optional versioned rules only while the descriptor is registered', () => {
    const input = { ...draft, type: 'test:local_tax', country: 'PL', value: 'a- 0005' }
    const remove = registerCompanyIdentifierType({
      type: input.type, labelKey: 'example.tax', version: 3, category: 'tax', countries: ['PL'],
      normalize: ({ value }) => value.replace(/[- ]/g, ''),
      validate: ({ value }) => value.startsWith('a'),
    })
    try {
      expect(listCompanyIdentifierTypes().map(({ type }) => type)).toContain(input.type)
      expect(normalizeCompanyIdentifier(input)).toMatchObject({ normalizationVersion: 3, value: 'a0005' })
      expect(normalizeCompanyIdentifier({ ...input, value: 'b' })).toEqual({ error: 'value' })
      expect(() => registerCompanyIdentifierType(listCompanyIdentifierTypes()[0])).toThrow()
    } finally {
      remove()
    }
    expect(normalizeCompanyIdentifier(input)).toMatchObject({ normalizationVersion: 1, value: 'a-0005' })
  })
})

describe('company identifier equality', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      LOOKUP_HASH_PEPPER: undefined,
      LOOKUP_HASH_OLD_PEPPER: undefined,
      TENANT_DATA_ENCRYPTION_KEY: undefined,
      TENANT_DATA_ENCRYPTION_FALLBACK_KEY: undefined,
    })
  })
  afterEach(() => jest.restoreAllMocks())

  it('never persists or queries an unkeyed lookup hash', () => {
    expect(hashCompanyIdentifier('ABC', 'org')).toBeNull()
    expect(companyIdentifierHashCandidates('ABC', 'org')).toEqual([])
  })

  it('treats mixed-case organization UUIDs as the same lookup scope', () => {
    process.env.LOOKUP_HASH_PEPPER = 'test-first'
    const organizationId = 'c65a648c-8911-4ecd-83fd-1ef9ee3c0341'
    const digest = hashCompanyIdentifier('IDa', organizationId)
    expect(hashCompanyIdentifier('IDa', organizationId.toUpperCase())).toBe(digest)
    expect(companyIdentifierHashCandidates('IDa', organizationId.toUpperCase())).toContain(digest)
  })

  it('preserves case, separates organizations and supports key rotation', () => {
    process.env.LOOKUP_HASH_PEPPER = 'test-first'
    const digest = hashCompanyIdentifier('Aö', 'org')
    expect(digest).toMatch(/^v2:[a-f0-9]{64}$/)
    expect(hashCompanyIdentifier('aö', 'org')).not.toBe(digest)
    expect(hashCompanyIdentifier('Aö', 'org2')).not.toBe(digest)
    process.env.LOOKUP_HASH_OLD_PEPPER = process.env.LOOKUP_HASH_PEPPER
    process.env.LOOKUP_HASH_PEPPER = 'test-second'
    expect(companyIdentifierHashCandidates('Aö', 'org')).toEqual([hashCompanyIdentifier('Aö', 'org'), digest])
  })
})
