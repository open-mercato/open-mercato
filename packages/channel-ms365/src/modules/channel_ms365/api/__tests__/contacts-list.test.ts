/** @jest-environment node */

import { GraphApiError } from '../../lib/graph-request'
import { GraphContactsScopeMissingError, type GraphContactInput } from '../../lib/graph-contacts-client'
import { graphContactSchema } from '../../lib/graph-contacts-client'
import { encodeContactsCursor } from '../../lib/contacts-route-support'
import {
  COMPANY_ID,
  IMPORT_ID,
  ORG,
  OTHER_ORG,
  TENANT,
  USER,
  createContainer,
  createEm,
  createRbac,
  deniedAccess,
  grantedAccess,
  importRow,
  readJson,
  routeContext,
} from './harness'

const resolveContactsAccessMock = jest.fn()
const findLinksMock = jest.fn()
const findActiveImportMock = jest.fn()
const reportErrorMock = jest.fn()
let container = createContainer({})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: '22222222-2222-4222-8222-222222222222',
    filterIds: null,
    allowedIds: null,
    tenantId: '11111111-1111-4111-8111-111111111111',
  })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))
jest.mock('../../lib/contacts-access', () => ({
  ...jest.requireActual('../../lib/contacts-access'),
  resolveContactsAccess: (...args: unknown[]) => resolveContactsAccessMock(...args),
}))
jest.mock('../../lib/contact-import-store', () => ({
  ...jest.requireActual('../../lib/contact-import-store'),
  findContactImportLinksByContactIds: (...args: unknown[]) => findLinksMock(...args),
  findActiveContactImportForUser: (...args: unknown[]) => findActiveImportMock(...args),
}))

import { GET, metadata } from '../contacts/route'

function contact(input: Partial<GraphContactInput> & { id: string }) {
  return graphContactSchema.parse(input)
}

