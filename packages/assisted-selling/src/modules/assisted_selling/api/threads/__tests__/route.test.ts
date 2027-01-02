/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CART_ORG_ID = '88888888-8888-4888-8888-888888888888'
const CART_ID = '33333333-3333-4333-8333-333333333333'
const STORE_ID = '44444444-4444-4444-8444-444444444444'
const STAFF_ID = '55555555-5555-4555-8555-555555555555'
const REP_ID = '66666666-6666-4666-8666-666666666666'
const CUSTOMER_ID = '77777777-7777-4777-8777-777777777777'

type FakeRow = Record<string, unknown>

const CustomerEntityToken = { name: 'CustomerEntity' }

let seededThreads: FakeRow[] = []
let seededCustomers: FakeRow[] = []
let seededUsers: FakeRow[] = []
let guards: MutationGuard[] = []
let services: Record<string, unknown> = {}
let bodyPayload: unknown = { cartId: CART_ID }

function makeThreadRow(overrides: FakeRow = {}): FakeRow {
  const now = new Date('2026-12-18T10:00:00.000Z')
  return {
    id: 'thread-1',
    organizationId: ORG_ID,
    storeId: STORE_ID,
    buyerCartId: CART_ID,
    customerId: null,
    customerUserId: null,
    status: 'open',
    modeSnapshot: 'rep',
    assignedActorId: null,
    liveProposalCount: 0,
    lastActivityAt: now,
    closedAt: null,
    createdAt: now,
    updatedAt: new Date('2026-12-18T10:05:00.000Z'),
    ...overrides,
  }
}

const mockFindAndCount = jest.fn(async (..._args: unknown[]) => [seededThreads, seededThreads.length])
const mockFindWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  const ids = (where.id as { $in: string[] } | undefined)?.$in ?? []
  if (entity === CustomerEntityToken) return seededCustomers.filter((row) => ids.includes(row.id as string))
  if (entity === UserRef) {
    return seededUsers.filter((row) => ids.includes(row.id as string) && (where.deletedAt !== null || !row.deletedAt))
  }
  return []
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCount(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...(args as [unknown, unknown, Record<string, unknown>])),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => guards),
}))

const fakeEm: FakeRow = {}
fakeEm.fork = jest.fn(() => fakeEm)

const container = {
  resolve: jest.fn((name: string) => {
    if (name in services) return services[name]
    throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: jest.fn(async () => bodyPayload),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string, params?: Record<string, string | number>) => {
      const template = fallback ?? `t:${key}`
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, token: string) =>
        params[token] !== undefined ? String(params[token]) : match,
      )
    },
  })),
}))

import { GET, POST, openApi } from '../route'
import { User as UserRef } from '@open-mercato/core/modules/auth/data/entities'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'

const resolveScopeMock = resolveOrganizationScopeForRequest as jest.MockedFunction<typeof resolveOrganizationScopeForRequest>
const featureRejectedMock = isSelectionRejectedByFeatureScope as jest.MockedFunction<typeof isSelectionRejectedByFeatureScope>

const openResult = {
  threadId: 'thread-1',
  organizationId: CART_ORG_ID,
  storeId: STORE_ID,
  buyerCartId: CART_ID,
  customerId: null,
  customerUserId: null,
  status: 'open',
  modeSnapshot: 'rep',
  liveProposalCount: 0,
  lastActivityAt: '2026-12-18T10:00:00.000Z',
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
  participantId: 'participant-1',
  messageId: null,
}

const mockCommandBusExecute = jest.fn(async (..._args: unknown[]) => ({ result: openResult }))
const basket = { id: CART_ID, tenantId: TENANT_ID, organizationId: CART_ORG_ID, storeId: STORE_ID, kind: 'basket', status: 'active' }
const mockGetForOrganizations = jest.fn(async (..._args: unknown[]): Promise<FakeRow | null> => basket)

const staffAuth = { sub: STAFF_ID, tenantId: TENANT_ID, orgId: ORG_ID }

function routeCtx(auth: FakeRow | null = staffAuth) {
  return { auth } as never
}

function callGet(query = '', auth: FakeRow | null = staffAuth) {
  return GET(new Request(`http://localhost/api/assisted_selling/threads${query}`), routeCtx(auth))
}

