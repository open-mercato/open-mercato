/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ORG_ID = '88888888-8888-4888-8888-888888888888'
const THREAD_ID = '44444444-4444-4444-8444-444444444444'
const STAFF_ID = '55555555-5555-4555-8555-555555555555'
const REP_ID = '66666666-6666-4666-8666-666666666666'
const GONE_REP_ID = '77777777-7777-4777-8777-777777777777'
const NAMELESS_REP_ID = '12121212-1212-4212-8212-121212121212'
const CUSTOMER_USER_ID = '13131313-1313-4313-8313-131313131313'
const PROPOSAL_CART_ID = '14141414-1414-4414-8414-141414141414'

type FakeRow = Record<string, unknown>

let seededThreads: FakeRow[] = []
let seededChildren: Map<unknown, FakeRow[]> = new Map()
let seededUsers: FakeRow[] = []
let services: Record<string, unknown> = {}

const mockDictionary: Record<string, string> = {
  'assisted_selling.errors.thread_not_found': 'Selling conversation not found.',
  'assisted_selling.errors.forbidden': 'You do not have permission to do this.',
  'assisted_selling.errors.detail_failed': 'Failed to load the selling conversation.',
  'assisted_selling.participants.roleLabel.guest': 'Guest',
  'assisted_selling.participants.roleLabel.customer': 'Customer',
  'assisted_selling.participants.roleLabel.teamMember': 'Team member',
  'assisted_selling.participants.roleLabel.formerTeamMember': 'Former team member',
}

function matchesWhere(row: FakeRow, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition && typeof condition === 'object' && '$in' in (condition as object)) {
      return ((condition as { $in: unknown[] }).$in).includes(row[key])
    }
    return (row[key] ?? null) === (condition ?? null)
  })
}

const mockFindOne = jest.fn(async (_em: unknown, _entity: unknown, where: Record<string, unknown>) =>
  seededThreads.find((row) => matchesWhere(row, where)) ?? null,
)
const mockFind = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === UserRef) return seededUsers.filter((row) => matchesWhere(row, where))
  return (seededChildren.get(entity) ?? []).filter((row) => matchesWhere(row, where))
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => mockFind(...(args as [unknown, unknown, Record<string, unknown>])),
}))

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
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

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => mockDictionary[key] ?? fallback ?? key })),
}))

import { GET, metadata, openApi } from '../route'
import { User as UserRef } from '@open-mercato/core/modules/auth/data/entities'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingProposal } from '../../../../data/entities'

const resolveScopeMock = resolveOrganizationScopeForRequest as jest.MockedFunction<typeof resolveOrganizationScopeForRequest>
const featureRejectedMock = isSelectionRejectedByFeatureScope as jest.MockedFunction<typeof isSelectionRejectedByFeatureScope>

const at = new Date('2026-12-22T10:00:00.000Z')
const staffAuth = { sub: STAFF_ID, tenantId: TENANT_ID, orgId: ORG_ID }

function threadRow(overrides: FakeRow = {}): FakeRow {
  return {
    id: THREAD_ID,
    tenantId: TENANT_ID,
    organizationId: THREAD_ORG_ID,
    storeId: '15151515-1515-4515-8515-151515151515',
    buyerCartId: '16161616-1616-4616-8616-161616161616',
    customerId: null,
    customerUserId: null,
    status: 'open',
    modeSnapshot: 'rep',
    assignedActorId: REP_ID,
    liveProposalCount: 0,
    lastActivityAt: at,
    closedAt: null,
    createdAt: at,
    updatedAt: new Date('2026-12-22T10:05:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

function child(id: string, extra: FakeRow): FakeRow {
  return { id, tenantId: TENANT_ID, organizationId: THREAD_ORG_ID, threadId: THREAD_ID, deletedAt: null, ...extra }
}

const pricedLine = {
  id: '17171717-1717-4717-8717-171717171717',
  productId: '18181818-1818-4818-8818-181818181818',
  variantId: null,
  sku: 'SKU-1',
  name: 'Widget',
  quantity: '100.0000',
  unitPriceNet: '9.8765',
  unitPriceGross: '12.1481',
  taxRate: '23.00',
  priceKindId: null,
  priceRowId: '19191919-1919-4919-8919-191919191919',
  lineTotals: { net: '987.65' },
}

function proposalRow(id: string, extra: FakeRow = {}): FakeRow {
  return child(id, {
    proposalCartId: PROPOSAL_CART_ID,
    targetCartId: '16161616-1616-4616-8616-161616161616',
    authoredByActorType: 'rep',
    authoredByActorId: REP_ID,
    status: 'published',
    publishedAt: at,
    expiresAt: new Date('2026-12-25T10:00:00.000Z'),
    resolvedAt: null,
    supersededByProposalId: null,
    mergeLogId: null,
    updatedAt: new Date('2026-12-22T10:01:00.000Z'),
    ...extra,
  })
}

const mockGetPricedLines = jest.fn()
const mockUserHasAllFeatures = jest.fn()

function callGet(options: { auth?: FakeRow | null; id?: string } = {}) {
  const id = options.id ?? THREAD_ID
  return GET(new Request(`http://localhost/api/assisted_selling/threads/${id}`), {
    auth: options.auth === undefined ? staffAuth : options.auth,
    params: Promise.resolve({ id }),
  } as never)
}

function grantMatcher(granted: string[]) {
  return async (_userId: string, required: string[]) =>
    required.every((feature) => granted.some((grant) => grant === feature || (grant.endsWith('.*') && feature.startsWith(grant.slice(0, -1)))))
}

beforeEach(() => {
  jest.clearAllMocks()
  seededThreads = [threadRow()]
  seededChildren = new Map([
    [AssistedSellingParticipant, []],
    [AssistedSellingMessage, []],
    [AssistedSellingProposal, []],
  ])
  seededUsers = [{ id: REP_ID, tenantId: TENANT_ID, name: 'Rep One', deletedAt: null }]
  mockUserHasAllFeatures.mockImplementation(grantMatcher(['assisted_selling.threads.view', 'cart.proposals.view']))
  mockGetPricedLines.mockResolvedValue({ currencyCode: 'EUR', status: 'active', expiresAt: at, lines: [pricedLine] })
  services = {
    em: fakeEm,
    rbacService: { userHasAllFeatures: mockUserHasAllFeatures },
    cartService: { getProposalCartPricedLines: mockGetPricedLines },
  }
  featureRejectedMock.mockReturnValue(false)
  resolveScopeMock.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID, THREAD_ORG_ID], allowedIds: [ORG_ID, THREAD_ORG_ID] } as never)
})

