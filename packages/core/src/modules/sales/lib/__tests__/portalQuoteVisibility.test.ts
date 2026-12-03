/** @jest-environment node */
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { buildPortalQuoteFilter, resolvePortalQuoteViewer, type PortalQuoteViewer } from '../portalQuoteVisibility'

const TENANT = '00000000-0000-4000-8000-000000000001'
const ORG = '00000000-0000-4000-8000-000000000002'
const USER = '00000000-0000-4000-8000-000000000003'
const PERSON = '00000000-0000-4000-8000-000000000004'
const COMPANY = '00000000-0000-4000-8000-000000000005'
const PROFILE = '00000000-0000-4000-8000-000000000006'

const em = {} as EntityManager

type QuoteRow = Record<string, string | null>

function matchesCondition(quote: QuoteRow, condition: Record<string, unknown>): boolean {
  return Object.entries(condition).every(([key, expected]) => {
    if (key === '$or') return (expected as Record<string, unknown>[]).some((branch) => matchesCondition(quote, branch))
    if (expected && typeof expected === 'object' && '$in' in expected) {
      return (expected as { $in: unknown[] }).$in.includes(quote[key])
    }
    return quote[key] === expected
  })
}

function matchesFilter(quote: QuoteRow, filter: unknown): boolean {
  if (!filter) return false
  return matchesCondition(quote, filter as Record<string, unknown>)
}

function containerWith(registrations: Record<string, unknown>): AwilixContainer {
  return {
    resolve: (name: string) => {
      if (name in registrations) return registrations[name]
      const error = new Error(`Could not resolve '${name}'.`)
      error.name = 'AwilixResolutionError'
      throw error
    },
  } as unknown as AwilixContainer
}

function viewer(overrides: Partial<PortalQuoteViewer> = {}): PortalQuoteViewer {
  return {
    tenantId: TENANT,
    orgId: ORG,
    customerUserId: USER,
    personEntityId: null,
    customerEntityId: null,
    email: null,
    displayName: null,
    ...overrides,
  }
}

function auth(overrides: Partial<CustomerAuthContext> = {}): CustomerAuthContext {
  return {
    sub: USER,
    sid: 'session',
    type: 'customer',
    tenantId: TENANT,
    orgId: ORG,
    email: 'stale-jwt@example.com',
    displayName: 'Stale JWT name',
    customerEntityId: COMPANY,
    personEntityId: PERSON,
    resolvedFeatures: [],
    ...overrides,
  }
}

