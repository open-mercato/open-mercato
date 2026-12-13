/** @jest-environment node */

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({}))
jest.mock('../AddressTiles', () => ({
  CustomerAddressTiles: () => null,
}))
jest.mock('../detail/RolesSection', () => ({
  RolesSection: () => null,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useOptionalLocale: () => undefined,
}))

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import {
  buildCompanyEditPayload,
  buildCompanyPayload,
  buildPersonEditPayload,
  buildPersonPayload,
  createCompanyDaneFiremyGroups,
  createCompanyEditSchema,
  createCompanyFormFields,
  createCompanyFormGroups,
  type CompanyOverview,
  createCompanyFormSchema,
  createDisplayNameSection,
  createPersonEditSchema,
  createPersonFormFields,
  createPersonPersonalDataGroups,
  mapCompanyOverviewToFormValues,
  mapPersonOverviewToFormValues,
  type Translator,
  createCompanyEditFields,
} from '../formConfig'
import { COMPANY_TAX_ID_MAX_LENGTH, COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY, companyCreateSchema } from '../../data/validators'
import enLocale from '../../i18n/en.json'
import plLocale from '../../i18n/pl.json'
import deLocale from '../../i18n/de.json'
import esLocale from '../../i18n/es.json'
import koLocale from '../../i18n/ko.json'

const t: Translator = (_key, fallback) => fallback ?? _key

const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const COMPANY_ID = '55555555-5555-4555-8555-555555555555'

describe('detail page zone1 group layouts', () => {
  it('keeps all company v2 zone1 groups in the sortable primary column', () => {
    const groups = createCompanyDaneFiremyGroups(t)

    expect(groups.map((group) => group.id)).toEqual([
      'identity',
      'contact',
      'classification',
      'businessProfile',
      'notes',
      'customFields',
    ])
    expect(groups.every((group) => group.column === 1)).toBe(true)
  })

  it('keeps all person v2 zone1 groups in the sortable primary column', () => {
    const groups = createPersonPersonalDataGroups(t)

    expect(groups.map((group) => group.id)).toEqual([
      'personalDataDisplay',
      'personalData',
      'companyRole',
      'customFields',
      'roles',
    ])
    expect(groups.every((group) => group.column === 1)).toBe(true)
  })

  it('keeps selected custom select values and omits untouched undefined custom fields', () => {
    const company = buildCompanyPayload({
      displayName: 'Acme',
      cf_relationship_health: 'monitor',
      cf_renewal_quarter: undefined,
    })

    expect(company.customFields).toEqual({
      relationship_health: 'monitor',
    })
  })

  it('submits explicit custom select clears as null', () => {
    const person = buildPersonPayload({
      displayName: 'Ada Lovelace',
      firstName: 'Ada',
      lastName: 'Lovelace',
      cf_buying_role: null,
    })

    expect(person.customFields).toEqual({
      buying_role: null,
    })
  })

  it('maps company custom fields to prefixed edit-form keys', () => {
    const values = mapCompanyOverviewToFormValues({
      company: {
        id: 'company-1',
        displayName: 'Acme',
        primaryPhone: null,
        primaryEmail: null,
        status: null,
        lifecycleStage: null,
        source: null,
        description: null,
      },
      profile: {
        legalName: null,
        brandName: null,
        domain: null,
        websiteUrl: null,
        industry: null,
        sizeBucket: null,
        annualRevenue: null,
      },
      customFields: {
        relationship_health: 'healthy',
        renewal_quarter: 'Q3',
        customer_marketing_case: true,
      },
    } as any)

    expect(values.cf_relationship_health).toBe('healthy')
    expect(values.cf_renewal_quarter).toBe('Q3')
    expect(values.cf_customer_marketing_case).toBe(true)
  })

  it('maps person custom fields to prefixed edit-form keys', () => {
    const values = mapPersonOverviewToFormValues({
      person: {
        id: 'person-1',
        displayName: 'Ada Lovelace',
        primaryPhone: null,
        primaryEmail: null,
        status: null,
        lifecycleStage: null,
        source: null,
        description: null,
      },
      profile: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        companyEntityId: null,
        jobTitle: null,
        department: null,
        linkedInUrl: null,
        twitterUrl: null,
      },
      customFields: {
        buying_role: 'champion',
      },
    } as any)

    expect(values.cf_buying_role).toBe('champion')
  })
})

