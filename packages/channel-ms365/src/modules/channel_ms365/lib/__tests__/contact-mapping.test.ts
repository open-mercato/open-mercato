import {
  CONTACT_EMAILS_LIMIT,
  MS365_CONTACTS_SOURCE,
  collectContactEmails,
  emailDomain,
  mailboxDomains,
  mapCompanyCreateInput,
  mapContactToPersonInput,
  normalizeBusinessDomain,
  pickPrimaryEmail,
  pickPrimaryPhone,
  resolveContactName,
  suggestCompanyName,
  toContactPreview,
  toMatchCandidate,
} from '../contact-mapping'
import { graphContactSchema, type GraphContact } from '../graph-contacts-client'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const COMPANY = '55555555-5555-4555-8555-555555555555'

function contact(overrides: Record<string, unknown> = {}): GraphContact {
  return graphContactSchema.parse({
    id: 'AAMk-1',
    displayName: 'Jan Kowalski',
    givenName: 'Jan',
    surname: 'Kowalski',
    emailAddresses: [{ address: 'jan@acme.com' }],
    companyName: 'Acme',
    jobTitle: 'CTO',
    department: 'Board',
    mobilePhone: '+48 600 100 200',
    businessPhones: ['+48 22 100 20 30'],
    ...overrides,
  })
}

const baseOptions = { tenantId: TENANT, organizationId: ORG }

describe('domains', () => {
  it('normalizes business domains like the customers helper', () => {
    expect(normalizeBusinessDomain('WWW.Acme.COM.')).toBe('acme.com')
    expect(normalizeBusinessDomain('@acme.com')).toBe('acme.com')
    expect(normalizeBusinessDomain('localhost')).toBeNull()
    expect(normalizeBusinessDomain('acme .com')).toBeNull()
    expect(normalizeBusinessDomain('https://acme.com')).toBeNull()
    expect(normalizeBusinessDomain(null)).toBeNull()
  })

  it('extracts the email domain and the importer mailbox domains', () => {
    expect(emailDomain('Jan@Mail.Acme.com')).toBe('mail.acme.com')
    expect(emailDomain('no-at-sign')).toBeNull()
    expect(emailDomain('trailing@')).toBeNull()
    expect(mailboxDomains(['alice@contoso.com', 'bob@Contoso.com', null, 'x@sub.contoso.com'])).toEqual(['contoso.com', 'sub.contoso.com'])
  })
})

describe('emails and match candidates', () => {
  it('keeps valid addresses in order, de-duplicated case-insensitively, capped at five, and flags drops', () => {
    const result = collectContactEmails(
      contact({
        emailAddresses: [
          { address: 'not-an-email' },
          { address: ' Jan@Acme.com ' },
          { address: 'jan@acme.com' },
          ...Array.from({ length: 6 }, (_, index) => ({ address: `p${index}@example.com` })),
        ],
      }),
    )
    expect(result.dropped).toBe(true)
    expect(result.emails).toHaveLength(CONTACT_EMAILS_LIMIT)
    expect(result.emails[0]).toBe('Jan@Acme.com')
    expect(collectContactEmails(contact()).dropped).toBe(false)
  })

  it('builds the match candidate keyed by the contact id with lowercased emails', () => {
    expect(toMatchCandidate(contact({ emailAddresses: [{ address: 'Jan@Acme.com' }, { address: 'jan@gmail.com' }] }))).toEqual({
      key: 'AAMk-1',
      emails: ['jan@acme.com', 'jan@gmail.com'],
    })
    expect(toMatchCandidate(contact({ emailAddresses: [] }))).toEqual({ key: 'AAMk-1', emails: [] })
  })

  it('chooses the email whose domain produced the company decision, else the first one', () => {
    const emails = ['jan@gmail.com', 'Jan@Acme.com']
    expect(pickPrimaryEmail(emails, 'acme.com')).toBe('Jan@Acme.com')
    expect(pickPrimaryEmail(emails, 'other.com')).toBe('jan@gmail.com')
    expect(pickPrimaryEmail(emails, null)).toBe('jan@gmail.com')
    expect(pickPrimaryEmail([], 'acme.com')).toBeNull()
  })
})