describe('buildPortalQuoteFilter', () => {
  test('person customer: quotes whose customer is the person', async () => {
    const filter = await buildPortalQuoteFilter(em, viewer({ personEntityId: PERSON }), containerWith({}))
    expect(filter).toEqual({ tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: PERSON }] })
  })

  test('company quote with this contact: the contact is the person profile id', async () => {
    const resolvePersonProfileIdForEntity = jest.fn().mockResolvedValue(PROFILE)
    const filter = await buildPortalQuoteFilter(
      em,
      viewer({ personEntityId: PERSON, customerEntityId: COMPANY }),
      containerWith({ customerReferenceReader: { resolvePersonProfileIdForEntity } }),
    )
    expect(resolvePersonProfileIdForEntity).toHaveBeenCalledWith(em, { tenantId: TENANT, organizationId: ORG }, PERSON)
    expect(filter).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      $or: [{ customerEntityId: PERSON }, { customerEntityId: COMPANY, customerContactId: PROFILE }],
    })
  })

  test('company quote sent to the user email: matches every lookup hash candidate', async () => {
    process.env.LOOKUP_HASH_PEPPER = 'visibility-pepper'
    const filter = await buildPortalQuoteFilter(
      em,
      viewer({ customerEntityId: COMPANY, email: 'buyer@example.com' }),
      containerWith({}),
    )
    expect(filter).toEqual({
      tenantId: TENANT,
      organizationId: ORG,
      $or: [{ customerEntityId: COMPANY, sentToEmailHash: { $in: lookupHashCandidates('buyer@example.com') } }],
    })
    delete process.env.LOOKUP_HASH_PEPPER
  })

  test('a colleague of the same company does not see a quote addressed to another user', async () => {
    const quote = {
      tenantId: TENANT,
      organizationId: ORG,
      customerEntityId: COMPANY,
      customerContactId: PROFILE,
      sentToEmailHash: hashForLookup('buyer@example.com'),
    }
    const profiles: Record<string, string> = { [PERSON]: PROFILE, 'colleague-person': 'colleague-profile' }
    const container = containerWith({
      customerReferenceReader: {
        resolvePersonProfileIdForEntity: jest.fn(async (_em: unknown, _scope: unknown, id: string) => profiles[id] ?? null),
      },
    })
    const owner = await buildPortalQuoteFilter(
      em,
      viewer({ personEntityId: PERSON, customerEntityId: COMPANY, email: 'buyer@example.com' }),
      container,
    )
    const colleague = await buildPortalQuoteFilter(
      em,
      viewer({ personEntityId: 'colleague-person', customerEntityId: COMPANY, email: 'colleague@example.com' }),
      container,
    )
    expect(matchesFilter(quote, owner)).toBe(true)
    expect(matchesFilter(quote, colleague)).toBe(false)
    expect(matchesFilter({ ...quote, customerContactId: null }, owner)).toBe(true)
    expect(matchesFilter({ ...quote, customerContactId: null, sentToEmailHash: null }, owner)).toBe(false)
  })

  test('null ids drop every branch', async () => {
    const reader = { resolvePersonProfileIdForEntity: jest.fn() }
    await expect(
      buildPortalQuoteFilter(em, viewer({ email: 'buyer@example.com' }), containerWith({ customerReferenceReader: reader })),
    ).resolves.toBeNull()
    expect(reader.resolvePersonProfileIdForEntity).not.toHaveBeenCalled()
  })

  test('a reader without resolvePersonProfileIdForEntity skips the contact branch only', async () => {
    const filter = await buildPortalQuoteFilter(
      em,
      viewer({ personEntityId: PERSON, customerEntityId: COMPANY }),
      containerWith({ customerReferenceReader: { resolveCustomerSnapshot: jest.fn() } }),
    )
    expect(filter).toEqual({ tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: PERSON }] })
  })

  test('an unregistered reader skips the contact branch', async () => {
    const filter = await buildPortalQuoteFilter(em, viewer({ personEntityId: PERSON, customerEntityId: COMPANY }), containerWith({}))
    expect(filter).toEqual({ tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: PERSON }] })
  })

  test('a person without a profile in the organization gets no contact branch', async () => {
    const filter = await buildPortalQuoteFilter(
      em,
      viewer({ personEntityId: PERSON, customerEntityId: COMPANY }),
      containerWith({ customerReferenceReader: { resolvePersonProfileIdForEntity: jest.fn().mockResolvedValue(null) } }),
    )
    expect(filter).toEqual({ tenantId: TENANT, organizationId: ORG, $or: [{ customerEntityId: PERSON }] })
  })
})

describe('resolvePortalQuoteViewer', () => {
  test('takes email and display name from customerUserService.findById, not from the JWT', async () => {
    const findById = jest.fn().mockResolvedValue({ email: 'db@example.com', displayName: 'DB Name' })
    const result = await resolvePortalQuoteViewer(containerWith({ customerUserService: { findById } }), auth())
    expect(findById).toHaveBeenCalledWith(USER, TENANT, ORG)
    expect(result).toEqual({
      tenantId: TENANT,
      orgId: ORG,
      customerUserId: USER,
      personEntityId: PERSON,
      customerEntityId: COMPANY,
      email: 'db@example.com',
      displayName: 'DB Name',
    })
  })

  test('without the service the email branch is dropped', async () => {
    const result = await resolvePortalQuoteViewer(containerWith({}), auth({ personEntityId: null }))
    expect(result.email).toBeNull()
    expect(result.displayName).toBeNull()
    await expect(buildPortalQuoteFilter(em, result, containerWith({}))).resolves.toBeNull()
  })

  test('a missing user drops the email', async () => {
    const findById = jest.fn().mockResolvedValue(null)
    const result = await resolvePortalQuoteViewer(containerWith({ customerUserService: { findById } }), auth())
    expect(result.email).toBeNull()
  })
})