describe('clearing v2 URL & email edit fields (#2526)', () => {
  it('transmits null when a previously-set person URL/email/phone is blanked', () => {
    const parsed = createPersonEditSchema().safeParse({
      id: PERSON_ID,
      displayName: 'Ada Lovelace',
      firstName: 'Ada',
      lastName: 'Lovelace',
      primaryEmail: '',
      primaryPhone: '',
      linkedInUrl: '',
      twitterUrl: '',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildPersonEditPayload(parsed.data as any)
    expect(payload.primaryEmail).toBeNull()
    expect(payload.primaryPhone).toBeNull()
    expect(payload.linkedInUrl).toBeNull()
    expect(payload.twitterUrl).toBeNull()
  })

  it('keeps non-empty person URL/email/phone values on edit', () => {
    const parsed = createPersonEditSchema().safeParse({
      id: PERSON_ID,
      displayName: 'Ada Lovelace',
      firstName: 'Ada',
      lastName: 'Lovelace',
      primaryEmail: 'ada@example.com',
      primaryPhone: '+1 212 555 0101',
      linkedInUrl: 'https://linkedin.com/in/ada',
      twitterUrl: 'https://x.com/ada',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildPersonEditPayload(parsed.data as any)
    expect(payload.primaryEmail).toBe('ada@example.com')
    expect(payload.primaryPhone).toBe('+1 212 555 0101')
    expect(payload.linkedInUrl).toBe('https://linkedin.com/in/ada')
    expect(payload.twitterUrl).toBe('https://x.com/ada')
  })

  it('transmits null when a previously-set company website/email/phone is blanked', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      primaryEmail: '',
      primaryPhone: '',
      websiteUrl: '',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.primaryEmail).toBeNull()
    expect(payload.primaryPhone).toBeNull()
    expect(payload.websiteUrl).toBeNull()
  })

  it('transmits null when a previously-set company domain is blanked (#2529)', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      domain: '',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.domain).toBeNull()
  })

  it('keeps and lowercases a non-empty company domain on edit (#2529)', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      domain: 'Acme.COM',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.domain).toBe('acme.com')
  })

  it('keeps non-empty company website/email/phone values on edit', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      primaryEmail: 'hello@acme.com',
      primaryPhone: '+1 212 555 0202',
      websiteUrl: 'https://acme.com',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.primaryEmail).toBe('hello@acme.com')
    expect(payload.primaryPhone).toBe('+1 212 555 0202')
    expect(payload.websiteUrl).toBe('https://acme.com')
  })
})