describe('phones', () => {
  it('prefers the mobile number, falls back to the first business number, and drops numbers the validator rejects', () => {
    expect(pickPrimaryPhone(contact())).toEqual({ phone: '+48 600 100 200', dropped: false })
    expect(pickPrimaryPhone(contact({ mobilePhone: null }))).toEqual({ phone: '+48 22 100 20 30', dropped: false })
    expect(pickPrimaryPhone(contact({ mobilePhone: '600 100 200' }))).toEqual({ phone: '+48 22 100 20 30', dropped: true })
    expect(pickPrimaryPhone(contact({ mobilePhone: '600 100 200', businessPhones: ['ext. 12'] }))).toEqual({ phone: null, dropped: true })
    expect(pickPrimaryPhone(contact({ mobilePhone: null, businessPhones: [] }))).toEqual({ phone: null, dropped: false })
  })
})

describe('names', () => {
  it('uses givenName / surname first', () => {
    expect(resolveContactName(contact())).toEqual({ firstName: 'Jan', lastName: 'Kowalski', displayName: 'Jan Kowalski', needsName: false })
  })

  it('falls back to the display name tokens', () => {
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName: 'Anna Maria  Nowak' }))).toEqual({
      firstName: 'Anna',
      lastName: 'Maria Nowak',
      displayName: 'Anna Maria Nowak',
      needsName: false,
    })
    expect(resolveContactName(contact({ givenName: 'Anna', surname: null, displayName: 'Anna Nowak' })).lastName).toBe('Nowak')
  })

  it('needs a name when a part is still missing, and never splits an email-shaped display name', () => {
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName: 'Anna' })).needsName).toBe(true)
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName: 'anna.nowak@acme.com' }))).toMatchObject({
      firstName: null,
      lastName: null,
      needsName: true,
    })
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName: null })).displayName).toBeNull()
  })

  it('takes a complete override over every Graph field and builds the display name when Graph has none', () => {
    expect(resolveContactName(contact({ displayName: null }), { firstName: ' Ewa ', lastName: 'Lis' })).toEqual({
      firstName: 'Ewa',
      lastName: 'Lis',
      displayName: 'Ewa Lis',
      needsName: false,
    })
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName: 'Anna' }), { firstName: 'Ewa', lastName: ' ' }).needsName).toBe(true)
  })

  it.each([
    ['a single-token display name', 'Anna'],
    ['an email-shaped display name', 'anna.nowak@acme.com'],
  ])('lets an override replace %s', (_label, displayName) => {
    expect(resolveContactName(contact({ givenName: null, surname: null, displayName }), { firstName: 'Ewa', lastName: 'Lis' }))
      .toEqual({ firstName: 'Ewa', lastName: 'Lis', displayName: 'Ewa Lis', needsName: false })
  })
})