const PERSON_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const IMPORTED_PERSON_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DELETED_PERSON_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function createMatchService() {
  return {
    matchContacts: jest.fn(async (candidates: Array<{ key: string; emails: string[] }>) =>
      candidates.map((candidate) => {
        if (candidate.key === 'c-existing') {
          return {
            key: candidate.key,
            state: 'existing' as const,
            existingPeople: [
              { entityId: PERSON_ID, displayName: 'Ewa Nowak', email: 'ewa@acme.com', source: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
            ],
            company: { type: 'existing' as const, domain: 'acme.com', companies: [{ entityId: COMPANY_ID, displayName: 'Acme' }] },
          }
        }
        if (candidate.key === 'c-new') {
          return { key: candidate.key, state: 'new' as const, existingPeople: [], company: { type: 'new' as const, domain: 'globex.com' } }
        }
        return { key: candidate.key, state: 'new' as const, existingPeople: [], company: { type: 'none' as const, reason: 'free_mail' as const } }
      }),
    ),
    filterLivePersonIds: jest.fn(async (ids: string[]) => ids.filter((id) => id !== DELETED_PERSON_ID)),
    filterLiveCompanyIds: jest.fn(async (ids: string[]) => ids),
  }
}

function setup(
  options: { matchService?: ReturnType<typeof createMatchService> | null; rateLimiter?: unknown; progressService?: unknown } = {},
) {
  const matchService = options.matchService === undefined ? createMatchService() : options.matchService
  const services: Record<string, unknown> = { em: createEm(), rbacService: createRbac(['*']) }
  if (matchService) services.customerContactMatchService = matchService
  if (options.rateLimiter) services.rateLimiterService = options.rateLimiter
  if (options.progressService) services.progressService = options.progressService
  container = createContainer(services)
  return { matchService }
}

function request(query = ''): Request {
  return new Request(`http://localhost/api/channel_ms365/contacts${query}`)
}

describe('GET /api/channel_ms365/contacts', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findLinksMock.mockResolvedValue([])
    findActiveImportMock.mockResolvedValue(null)
  })

  it('requires the import feature and CRM read features', () => {
    expect(metadata.GET.requireFeatures).toEqual([
      'channel_ms365.contacts.import',
      'customers.people.view',
      'customers.companies.view',
    ])
  })

  it('classifies a page of contacts', async () => {
    const { matchService } = setup()
    const listContacts = jest.fn(async () => ({
      contacts: [
        contact({ id: 'c-existing', displayName: 'Ewa Nowak', givenName: 'Ewa', surname: 'Nowak', emailAddresses: [{ address: 'ewa@acme.com' }] }),
        contact({ id: 'c-new', displayName: 'Jan Kowalski', emailAddresses: [{ address: 'jan@globex.com' }], companyName: 'Globex Corp' }),
        contact({ id: 'c-imported', displayName: 'Ola', emailAddresses: [{ address: 'ola@gmail.com' }], mobilePhone: '+48 600 000 000' }),
        contact({ id: 'c-pending', displayName: 'Adam Mazur', emailAddresses: [{ address: 'adam@gmail.com' }] }),
        contact({ id: 'c-deleted', displayName: 'Iza Lis', emailAddresses: [{ address: 'iza@gmail.com' }] }),
      ],
      hasMoreFromGraph: false,
    }))
    resolveContactsAccessMock.mockResolvedValue(
      grantedAccess({ listContacts }, { mailboxEmails: ['alice@contoso.com', 'alice@fabrikam.com'] }),
    )
    findLinksMock.mockResolvedValue([
      { graphContactId: 'c-imported', state: 'done', personEntityId: IMPORTED_PERSON_ID },
      { graphContactId: 'c-pending', state: 'pending', personEntityId: null, importId: 'earlier-import' },
      { graphContactId: 'c-deleted', state: 'done', personEntityId: DELETED_PERSON_ID },
    ])

    const response = await GET(request('?pageSize=10'), routeContext())
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    const body = await readJson(response)
    expect(listContacts).toHaveBeenCalledWith({ skip: 0, top: 11, retry: 'request' })
    expect(findLinksMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT,
      organizationId: ORG,
      userId: USER,
      graphContactIds: ['c-existing', 'c-new', 'c-imported', 'c-pending', 'c-deleted'],
    })
    expect(matchService!.matchContacts).toHaveBeenCalledWith(
      expect.arrayContaining([{ key: 'c-new', emails: ['jan@globex.com'] }]),
      { tenantId: TENANT, organizationId: ORG },
      { excludeDomains: ['contoso.com', 'fabrikam.com'] },
    )
    expect(matchService!.filterLivePersonIds).toHaveBeenCalledWith(
      [IMPORTED_PERSON_ID, DELETED_PERSON_ID],
      { tenantId: TENANT, organizationId: ORG },
    )
    const items = body.items as Array<Record<string, unknown>>
    expect(items[0]).toEqual({
      contactId: 'c-existing',
      displayName: 'Ewa Nowak',
      givenName: 'Ewa',
      surname: 'Nowak',
      emails: ['ewa@acme.com'],
      phone: null,
      companyName: null,
      jobTitle: null,
      state: 'existing',
      needsName: false,
      existingPeople: [{ entityId: PERSON_ID, displayName: 'Ewa Nowak', email: 'ewa@acme.com' }],
      importedPersonEntityId: null,
      pendingLink: false,
      company: { type: 'existing', domain: 'acme.com', companies: [{ entityId: COMPANY_ID, displayName: 'Acme' }] },
    })
    expect(items[1]).toMatchObject({ state: 'new', company: { type: 'new', domain: 'globex.com', suggestedName: 'Globex Corp' } })
    expect(items[2]).toMatchObject({
      state: 'imported',
      importedPersonEntityId: IMPORTED_PERSON_ID,
      needsName: true,
      phone: '+48 600 000 000',
      company: { type: 'none', reason: 'free_mail' },
    })
    expect(items[3]).toMatchObject({ state: 'new', pendingLink: true, importedPersonEntityId: null })
    expect(items[4]).toMatchObject({ state: 'new', importedPersonEntityId: null, pendingLink: false })
    expect(body).toMatchObject({ pageSize: 10, hasMore: false, nextCursor: null })
    expect(findActiveImportMock).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT, organizationId: ORG, userId: USER })
  })

  describe('pendingLink', () => {
    const listContacts = () =>
      jest.fn(async () => ({
        contacts: [
          contact({ id: 'c-own', displayName: 'Adam Mazur', emailAddresses: [{ address: 'adam@gmail.com' }] }),
          contact({ id: 'c-crashed', displayName: 'Iza Lis', emailAddresses: [{ address: 'iza@gmail.com' }] }),
        ],
        hasMoreFromGraph: false,
      }))
    const pendingLinks = [
      { graphContactId: 'c-own', state: 'pending', personEntityId: null, importId: IMPORT_ID },
      { graphContactId: 'c-crashed', state: 'pending', personEntityId: null, importId: 'earlier-import' },
    ]

    async function pendingFlags() {
      const body = await readJson(await GET(request(), routeContext()))
      return (body.items as Array<{ contactId: string; pendingLink: boolean }>).map((item) => [item.contactId, item.pendingLink])
    }

    it('is false for links of the caller\'s own import that is still running', async () => {
      const progressService = { getJob: jest.fn(async () => ({ status: 'running', cancelRequestedAt: null })) }
      setup({ progressService })
      resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: listContacts() }))
      findLinksMock.mockResolvedValue(pendingLinks)
      findActiveImportMock.mockResolvedValue(importRow({ status: 'running', updatedAt: new Date() }))
      expect(await pendingFlags()).toEqual([['c-own', false], ['c-crashed', true]])
    })

    it('is true again once the caller\'s import is dead by the reconciliation rules', async () => {
      setup()
      resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: listContacts() }))
      findLinksMock.mockResolvedValue(pendingLinks)
      findActiveImportMock.mockResolvedValue(importRow({ status: 'running', updatedAt: new Date(Date.now() - 6 * 60 * 1000) }))
      expect(await pendingFlags()).toEqual([['c-own', true], ['c-crashed', true]])
    })

    it('is true for a queued import whose progress job was cancelled', async () => {
      setup({ progressService: { getJob: jest.fn(async () => ({ status: 'cancelled', cancelRequestedAt: new Date() })) } })
      resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: listContacts() }))
      findLinksMock.mockResolvedValue(pendingLinks)
      findActiveImportMock.mockResolvedValue(importRow({ status: 'queued', updatedAt: new Date() }))
      expect(await pendingFlags()).toEqual([['c-own', true], ['c-crashed', true]])
    })

    it('skips the active-import read when the page has no pending link', async () => {
      setup()
      resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: listContacts() }))
      findLinksMock.mockResolvedValue([])
      await GET(request(), routeContext())
      expect(findActiveImportMock).not.toHaveBeenCalled()
    })
  })

  it('pages with an opaque cursor over the raw Graph offset', async () => {
    setup()
    const listContacts = jest.fn(async () => ({
      contacts: [contact({ id: 'a' }), contact({ id: 'b' }), contact({ id: 'c' })],
      hasMoreFromGraph: true,
    }))
    resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts }))
    const body = await readJson(await GET(request(`?pageSize=2&cursor=${encodeContactsCursor(4)}`), routeContext()))
    expect(listContacts).toHaveBeenCalledWith({ skip: 4, top: 3, retry: 'request' })
    expect((body.items as unknown[]).length).toBe(2)
    expect(body.hasMore).toBe(true)
    expect(body.nextCursor).toBe(encodeContactsCursor(6))
  })

  it.each([
    ['garbage', 'not*base64'],
    ['negative offset', Buffer.from(JSON.stringify({ v: 1, offset: -1 })).toString('base64url')],
    ['offset beyond the ceiling', Buffer.from(JSON.stringify({ v: 1, offset: 100_001 })).toString('base64url')],
    ['unknown version', Buffer.from(JSON.stringify({ v: 2, offset: 0 })).toString('base64url')],
    ['folder cursor in Phase 2', Buffer.from(JSON.stringify({ v: 1, offset: 0, folderId: 'f' })).toString('base64url')],
  ])('rejects a tampered cursor (%s) with 400 invalid_cursor', async (_label, cursor) => {
    setup()
    const response = await GET(request(`?cursor=${encodeURIComponent(cursor)}`), routeContext())
    expect(response.status).toBe(400)
    expect(await readJson(response)).toMatchObject({ code: 'invalid_cursor' })
    expect(resolveContactsAccessMock).not.toHaveBeenCalled()
  })

  it.each([['?pageSize=0'], ['?pageSize=101'], ['?pageSize=abc'], ['?folderId=x'], ['?pageSize=10&pageSize=20']])(
    'rejects an invalid query %s with 400',
    async (query) => {
      setup()
      const response = await GET(request(query), routeContext())
      expect(response.status).toBe(400)
      expect(await readJson(response)).toMatchObject({ code: 'validation_failed' })
    },
  )

  it('answers 409 crm_unavailable before any access gate when the match service is not registered', async () => {
    setup({ matchService: null })
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'crm_unavailable' })
    expect(resolveContactsAccessMock).not.toHaveBeenCalled()
  })

  it.each([
    ['channel_not_connected'],
    ['channel_without_organization'],
    ['contacts_import_disabled'],
    ['contacts_scope_missing'],
    ['reauth_required'],
  ] as const)('maps the %s gate to 409', async (code) => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess(code))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toEqual({ error: expect.any(String), code })
  })

  it('carries the home organization on channel_in_other_organization', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(deniedAccess('channel_in_other_organization'))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'channel_in_other_organization', organizationId: OTHER_ORG })
  })

  it('maps a Graph 403 to 409 contacts_scope_missing', async () => {
    setup()
    const scopeError = new GraphContactsScopeMissingError(new GraphApiError('denied', 403, 'ErrorAccessDenied'))
    resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: jest.fn(async () => { throw scopeError }) }))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(409)
    expect(await readJson(response)).toMatchObject({ code: 'contacts_scope_missing' })
  })

  it('maps a Graph throttle to 503 provider_unavailable with retryAfterMs', async () => {
    setup()
    const throttled = new GraphApiError('throttled', 429, 'TooManyRequests', { retryAfterMs: 5000 })
    resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: jest.fn(async () => { throw throttled }) }))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(503)
    expect(await readJson(response)).toEqual({ error: expect.any(String), code: 'provider_unavailable', retryAfterMs: 5000 })
    expect(reportErrorMock).toHaveBeenCalledWith(
      throttled,
      expect.objectContaining({ module: 'channel_ms365', code: 'channel_ms365.contacts_provider_unavailable' }),
    )
  })

  it('returns the shared 429 body when the per-user limit is exceeded', async () => {
    const consume = jest.fn(async () => ({ allowed: false, remainingPoints: 0, msBeforeNext: 30_000, consumedPoints: 61 }))
    setup({ rateLimiter: { consume } })
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(429)
    expect(consume).toHaveBeenCalledWith(`${TENANT}:${USER}`, expect.objectContaining({ points: 30, duration: 60 }))
    expect(resolveContactsAccessMock).not.toHaveBeenCalled()
  })

  it('reports a non-Graph failure and answers 500', async () => {
    setup()
    resolveContactsAccessMock.mockResolvedValue(grantedAccess({ listContacts: jest.fn(async () => { throw new TypeError('bug') }) }))
    const response = await GET(request(), routeContext())
    expect(response.status).toBe(500)
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(TypeError),
      expect.objectContaining({ code: 'channel_ms365.contacts_fetch_failed' }),
    )
  })
})