describe('clearing v2 company plain-text & revenue edit fields (#3050)', () => {
  it('transmits null when previously-set legal/brand/size/revenue/description are blanked', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      legalName: '',
      brandName: '',
      sizeBucket: '',
      annualRevenue: '',
      description: '',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.legalName).toBeNull()
    expect(payload.brandName).toBeNull()
    expect(payload.sizeBucket).toBeNull()
    expect(payload.annualRevenue).toBeNull()
    expect(payload.description).toBeNull()
  })

  it('keeps non-empty plain-text & revenue values on edit', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      legalName: 'Acme Corp.',
      brandName: 'Acme',
      sizeBucket: '11-50',
      annualRevenue: '1,500,000',
      description: 'B2B widgets',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.legalName).toBe('Acme Corp.')
    expect(payload.brandName).toBe('Acme')
    expect(payload.sizeBucket).toBe('11-50')
    expect(payload.annualRevenue).toBe('1500000')
    expect(payload.description).toBe('B2B widgets')
  })

  it('keeps an exact revenue with more than two decimals so an unrelated edit still saves', () => {
    const parsed = createCompanyEditSchema().safeParse({
      id: COMPANY_ID,
      displayName: 'Acme',
      websiteUrl: 'https://acme.example',
      annualRevenue: '2500000.125',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyEditPayload(parsed.data as any)
    expect(payload.annualRevenue).toBe('2500000.125')
  })

  it('still rejects a negative or non-numeric revenue', () => {
    for (const annualRevenue of ['-5', 'abc', '1.2.3']) {
      const parsed = createCompanyEditSchema().safeParse({ id: COMPANY_ID, displayName: 'Acme', annualRevenue })
      expect(parsed.success).toBe(true)
      if (!parsed.success) continue
      expect(() => buildCompanyEditPayload(parsed.data as any)).toThrow('ANNUAL_REVENUE_INVALID')
    }
  })

  it('leaves create-mode blanks as omitted (no clear semantics on create)', () => {
    const parsed = createCompanyFormSchema().safeParse({
      displayName: 'Acme',
      legalName: '',
      brandName: '',
      sizeBucket: '',
      annualRevenue: '',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const payload = buildCompanyPayload(parsed.data as any)
    expect('legalName' in payload).toBe(false)
    expect('brandName' in payload).toBe(false)
    expect('sizeBucket' in payload).toBe(false)
    expect('annualRevenue' in payload).toBe(false)
    expect('description' in payload).toBe(false)
  })
})

describe('company annual revenue locale decimal comma (issue #9430)', () => {
  it('saves the locale-parsed amount on create and edit payloads', () => {
    const created = buildCompanyPayload({ displayName: 'Acme', annualRevenue: '1234,56' }, null, 'pl-PL')
    expect(created.annualRevenue).toBe('1234.56')

    const edited = buildCompanyEditPayload(
      { id: COMPANY_ID, displayName: 'Acme', annualRevenue: '15,99' } as any,
      null,
      'pl-PL',
    )
    expect(edited.annualRevenue).toBe('15.99')
  })

  it('keeps the exact large amount in the create and edit payloads', () => {
    const created = buildCompanyPayload({ displayName: 'Acme', annualRevenue: '10000000000,03' }, null, 'pl-PL')
    expect(created.annualRevenue).toBe('10000000000.03')
    const edited = buildCompanyEditPayload(
      { id: COMPANY_ID, displayName: 'Acme', annualRevenue: '99999999999999.99' } as any,
      null,
      'pl-PL',
    )
    expect(edited.annualRevenue).toBe('99999999999999.99')
  })

  it('rejects negative or unparseable input instead of silently changing the amount', () => {
    expect(() => buildCompanyPayload({ displayName: 'Acme', annualRevenue: '-10' }, null, 'pl-PL')).toThrow(
      'ANNUAL_REVENUE_INVALID',
    )
    expect(() => buildCompanyPayload({ displayName: 'Acme', annualRevenue: '110,70,5' }, null, 'pl-PL')).toThrow(
      'ANNUAL_REVENUE_INVALID',
    )
  })
})

describe('annual revenue comma-decimal parsing (#8642)', () => {
  it('locale-parses a comma-decimal amount instead of stripping the comma as a thousands separator', () => {
    const payload = buildCompanyPayload(
      { displayName: 'Acme', annualRevenue: '1 234,50' } as any,
      undefined,
      'pl-PL',
    )
    expect(payload.annualRevenue).toBe('1234.5')
  })

  it('still reads a plain-locale thousands-grouped amount correctly', () => {
    const payload = buildCompanyPayload(
      { displayName: 'Acme', annualRevenue: '1,500,000' } as any,
      undefined,
      'en-US',
    )
    expect(payload.annualRevenue).toBe('1500000')
  })

  it('rejects unparseable annual revenue input instead of silently corrupting it', () => {
    expect(() =>
      buildCompanyPayload({ displayName: 'Acme', annualRevenue: 'abc' } as any, undefined, 'pl-PL'),
    ).toThrow('ANNUAL_REVENUE_INVALID')
  })

  it('threads the locale through buildCompanyEditPayload', () => {
    const payload = buildCompanyEditPayload(
      { id: COMPANY_ID, displayName: 'Acme', annualRevenue: '1 234,50' } as any,
      undefined,
      'pl-PL',
    )
    expect(payload.annualRevenue).toBe('1234.5')
  })
})

describe('display name preview overflow (#8642)', () => {
  it('wraps a long unbroken display name instead of overflowing the page', () => {
    const DisplayNameSection = createDisplayNameSection(t)
    const longWord = 'a'.repeat(300)
    const html = renderToStaticMarkup(
      React.createElement(DisplayNameSection, {
        values: { displayName: longWord, firstName: '', lastName: '' },
        setValue: () => {},
        errors: {},
      }),
    )
    expect(html).toContain('min-w-0')
    expect(html).toContain('break-words')
  })
})

describe('PhoneNumberField defaultCountryIso2 forwarding', () => {
  const mockRenderProps = {
    value: null,
    setValue: () => {},
    error: undefined,
    disabled: false,
    autoFocus: false,
    recordId: undefined,
  }

  it('renders phone input with +48 country code in person form when defaultCountryIso2: PL is provided', () => {
    const fields = createPersonFormFields(t, { defaultCountryIso2: 'PL' })
    const phoneField = fields.find((f) => f.id === 'primaryPhone')
    expect(phoneField).toBeDefined()
    expect(phoneField?.type).toBe('custom')
    if (phoneField?.type === 'custom') expect(phoneField.rendersOwnError).toBe(true)

    const html = renderToStaticMarkup(React.createElement(phoneField!.component as any, mockRenderProps))
    expect(html).toContain('+48')
  })

  it('renders phone input with +48 country code in company form when defaultCountryIso2: PL is provided', () => {
    const fields = createCompanyFormFields(t, { defaultCountryIso2: 'PL' })
    const phoneField = fields.find((f) => f.id === 'primaryPhone')
    expect(phoneField).toBeDefined()
    expect(phoneField?.type).toBe('custom')
    if (phoneField?.type === 'custom') expect(phoneField.rendersOwnError).toBe(true)

    const html = renderToStaticMarkup(React.createElement(phoneField!.component as any, mockRenderProps))
    expect(html).toContain('+48')
  })

  it('renders phone input with default +1 country code when options are omitted', () => {
    const fields = createPersonFormFields(t)
    const phoneField = fields.find((f) => f.id === 'primaryPhone')
    expect(phoneField).toBeDefined()

    const html = renderToStaticMarkup(React.createElement(phoneField!.component as any, mockRenderProps))
    expect(html).toContain('+1')
  })
})


describe('CRM contributed form data', () => {
  it('hydrates person/company namespaces and excludes them from native payloads', () => {
    const namespace = { priority: 'high', priorityId: 'priority-1', priorityUpdatedAt: '2026-10-01T10:00:00.000Z' }
    const person = mapPersonOverviewToFormValues({ person: { id: PERSON_ID, displayName: 'Ada', _example: namespace }, profile: null, customFields: {} } as unknown as Parameters<typeof mapPersonOverviewToFormValues>[0])
    const company = mapCompanyOverviewToFormValues({ company: { id: COMPANY_ID, displayName: 'Acme', _example: namespace }, profile: null, customFields: {} } as unknown as Parameters<typeof mapCompanyOverviewToFormValues>[0])
    expect(person._example).toEqual(namespace)
    expect(company._example).toEqual(namespace)
    expect(buildPersonPayload({ ...person, displayName: 'Ada', '_example.priority': 'critical' })).not.toHaveProperty('_example')
    expect(buildCompanyPayload({ ...company, displayName: 'Acme', '_example.priority': 'critical' })).not.toHaveProperty('_example')
  })
})

describe('company VAT / tax ID (required company field)', () => {
  it('sends the VAT ID with a new company and prefills it on edit', () => {
    const payload = buildCompanyPayload({ displayName: 'Acme', taxId: ' PL1234567890 ' } as any)
    expect(payload.taxId).toBe('PL1234567890')

    const values = mapCompanyOverviewToFormValues({
      company: { id: 'company-1', displayName: 'Acme' },
      profile: { taxId: 'PL1234567890' },
      customFields: {},
    } as any)
    expect(values.taxId).toBe('PL1234567890')
  })

  it('transmits the edited VAT ID and an explicit clear', () => {
    const kept = createCompanyEditSchema().safeParse({ id: COMPANY_ID, displayName: 'Acme', taxId: 'DE123456789' })
    expect(kept.success).toBe(true)
    if (!kept.success) return
    expect(buildCompanyEditPayload(kept.data as any).taxId).toBe('DE123456789')

    const blanked = createCompanyEditSchema().safeParse({ id: COMPANY_ID, displayName: 'Acme', taxId: '' })
    expect(blanked.success).toBe(true)
    if (!blanked.success) return
    expect(buildCompanyEditPayload(blanked.data as any).taxId).toBeNull()
  })

  it('keeps the VAT ID optional on both the create and the edit form by default', () => {
    const t = (_key: string, fallback?: string) => fallback ?? _key
    const createField = createCompanyFormFields(t as any).find((entry) => entry.id === 'taxId')
    expect(createField).toMatchObject({ required: false, type: 'text' })
    const editField = createCompanyEditFields(t as any).find((entry) => entry.id === 'taxId')
    expect(editField).toMatchObject({ required: false, type: 'text' })
  })

  it('refuses a VAT ID longer than the API accepts in both form schemas, with a translatable message', () => {
    const atLimit = 'X'.repeat(COMPANY_TAX_ID_MAX_LENGTH)
    const overLimit = `${atLimit}X`
    const schemas = [
      { schema: createCompanyFormSchema(), base: { displayName: 'Acme' } },
      { schema: createCompanyEditSchema(), base: { id: COMPANY_ID, displayName: 'Acme' } },
    ]
    for (const { schema, base } of schemas) {
      expect(schema.safeParse({ ...base, taxId: atLimit }).success).toBe(true)
      const refused = schema.safeParse({ ...base, taxId: overLimit })
      expect(refused.success).toBe(false)
      if (refused.success) continue
      const issue = refused.error.issues.find((entry) => entry.path.join('.') === 'taxId')
      expect(issue?.message).toBe(COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY)
    }
    expect(companyCreateSchema.shape.taxId.safeParse(atLimit).success).toBe(true)
    expect(companyCreateSchema.shape.taxId.safeParse(overLimit).success).toBe(false)
  })

  it('keeps the too-long message translated in every locale', () => {
    for (const dictionary of [enLocale, plLocale, deLocale, esLocale, koLocale]) {
      expect((dictionary as Record<string, string>)[COMPANY_TAX_ID_TOO_LONG_MESSAGE_KEY]).toEqual(expect.stringContaining(String(COMPANY_TAX_ID_MAX_LENGTH)))
    }
  })

  it('lets a host opt into a required VAT ID on either form', () => {
    const t = (_key: string, fallback?: string) => fallback ?? _key
    const createField = createCompanyFormFields(t as any, { requireTaxId: true }).find((entry) => entry.id === 'taxId')
    expect(createField).toMatchObject({ required: true })
    const editField = createCompanyEditFields(t as any, { requireTaxId: true }).find((entry) => entry.id === 'taxId')
    expect(editField).toMatchObject({ required: true })
  })

  it('accepts a new company without a VAT ID', () => {
    const parsed = createCompanyFormSchema().safeParse({ displayName: 'Acme', addresses: [] })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(buildCompanyPayload(parsed.data as any)).not.toHaveProperty('taxId')
  })
})

describe('company annual revenue redisplay', () => {
  const overview: CompanyOverview = {
    company: { id: COMPANY_ID, displayName: 'Acme', relationshipType: ['partner'] },
    profile: { annualRevenue: '2345.67' },
    customFields: {}, tags: [], comments: [], activities: [], interactions: [], deals: [], todos: [], people: [],
  }

  it.each(['pl', 'de', 'es'])('redisplays a saved decimal using the %s separator', (locale) => {
    const values = mapCompanyOverviewToFormValues(overview, locale)

    expect(values.annualRevenue).toBe('2345,67')
    expect(buildCompanyEditPayload({ ...values, id: COMPANY_ID, displayName: 'Acme', relationshipType: ['supplier'] }, undefined, locale, { includeRelationshipTypes: true }))
      .toMatchObject({ annualRevenue: '2345.67', relationshipType: ['supplier'] })
  })

  it.each([undefined, 'en', 'ko'])('keeps decimal-dot display for %s', (locale) => {
    expect(mapCompanyOverviewToFormValues(overview, locale).annualRevenue).toBe('2345.67')
  })

  it('preserves every digit when an untouched localized amount is submitted', () => {
    const exact = '9007199254740993.123456'
    const values = mapCompanyOverviewToFormValues({ ...overview, profile: { annualRevenue: exact } }, 'pl')

    expect(values.annualRevenue).toBe('9007199254740993,123456')
    expect(buildCompanyEditPayload({ ...values, id: COMPANY_ID, displayName: 'Acme' }, undefined, 'pl').annualRevenue).toBe(exact)
  })

  it.each([null, '', '0'])('keeps blank and zero amounts distinct for %s', (annualRevenue) => {
    const values = mapCompanyOverviewToFormValues({ ...overview, profile: { annualRevenue } }, 'pl')

    expect(values.annualRevenue).toBe(annualRevenue ?? '')
    expect(buildCompanyEditPayload({ ...values, id: COMPANY_ID, displayName: 'Acme' }, undefined, 'pl').annualRevenue)
      .toBe(annualRevenue === '0' ? '0' : null)
  })

  it('keeps missing revenue blank and invalid input available for validation', () => {
    expect(mapCompanyOverviewToFormValues({ ...overview, profile: null }, 'pl').annualRevenue).toBe('')
    const values = mapCompanyOverviewToFormValues({ ...overview, profile: { annualRevenue: 'invalid' } }, 'pl')
    expect(values.annualRevenue).toBe('invalid')
    expect(() => buildCompanyEditPayload({ ...values, id: COMPANY_ID, displayName: 'Acme' }, undefined, 'pl'))
      .toThrow('ANNUAL_REVENUE_INVALID')
  })
})

describe('company hierarchy forms', () => {
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const parentCompany = { id: parentId, displayName: 'Parent', isActive: true, updatedAt: '2026-11-01T00:00:00.000Z' }
  const overview: CompanyOverview = {
    company: { id: COMPANY_ID, displayName: 'Child' }, profile: null, customFields: {}, tags: [], comments: [],
    activities: [], interactions: [], deals: [], todos: [], people: [], parentCompanyId: parentId, parentCompany,
  }

  it('places the picker in the existing create and edit profile groups', () => {
    expect(createCompanyFormGroups(t, { includeParentCompany: true }).find((group) => group.id === 'profile')?.fields).toContain('parentCompanyId')
    expect(createCompanyFormFields(t, { includeParentCompany: true }).map((field) => field.id)).toContain('parentCompanyId')
    expect(createCompanyDaneFiremyGroups(t, { includeParentCompany: true }).find((group) => group.id === 'businessProfile')?.fields).toContain('parentCompanyId')
    expect(createCompanyEditFields(t, { includeParentCompany: true }).map((field) => field.id)).toContain('parentCompanyId')
  })

  it('leaves the picker out of reused company forms that do not opt in', () => {
    expect(createCompanyFormGroups(t).find((group) => group.id === 'profile')?.fields).not.toContain('parentCompanyId')
    expect(createCompanyFormFields(t).map((field) => field.id)).not.toContain('parentCompanyId')
    expect(createCompanyDaneFiremyGroups(t).find((group) => group.id === 'businessProfile')?.fields).not.toContain('parentCompanyId')
    expect(createCompanyEditFields(t).map((field) => field.id)).not.toContain('parentCompanyId')
  })

  it('preserves the stored id when the detail API cannot hydrate the label and handles older responses', () => {
    expect(mapCompanyOverviewToFormValues(overview)).toMatchObject({ parentCompanyId: parentId, parentCompanyName: 'Parent' })
    expect(mapCompanyOverviewToFormValues({ ...overview, parentCompany: null })).toMatchObject({ parentCompanyId: parentId, parentCompanyName: '' })
    expect(mapCompanyOverviewToFormValues({ ...overview, parentCompanyId: undefined, parentCompany: undefined }).parentCompanyId).toBe('')
  })

  it('creates with a selected parent and omits a blank selection', () => {
    expect(buildCompanyPayload({ displayName: 'Child', parentCompanyId: parentId })).toEqual({ displayName: 'Child', parentCompanyId: parentId })
    expect(buildCompanyPayload({ displayName: 'Child', parentCompanyId: '' })).not.toHaveProperty('parentCompanyId')
  })

  it('sends only intentional changes from the initial parent, including explicit clears', () => {
    const values = { ...mapCompanyOverviewToFormValues(overview), id: COMPANY_ID, displayName: 'Renamed' }
    const options = { initialParentCompanyId: parentId.toUpperCase() }
    expect(buildCompanyEditPayload(values, undefined, undefined, options)).not.toHaveProperty('parentCompanyId')
    expect(buildCompanyEditPayload({ ...values, parentCompanyId: PERSON_ID }, undefined, undefined, options).parentCompanyId).toBe(PERSON_ID)
    expect(buildCompanyEditPayload({ ...values, parentCompanyId: '' }, undefined, undefined, options).parentCompanyId).toBeNull()
    expect(buildCompanyEditPayload({ ...values, parentCompanyId: null }, undefined, undefined, options).parentCompanyId).toBeNull()
    expect(buildCompanyEditPayload({ ...values, parentCompanyId: '' }, undefined, undefined, { initialParentCompanyId: null })).not.toHaveProperty('parentCompanyId')
    expect(buildCompanyEditPayload(values)).not.toHaveProperty('parentCompanyId')
  })
})

describe('company relationship types', () => {
  const options = { includeParentCompany: true, includeRelationshipTypes: true }
  const company = { id: COMPANY_ID, displayName: 'Acme' }
  const overview: CompanyOverview = {
    company, profile: null, customFields: {}, tags: [], comments: [],
    activities: [], interactions: [], deals: [], todos: [], people: [],
  }

  it.each([
    [createCompanyFormFields, createCompanyFormGroups, 'profile'],
    [createCompanyEditFields, createCompanyDaneFiremyGroups, 'businessProfile'],
  ] as const)('adds the opt-in field next to the parent in its existing group', (fields, groups, groupId) => {
    expect(fields(t, options).find((field) => field.id === 'relationshipType')).toMatchObject({
      type: 'custom',
      label: 'customers.companies.relationshipTypes.label',
    })
    const groupFields = groups(t, options).find((group) => group.id === groupId)?.fields ?? []
    expect(groupFields.slice(-2)).toEqual(['parentCompanyId', 'relationshipType'])
    expect(fields(t, { includeParentCompany: true }).map((field) => field.id)).not.toContain('relationshipType')
    expect(groups(t, { includeParentCompany: true }).find((group) => group.id === groupId)?.fields).not.toContain('relationshipType')
  })

  it('hydrates detail tokens from the company and handles older responses', () => {
    const relationshipType = ['retired', 'supplier']
    expect(mapCompanyOverviewToFormValues({ ...overview, company: { ...company, relationshipType } }).relationshipType).toEqual(relationshipType)
    expect(mapCompanyOverviewToFormValues(overview)).not.toHaveProperty('relationshipType')
    expect(mapCompanyOverviewToFormValues({ ...overview, company: { ...company, relationshipType: [] } }).relationshipType).toEqual([])
  })

  it('uses the company type validation rules only on opted-in forms', () => {
    const invalid = { ...company, relationshipType: null }
    for (const schema of [createCompanyFormSchema, createCompanyEditSchema]) {
      expect(schema(options).safeParse(invalid).success).toBe(false)
      expect(schema().safeParse(invalid).success).toBe(true)
      expect(schema(options).parse({ ...company, relationshipType: [' Partner ', 'PARTNER'] }).relationshipType).toEqual(['partner'])
    }
  })

  it('submits only a nonempty selection from an enabled create form in code-point order', () => {
    const values = { ...company, relationshipType: [' Supplier ', '𐀀', 'Ｐ', 'partner', 'SUPPLIER'] }
    expect(buildCompanyPayload(values)).not.toHaveProperty('relationshipType')
    expect(buildCompanyPayload({ ...values, relationshipType: [] }, undefined, undefined, options)).not.toHaveProperty('relationshipType')
    expect(buildCompanyPayload(values, undefined, undefined, options).relationshipType).toEqual(['partner', 'supplier', 'ｐ', '𐀀'])
  })

  it('compares the normalized edit selection with its baseline and distinguishes omission from clearing', () => {
    const relationshipType = [' Supplier ', 'PARTNER', 'supplier']
    const initial = { includeRelationshipTypes: true, initialRelationshipType: ['PARTNER', 'supplier'] }
    expect(buildCompanyEditPayload({ ...company, relationshipType })).not.toHaveProperty('relationshipType')
    expect(buildCompanyEditPayload({ ...company, relationshipType }, undefined, undefined, initial)).not.toHaveProperty('relationshipType')
    expect(buildCompanyEditPayload(company, undefined, undefined, initial)).not.toHaveProperty('relationshipType')
    expect(buildCompanyEditPayload({ ...company, relationshipType: [] }, undefined, undefined, {
      ...initial, includeRelationshipTypes: false,
    })).not.toHaveProperty('relationshipType')
    expect(buildCompanyEditPayload({ ...company, relationshipType: [] }, undefined, undefined, initial).relationshipType).toEqual([])
    expect(buildCompanyEditPayload({ ...company, parentCompanyId: PERSON_ID, relationshipType }, undefined, undefined, {
      includeRelationshipTypes: true, initialRelationshipType: [],
    })).toMatchObject({ relationshipType: ['partner', 'supplier'] })
    expect(buildCompanyEditPayload({ ...company, parentCompanyId: PERSON_ID }, undefined, undefined, initial)).not.toHaveProperty('parentCompanyId')
  })
})