describe('mapContactToPersonInput', () => {
  it('maps every field per the spec and never writes consent fields', () => {
    const result = mapContactToPersonInput(
      contact({ emailAddresses: [{ address: 'jan@gmail.com' }, { address: 'jan@acme.com' }] }),
      { ...baseOptions, companyDomain: 'acme.com', companyEntityId: COMPANY, ownerUserId: USER },
    )
    expect(result).toEqual({
      ok: true,
      notes: [],
      input: {
        tenantId: TENANT,
        organizationId: ORG,
        firstName: 'Jan',
        lastName: 'Kowalski',
        displayName: 'Jan Kowalski',
        primaryEmail: 'jan@acme.com',
        primaryPhone: '+48 600 100 200',
        jobTitle: 'CTO',
        department: 'Board',
        companyEntityId: COMPANY,
        ownerUserId: USER,
        source: MS365_CONTACTS_SOURCE,
      },
    })
    if (result.ok) expect(Object.keys(result.input)).not.toContain('newsletterOptIn')
  })

  it('returns name_missing before any command input is built', () => {
    expect(mapContactToPersonInput(contact({ givenName: null, surname: null, displayName: 'Cher' }), baseOptions)).toEqual({
      ok: false,
      code: 'name_missing',
      notes: [],
    })
  })

  it('omits optional fields that are absent and records drops', () => {
    const result = mapContactToPersonInput(
      contact({ emailAddresses: [{ address: 'broken' }], mobilePhone: '123', businessPhones: [], jobTitle: '  ', department: null }),
      baseOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.input).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      firstName: 'Jan',
      lastName: 'Kowalski',
      displayName: 'Jan Kowalski',
      source: MS365_CONTACTS_SOURCE,
    })
    expect(result.notes).toEqual(['email_dropped', 'phone_dropped'])
  })

  it('truncates to the customers validator limits and notes each truncation', () => {
    const long = (length: number) => 'x'.repeat(length)
    const result = mapContactToPersonInput(
      contact({
        givenName: long(130),
        surname: long(121),
        displayName: long(250),
        jobTitle: long(151),
        department: long(400),
      }),
      baseOptions,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.input.firstName).toHaveLength(120)
    expect(result.input.lastName).toHaveLength(120)
    expect(result.input.displayName).toHaveLength(200)
    expect(result.input.jobTitle).toHaveLength(150)
    expect(result.input.department).toHaveLength(150)
    expect(result.notes).toEqual([
      'first_name_truncated',
      'last_name_truncated',
      'display_name_truncated',
      'job_title_truncated',
      'department_truncated',
    ])
  })

  it('never splits a surrogate pair when truncating', () => {
    const result = mapContactToPersonInput(contact({ givenName: `${'a'.repeat(119)}😀` }), baseOptions)
    expect(result.ok && result.input.firstName).toBe('a'.repeat(119))
  })

  it('uses the name override and falls back to the joined name for the display name', () => {
    const result = mapContactToPersonInput(contact({ givenName: null, surname: null, displayName: null }), {
      ...baseOptions,
      nameOverride: { firstName: 'Ewa', lastName: 'Lis' },
    })
    expect(result.ok && result.input).toMatchObject({ firstName: 'Ewa', lastName: 'Lis', displayName: 'Ewa Lis' })
  })

  it('writes the override as the display name over a single-token Graph name', () => {
    const result = mapContactToPersonInput(contact({ givenName: null, surname: null, displayName: 'Anna' }), {
      ...baseOptions,
      nameOverride: { firstName: 'Ewa', lastName: 'Lis' },
    })
    expect(result.ok && result.input).toMatchObject({ firstName: 'Ewa', lastName: 'Lis', displayName: 'Ewa Lis' })
  })
})

describe('companies', () => {
  it('suggests the company name from companyName, else the domain', () => {
    expect(suggestCompanyName(contact(), 'acme.com')).toBe('Acme')
    expect(suggestCompanyName(contact({ companyName: ' ' }), 'acme.com')).toBe('acme.com')
  })

  it('builds the company create input from the user-edited name, companyName, then domain', () => {
    expect(mapCompanyCreateInput({ ...baseOptions, domain: 'www.acme.com', contact: contact(), name: ' Acme Corp ', ownerUserId: USER })).toEqual({
      input: { ...baseOptions, displayName: 'Acme Corp', domain: 'acme.com', ownerUserId: USER, source: MS365_CONTACTS_SOURCE },
      notes: [],
    })
    expect(mapCompanyCreateInput({ ...baseOptions, domain: 'acme.com', contact: contact() })?.input.displayName).toBe('Acme')
    expect(mapCompanyCreateInput({ ...baseOptions, domain: 'acme.com', contact: contact({ companyName: null }) })?.input.displayName).toBe('acme.com')
    expect(mapCompanyCreateInput({ ...baseOptions, domain: 'acme.com', contact: contact(), name: 'y'.repeat(201) })?.notes).toEqual([
      'company_name_truncated',
    ])
    expect(mapCompanyCreateInput({ ...baseOptions, domain: 'not a domain', contact: contact() })).toBeNull()
  })
})

describe('toContactPreview', () => {
  it('projects the review row fields', () => {
    expect(toContactPreview(contact({ mobilePhone: '600 100 200' }))).toEqual({
      contactId: 'AAMk-1',
      displayName: 'Jan Kowalski',
      givenName: 'Jan',
      surname: 'Kowalski',
      emails: ['jan@acme.com'],
      phone: '600 100 200',
      companyName: 'Acme',
      jobTitle: 'CTO',
      needsName: false,
    })
    expect(toContactPreview(contact({ givenName: null, surname: null, displayName: 'Cher' })).needsName).toBe(true)
  })
})
