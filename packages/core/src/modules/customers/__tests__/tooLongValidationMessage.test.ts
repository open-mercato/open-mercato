import { describe, it, expect } from '@jest/globals'
import {
  COMPANY_TAX_ID_MAX_LENGTH,
  COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY,
  CUSTOMER_VALUE_TOO_LONG_MESSAGE_KEY,
  personCreateSchema,
  personUpdateSchema,
  companyUpdateSchema,
} from '../data/validators'
import { RELATIONSHIP_HEALTH_MAX_LENGTH } from '../lib/relationshipHealthConstants'
import {
  createPersonFormSchema,
  createPersonEditSchema,
  createCompanyFormSchema,
  createCompanyEditSchema,
} from '../components/formConfig'
import de from '../i18n/de.json'
import en from '../i18n/en.json'
import es from '../i18n/es.json'
import ko from '../i18n/ko.json'
import pl from '../i18n/pl.json'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ENTITY_ID = '33333333-3333-4333-8333-333333333333'

const scope = { organizationId: ORG_ID, tenantId: TENANT_ID }
const longText = (length: number) => 'a'.repeat(length)
const LONG_PHONE = `+1 212 555 1234${'5'.repeat(45)}`

type ParseResult = {
  success: boolean
  error?: { issues: { path: PropertyKey[]; code: string; message: string }[] }
}

const tooBigMessages = (result: ParseResult, field: string) => {
  if (result.success) return []
  return (result.error?.issues ?? [])
    .filter((issue) => issue.code === 'too_big' && issue.path.includes(field))
    .map((issue) => issue.message)
}

const expectTooLongKey = (result: ParseResult, field: string, key: string = CUSTOMER_VALUE_TOO_LONG_MESSAGE_KEY) => {
  expect(result.success).toBe(false)
  const messages = tooBigMessages(result, field)
  expect(messages.length).toBeGreaterThan(0)
  for (const message of messages) expect(message).toBe(key)
}

describe('length limits surface a localizable message key (#7552)', () => {
  describe('server-side person validators', () => {
    it.each([
      ['firstName', 121],
      ['lastName', 121],
      ['displayName', 201],
      ['preferredName', 121],
      ['jobTitle', 151],
      ['department', 151],
      ['seniority', 101],
      ['timezone', 121],
      ['status', 101],
      ['source', 151],
      ['temperature', 101],
      ['renewalQuarter', 101],
      ['description', 4001],
    ])('rejects a too long person %s with the i18n key, not Zod’s English default', (field, length) => {
      const result = personUpdateSchema.safeParse({ id: ENTITY_ID, ...scope, [field]: longText(length) })
      expectTooLongKey(result, field)
    })

    it('rejects a too long firstName on create with the i18n key', () => {
      const result = personCreateSchema.safeParse({ ...scope, firstName: longText(121), lastName: 'Lovelace' })
      expectTooLongKey(result, 'firstName')
    })

    it('rejects a too long lastName on create with the i18n key', () => {
      const result = personCreateSchema.safeParse({ ...scope, firstName: 'Ada', lastName: longText(121) })
      expectTooLongKey(result, 'lastName')
    })

    it('rejects a too long person primaryPhone with the i18n key', () => {
      const result = personUpdateSchema.safeParse({ id: ENTITY_ID, ...scope, primaryPhone: LONG_PHONE })
      expectTooLongKey(result, 'primaryPhone')
    })

    it('rejects a too long person primaryEmail with the i18n key', () => {
      const result = personUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        primaryEmail: `${longText(320)}@example.com`,
      })
      expectTooLongKey(result, 'primaryEmail')
    })

    it('rejects a too long person linkedInUrl with the i18n key', () => {
      const result = personUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        linkedInUrl: `https://example.com/${longText(300)}`,
      })
      expectTooLongKey(result, 'linkedInUrl')
    })

    it('rejects a too long person twitterUrl with the i18n key', () => {
      const result = personUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        twitterUrl: `https://example.com/${longText(300)}`,
      })
      expectTooLongKey(result, 'twitterUrl')
    })
  })

  describe('server-side company validators', () => {
    it.each([
      ['displayName', 201],
      ['legalName', 201],
      ['brandName', 201],
      ['domain', 201],
      ['industry', 151],
      ['sizeBucket', 101],
      ['lifecycleStage', 101],
    ])('rejects a too long company %s with the i18n key', (field, length) => {
      const result = companyUpdateSchema.safeParse({ id: ENTITY_ID, ...scope, [field]: longText(length) })
      expectTooLongKey(result, field)
    })

    it('rejects a too long company websiteUrl with the i18n key', () => {
      const result = companyUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        websiteUrl: `https://example.com/${longText(300)}`,
      })
      expectTooLongKey(result, 'websiteUrl')
    })

    it('keeps the dedicated taxId message key for a too long company taxId', () => {
      const result = companyUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        taxId: longText(COMPANY_TAX_ID_MAX_LENGTH + 1),
      })
      expectTooLongKey(result, 'taxId', COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY)
    })

    it.each([
      ['person', personUpdateSchema],
      ['company', companyUpdateSchema],
    ])('keeps the dedicated relationshipHealth message key for a too long %s value', (_entity, schema) => {
      const result = schema.safeParse({
        id: ENTITY_ID,
        ...scope,
        relationshipHealth: longText(RELATIONSHIP_HEALTH_MAX_LENGTH + 1),
      })
      expectTooLongKey(result, 'relationshipHealth', 'customers.relationshipHealth.tooLong')
    })

    it('still accepts values at the limit (no acceptance change)', () => {
      const result = companyUpdateSchema.safeParse({
        id: ENTITY_ID,
        ...scope,
        displayName: longText(200),
        legalName: longText(200),
        domain: longText(200),
      })
      expect(result.success).toBe(true)
    })
  })

  describe('client-side form schemas', () => {
    it('createCompanyEditSchema reports the i18n key for a too long domain', () => {
      const result = createCompanyEditSchema().safeParse({ id: ENTITY_ID, displayName: 'Acme', domain: longText(201) })
      expectTooLongKey(result, 'domain')
    })

    it('createCompanyFormSchema reports the i18n key for a too long primaryPhone', () => {
      const result = createCompanyFormSchema().safeParse({ displayName: 'Acme', primaryPhone: LONG_PHONE })
      expectTooLongKey(result, 'primaryPhone')
    })

    it('createPersonFormSchema reports the i18n key for a too long primaryPhone', () => {
      const result = createPersonFormSchema().safeParse({
        displayName: 'Ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        primaryPhone: LONG_PHONE,
      })
      expectTooLongKey(result, 'primaryPhone')
    })

    it('createPersonEditSchema reports the i18n key for a too long primaryPhone', () => {
      const result = createPersonEditSchema().safeParse({
        id: ENTITY_ID,
        displayName: 'Ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        primaryPhone: LONG_PHONE,
      })
      expectTooLongKey(result, 'primaryPhone')
    })
  })

  describe('locale coverage', () => {
    // CrudForm resolves the message via t(key, key), so a locale missing this entry
    // renders the raw key to the user instead of a sentence.
    const locales = { de, en, es, ko, pl } as Record<string, Record<string, string>>

    it.each(Object.keys(locales))('%s defines a translated string for the key', (locale) => {
      const value = locales[locale][CUSTOMER_VALUE_TOO_LONG_MESSAGE_KEY]
      expect(typeof value).toBe('string')
      expect(value.trim().length).toBeGreaterThan(0)
      expect(value).not.toBe(CUSTOMER_VALUE_TOO_LONG_MESSAGE_KEY)
    })
  })
})