describe('GET /api/assisted_selling/threads/:id', () => {
  it('declares both features in route metadata', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['assisted_selling.threads.view', 'cart.proposals.view'] })
    expect(openApi.methods.GET).toBeDefined()
  })

  it('answers 401 without a principal and 400 invalid_thread_id for a non-uuid id', async () => {
    expect((await callGet({ auth: null })).status).toBe(401)
    const invalid = await callGet({ id: 'nope' })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: 'invalid_thread_id' })
  })

  it('fails closed with 422 organization_selection_invalid and expires om_selected_org on rejected selection', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [THREAD_ORG_ID], allowedIds: [THREAD_ORG_ID], selectionRejected: true } as never)
    const response = await callGet()
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on empty or feature-rejected organization scope', async () => {
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [] } as never)
    expect((await callGet()).status).toBe(403)

    featureRejectedMock.mockReturnValueOnce(true)
    resolveScopeMock.mockResolvedValueOnce({ selectedId: null, filterIds: [], allowedIds: [THREAD_ORG_ID], selectionRejected: true } as never)
    expect((await callGet()).status).toBe(403)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it.each([
    ['an unknown thread', () => { seededThreads = [] }],
    ['an erased thread', () => { seededThreads = [threadRow({ deletedAt: at })] }],
    ['another organization of the tenant', () => { seededThreads = [threadRow({ organizationId: '99999999-9999-4999-8999-999999999999' })] }],
    ['another tenant', () => { seededThreads = [threadRow({ tenantId: '98989898-9898-4898-8898-989898989898' })] }],
  ])('answers 404 for %s before checking features', async (_label, arrange) => {
    arrange()
    const response = await callGet()
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Selling conversation not found.', code: 'thread_not_found' })
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
  })

  it('checks both features in the thread organization and answers 403 without cart.proposals.view', async () => {
    mockUserHasAllFeatures.mockImplementation(grantMatcher(['assisted_selling.threads.view']))
    const response = await callGet()
    expect(response.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(STAFF_ID, ['assisted_selling.threads.view', 'cart.proposals.view'], {
      tenantId: TENANT_ID,
      organizationId: THREAD_ORG_ID,
    })
    expect(mockFind).not.toHaveBeenCalled()
  })

  it('accepts wildcard grants', async () => {
    mockUserHasAllFeatures.mockImplementation(grantMatcher(['assisted_selling.*', 'cart.*']))
    expect((await callGet()).status).toBe(200)
  })

  it('reads a closed thread', async () => {
    seededThreads = [threadRow({ status: 'closed', closedAt: at })]
    const body = await (await callGet()).json()
    expect(body.thread).toMatchObject({ status: 'closed', closedAt: at.toISOString() })
  })

  it('returns the thread with its version and the assignee name', async () => {
    const body = await (await callGet()).json()
    expect(body.thread).toMatchObject({
      id: THREAD_ID,
      organizationId: THREAD_ORG_ID,
      assignedActorId: REP_ID,
      assignedActorName: 'Rep One',
      updatedAt: '2026-12-22T10:05:00.000Z',
    })
  })

  it('hides the name of a departed assignee', async () => {
    seededUsers = [{ id: REP_ID, tenantId: TENANT_ID, name: 'Rep One', deletedAt: at }]
    const body = await (await callGet()).json()
    expect(body.thread.assignedActorName).toBeNull()
  })

  it('filters every dependent read by tenant, the thread organization, the thread and deletedAt', async () => {
    await callGet()
    for (const entity of [AssistedSellingParticipant, AssistedSellingMessage, AssistedSellingProposal]) {
      const call = mockFind.mock.calls.find((entry) => entry[1] === entity)
      expect(call?.[2]).toEqual({ tenantId: TENANT_ID, organizationId: THREAD_ORG_ID, threadId: THREAD_ID, deletedAt: null })
    }
  })

  it('labels participants with a NULL display name in all four cases, keeping stored names', async () => {
    seededUsers = [
      { id: REP_ID, tenantId: TENANT_ID, name: 'Rep One', deletedAt: null },
      { id: NAMELESS_REP_ID, tenantId: TENANT_ID, name: null, deletedAt: null },
      { id: GONE_REP_ID, tenantId: TENANT_ID, name: 'Gone Rep', deletedAt: at },
    ]
    seededChildren.set(AssistedSellingParticipant, [
      child('20202020-2020-4020-8020-202020202020', { actorType: 'buyer', actorId: null, displayName: null, joinedAt: at, leftAt: null }),
      child('21212121-2121-4121-8121-212121212121', { actorType: 'buyer', actorId: CUSTOMER_USER_ID, displayName: null, joinedAt: at, leftAt: null }),
      child('22222222-0000-4000-8000-000000000000', { actorType: 'rep', actorId: GONE_REP_ID, displayName: null, joinedAt: at, leftAt: null }),
      child('23232323-2323-4323-8323-232323232323', { actorType: 'rep', actorId: NAMELESS_REP_ID, displayName: null, joinedAt: at, leftAt: null }),
      child('24242424-2424-4424-8424-242424242424', { actorType: 'rep', actorId: '25252525-2525-4525-8525-252525252525', displayName: null, joinedAt: at, leftAt: null }),
      child('26262626-2626-4626-8626-262626262626', { actorType: 'rep', actorId: REP_ID, displayName: 'Rep One', joinedAt: at, leftAt: at }),
    ])

    const body = await (await callGet()).json()

    expect(body.participants.map((row: FakeRow) => [row.displayName, row.displayLabel])).toEqual([
      [null, 'Guest'],
      [null, 'Customer'],
      [null, 'Former team member'],
      [null, 'Team member'],
      [null, 'Former team member'],
      ['Rep One', 'Rep One'],
    ])
    expect(body.participants[5]).toMatchObject({ leftAt: at.toISOString(), joinedAt: at.toISOString() })
    const userRead = mockFind.mock.calls.find((call) => call[1] === UserRef && !('deletedAt' in call[2]))
    expect(userRead?.[2]).toEqual({ id: { $in: [GONE_REP_ID, NAMELESS_REP_ID, '25252525-2525-4525-8525-252525252525', REP_ID] }, tenantId: TENANT_ID })
    expect(userRead?.[3]).toEqual({ fields: ['id', 'deletedAt'] })
  })

  it('returns messages with a nullable participant id', async () => {
    seededChildren.set(AssistedSellingMessage, [
      child('27272727-2727-4727-8727-272727272727', { participantId: null, body: 'System note', bodyFormat: 'text', proposalId: null, sentAt: at }),
    ])
    const body = await (await callGet()).json()
    expect(body.messages).toEqual([
      { id: '27272727-2727-4727-8727-272727272727', participantId: null, body: 'System note', bodyFormat: 'text', proposalId: null, sentAt: at.toISOString() },
    ])
  })

  it('returns proposals with updatedAt and the priced lines unchanged', async () => {
    seededChildren.set(AssistedSellingProposal, [proposalRow('28282828-2828-4828-8828-282828282828')])

    const body = await (await callGet()).json()

    expect(body.proposals).toEqual([
      expect.objectContaining({
        id: '28282828-2828-4828-8828-282828282828',
        updatedAt: '2026-12-22T10:01:00.000Z',
        currencyCode: 'EUR',
        lines: [pricedLine],
        linesAvailable: true,
      }),
    ])
    expect(mockGetPricedLines).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationId: THREAD_ORG_ID, proposalCartId: PROPOSAL_CART_ID })
  })

  it.each([
    ['a purged proposal cart (null)', () => mockGetPricedLines.mockResolvedValue(null), false],
    ['a failing read', () => mockGetPricedLines.mockRejectedValue(new Error('cart down')), true],
    ['a cartService without the read', () => { services.cartService = {} }, false],
    ['no cartService', () => { delete services.cartService }, false],
  ])('marks lines unavailable for %s and still answers 200', async (_label, arrange, reported) => {
    seededChildren.set(AssistedSellingProposal, [proposalRow('28282828-2828-4828-8828-282828282828')])
    arrange()

    const response = await callGet()

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.proposals[0]).toMatchObject({ lines: [], linesAvailable: false, currencyCode: null })
    expect(mockReportError).toHaveBeenCalledTimes(reported ? 1 : 0)
  })

  it('answers 500 detail_failed for an unexpected read error', async () => {
    mockFind.mockRejectedValueOnce(new Error('db down'))
    const response = await callGet()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Failed to load the selling conversation.' })
  })
})