function callPost(auth: FakeRow | null = staffAuth) {
  return POST(new Request('http://localhost/api/assisted_selling/threads', { method: 'POST' }), routeCtx(auth))
}

beforeEach(() => {
  jest.clearAllMocks()
  seededThreads = []
  seededCustomers = []
  seededUsers = []
  guards = []
  bodyPayload = { cartId: CART_ID }
  mockGetForOrganizations.mockResolvedValue(basket)
  mockCommandBusExecute.mockResolvedValue({ result: openResult })
  services = {
    em: fakeEm,
    commandBus: { execute: mockCommandBusExecute },
    cartService: { getForOrganizations: mockGetForOrganizations },
    CustomerEntity: CustomerEntityToken,
  }
  featureRejectedMock.mockReturnValue(false)
  resolveScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID, CART_ORG_ID], allowedIds: [ORG_ID, CART_ORG_ID] } as never)
})

describe('GET /api/assisted_selling/threads', () => {
  it('answers 401 without a principal', async () => {
    const response = await callGet('', null)
    expect(response.status).toBe(401)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('scopes the list to the tenant and caller organizations, newest activity first', async () => {
    seededThreads = [makeThreadRow()]

    const response = await callGet()

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({ total: 1, page: 1, pageSize: 25 })
    expect(body.items[0]).toMatchObject({ id: 'thread-1', updatedAt: '2026-12-18T10:05:00.000Z', customerName: null })
    const [, , where, options] = mockFindAndCount.mock.calls[0] as [unknown, unknown, FakeRow, FakeRow]
    expect(where).toMatchObject({ tenantId: TENANT_ID, deletedAt: null, organizationId: { $in: [ORG_ID, CART_ORG_ID] } })
    expect(options).toMatchObject({ orderBy: { lastActivityAt: 'DESC' }, limit: 25, offset: 0 })
  })

  it('fails closed with 403 without querying when the caller has no organizations', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] } as never)

    const response = await callGet('', { sub: STAFF_ID, tenantId: TENANT_ID, orgId: null })

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'forbidden' })
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('does not restore the home organization when the ACL denies every organization', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] } as never)
    const response = await callGet()
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'forbidden' })
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('fails closed with 422 organization_selection_invalid and expires om_selected_org on GET when selection is rejected', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [CART_ORG_ID], allowedIds: [CART_ORG_ID], selectionRejected: true } as never)

    const response = await callGet()

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on feature-rejected selection or null scope during GET', async () => {
    featureRejectedMock.mockReturnValueOnce(true)
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [CART_ORG_ID], selectionRejected: true } as never)
    expect((await callGet()).status).toBe(403)

    resolveScopeMock.mockResolvedValueOnce(null as never)
    expect((await callGet()).status).toBe(403)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('intersects filterIds with allowedIds so raw home org never leaks into thread listing', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: CART_ORG_ID, filterIds: [ORG_ID, CART_ORG_ID], allowedIds: [CART_ORG_ID] } as never)
    const response = await callGet()
    expect(response.status).toBe(200)
    const [, , where] = mockFindAndCount.mock.calls[0] as [unknown, unknown, FakeRow]
    expect(where.organizationId).toEqual({ $in: [CART_ORG_ID] })
  })

  it('fails closed with 503 organization_scope_unavailable when scope resolution throws', async () => {
    resolveScopeMock.mockRejectedValueOnce(new Error('scope service unavailable'))

    const response = await callGet()

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_unavailable' })
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it.each([
    ['?assignedActorId=me', { assignedActorId: STAFF_ID }],
    ['?assignedActorId=unassigned', { assignedActorId: null }],
    [`?assignedActorId=${REP_ID}`, { assignedActorId: REP_ID }],
    [`?storeId=${STORE_ID}&status=closed`, { storeId: STORE_ID, status: 'closed' }],
    ['?hasLiveProposals=true', { liveProposalCount: { $gt: 0 } }],
  ])('applies the filter %s', async (query, expected) => {
    const response = await callGet(query)
    expect(response.status).toBe(200)
    const [, , where] = mockFindAndCount.mock.calls[0] as [unknown, unknown, FakeRow]
    expect(where).toMatchObject(expected)
  })

  it('treats hasLiveProposals=false as no filter', async () => {
    await callGet('?hasLiveProposals=false')
    const [, , where] = mockFindAndCount.mock.calls[0] as [unknown, unknown, FakeRow]
    expect(where.liveProposalCount).toBeUndefined()
  })

  it.each(['?pageSize=101', '?status=archived', '?assignedActorId=someone'])('answers 400 for %s', async (query) => {
    const response = await callGet(query)
    expect(response.status).toBe(400)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('resolves names through findWithDecryption, the assignee by name only and scoped to the tenant', async () => {
    seededThreads = [makeThreadRow({ customerId: CUSTOMER_ID, assignedActorId: REP_ID })]
    seededCustomers = [{ id: CUSTOMER_ID, displayName: 'Alice Buyer' }]
    seededUsers = [{ id: REP_ID, name: 'Rep One', email: 'rep@example.com' }]

    const body = await (await callGet()).json()

    expect(body.items[0]).toMatchObject({ customerName: 'Alice Buyer', assignedActorName: 'Rep One' })
    const customerCall = mockFindWithDecryption.mock.calls.find((call) => call[1] !== UserRef)
    expect(customerCall?.[2]).toMatchObject({ tenantId: TENANT_ID, organizationId: { $in: [ORG_ID] } })
    const userCall = mockFindWithDecryption.mock.calls.find((call) => call[1] === UserRef)
    expect(userCall?.[2]).toMatchObject({ tenantId: TENANT_ID, deletedAt: null })
    expect((userCall?.[3] as { fields: string[] }).fields).not.toContain('email')
  })

  it('hides the name of a departed (deleted) assignee', async () => {
    seededThreads = [makeThreadRow({ assignedActorId: REP_ID })]
    seededUsers = [{ id: REP_ID, name: 'Rep One', email: 'rep@example.com', deletedAt: new Date('2026-12-19T00:00:00.000Z') }]

    const body = await (await callGet()).json()

    expect(body.items[0]).toMatchObject({ assignedActorId: REP_ID, assignedActorName: null })
    expect(JSON.stringify(body)).not.toContain('Rep One')
  })

  it('never falls back to the assignee email when the name is blank', async () => {
    seededThreads = [makeThreadRow({ assignedActorId: REP_ID })]
    seededUsers = [{ id: REP_ID, name: '  ', email: 'rep@example.com' }]

    const body = await (await callGet()).json()

    expect(body.items[0].assignedActorName).toBeNull()
    expect(JSON.stringify(body)).not.toContain('rep@example.com')
  })

  it('answers customerName null without querying customers when CustomerEntity is not registered', async () => {
    delete services.CustomerEntity
    seededThreads = [makeThreadRow({ customerId: CUSTOMER_ID })]

    const response = await callGet()

    expect(response.status).toBe(200)
    expect((await response.json()).items[0].customerName).toBeNull()
    expect(mockFindWithDecryption.mock.calls.some((call) => call[1] === CustomerEntityToken)).toBe(false)
  })

  it('answers 500 list_failed and never leaks the raw error', async () => {
    mockFindAndCount.mockRejectedValueOnce(new Error('relation does not exist'))

    const response = await callGet()

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body.error).toBe('t:assisted_selling.errors.list_failed')
    expect(JSON.stringify(body)).not.toContain('relation')
  })
})

describe('POST /api/assisted_selling/threads', () => {
  it('answers 401 without a principal', async () => {
    const response = await callPost(null)
    expect(response.status).toBe(401)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('fails closed with 422 without clearing om_selected_org when selection is rejected on POST', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [CART_ORG_ID], allowedIds: [CART_ORG_ID], selectionRejected: true } as never)
    const response = await callPost()
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockGetForOrganizations).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on explicitly empty or null scope during POST', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] } as never)
    expect((await callPost()).status).toBe(403)
    resolveScopeMock.mockResolvedValueOnce(null as never)
    expect((await callPost()).status).toBe(403)
    expect(mockGetForOrganizations).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('opens the thread through the command bus and answers 201', async () => {
    bodyPayload = { cartId: CART_ID, message: 'Hello' }

    const response = await callPost()

    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({ ok: true, result: openResult })
    const [commandId, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow; ctx: FakeRow }]
    expect(commandId).toBe('assisted_selling.thread.open')
    expect(options.input).toEqual({ tenantId: TENANT_ID, cartId: CART_ID, message: 'Hello' })
    expect(options.ctx).toMatchObject({ selectedOrganizationId: CART_ORG_ID, organizationIds: [ORG_ID, CART_ORG_ID] })
  })

  it.each([{}, { cartId: 'cart-1' }, { cartId: CART_ID, organizationId: ORG_ID }])('answers 400 for body %p', async (payload) => {
    bodyPayload = payload
    const response = await callPost()
    expect(response.status).toBe(400)
    expect(mockGetForOrganizations).not.toHaveBeenCalled()
  })

  it('answers 400 with a localized 2000-character limit error and preserves the zod too_big issue for a message over 2000 characters', async () => {
    bodyPayload = { cartId: CART_ID, message: 'x'.repeat(2001) }
    const response = await callPost()
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Message cannot exceed 2000 characters.')
    expect(body.issues[0]).toMatchObject({ code: 'too_big', origin: 'string', maximum: 2000, path: ['message'] })
    expect(mockGetForOrganizations).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 404 before the guards for a missing cart or a proposal cart', async () => {
    const guardValidate = jest.fn(async () => ({ ok: true as const }))
    guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create'], validate: guardValidate }]

    mockGetForOrganizations.mockResolvedValueOnce(null)
    expect((await callPost()).status).toBe(404)
    mockGetForOrganizations.mockResolvedValueOnce({ ...basket, kind: 'proposal' })
    expect((await callPost()).status).toBe(404)

    expect(guardValidate).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('answers 503 cart_read_unavailable when the cart read member is missing', async () => {
    services.cartService = {}
    const response = await callPost()
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'cart_read_unavailable' })
  })

  it('runs the guards with the cart organization and the caller id, resolving features itself', async () => {
    const seen: FakeRow[] = []
    guards = [
      {
        id: 'test.record',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate(input) {
          seen.push(input as unknown as FakeRow)
          return { ok: true }
        },
      },
    ]

    await callPost()

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ tenantId: TENANT_ID, organizationId: CART_ORG_ID, userId: STAFF_ID, resourceKind: 'assisted_selling.thread' })
  })

  it('answers with the guard status and body when a guard denies, never dispatching the command', async () => {
    guards = [
      {
        id: 'test.deny',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate() {
          return { ok: false, status: 422, body: { error: 'blocked by test guard', code: 'test_guard_blocked' } }
        },
      },
    ]

    const response = await callPost()

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'blocked by test guard', code: 'test_guard_blocked' })
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('applies a guard modifiedPayload and runs afterSuccess', async () => {
    const afterSuccess = jest.fn(async () => undefined)
    guards = [
      {
        id: 'test.transform',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate() {
          return { ok: true, modifiedPayload: { message: 'transformed note' }, shouldRunAfterSuccess: true }
        },
        afterSuccess,
      },
    ]

    const response = await callPost()

    expect(response.status).toBe(201)
    const [, options] = mockCommandBusExecute.mock.calls[0] as [string, { input: FakeRow }]
    expect(options.input.message).toBe('transformed note')
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it('keeps a command interceptor rejection status and body', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CommandInterceptorError('blocked', { status: 423, body: { error: 'locked by interceptor', code: 'interceptor_locked' } }),
    )

    const response = await callPost()

    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'locked by interceptor', code: 'interceptor_locked' })
  })

  it('forwards a command CrudHttpError with its code', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(
      new CrudHttpError(409, { error: '[internal] thread_already_open', code: 'thread_already_open', threadId: 'thread-9' }),
    )

    const response = await callPost()

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'thread_already_open', threadId: 'thread-9' })
  })

  it('answers 500 unexpected for an unknown failure', async () => {
    mockCommandBusExecute.mockRejectedValueOnce(new Error('boom'))

    const response = await callPost()

    expect(response.status).toBe(500)
    expect((await response.json()).error).toBe('t:assisted_selling.errors.unexpected')
  })
})

describe('openApi', () => {
  it('documents GET and POST with every status the route answers', () => {
    const getStatuses = [...openApi.methods.GET!.responses!, ...openApi.methods.GET!.errors!].map((entry) => entry.status)
    const postStatuses = [...openApi.methods.POST!.responses!, ...openApi.methods.POST!.errors!].map((entry) => entry.status)
    expect(getStatuses).toEqual(expect.arrayContaining([200, 400, 401, 403, 503]))
    expect(postStatuses).toEqual(expect.arrayContaining([201, 400, 401, 403, 404, 409, 503]))
  })
})
