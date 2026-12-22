/** @jest-environment node */
import { inspect } from 'node:util'
import { asValue, createContainer, type AwilixContainer } from 'awilix'

const mockLoggerInfo = jest.fn()
const mockLoggerWarn = jest.fn()
const mockLoggerError = jest.fn()
jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger: Record<string, unknown> = {
    trace: () => undefined,
    debug: () => undefined,
    info: (...args: unknown[]) => mockLoggerInfo(...args),
    warn: (...args: unknown[]) => mockLoggerWarn(...args),
    error: (...args: unknown[]) => mockLoggerError(...args),
  }
  logger.child = () => logger
  return { ...jest.requireActual('@open-mercato/shared/lib/logger'), createLogger: () => logger }
})

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

const mockGetAuthFromRequest = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

const mockCreateRequestContainer = jest.fn()
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

const mockResolveOrganizationScopeForRequest = jest.fn()
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

const mockResolveRouteRecordReadGuard = jest.fn()
jest.mock('@open-mercato/shared/lib/access/route', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/access/route'),
  resolveRouteRecordReadGuard: (...args: unknown[]) => mockResolveRouteRecordReadGuard(...args),
}))

const mockRunRouteMutationGuards = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/route-mutation-guard'),
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

const mockResolveSupportedLocalesForRequest = jest.fn()
jest.mock('@open-mercato/shared/lib/i18n/locale-registry', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/locale-registry'),
  resolveSupportedLocalesForRequest: (...args: unknown[]) => mockResolveSupportedLocalesForRequest(...args),
}))

const mockRequestHeaders = { acceptLanguage: '', localeCookie: '' }
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'locale' && mockRequestHeaders.localeCookie ? { name, value: mockRequestHeaders.localeCookie } : undefined,
  }),
  headers: async () => new Headers({ 'accept-language': mockRequestHeaders.acceptLanguage }),
}))

const mockListGrantsForViewerOnPerson = jest.fn()
const mockListSharedChannelIds = jest.fn()
jest.mock('../../../../../lib/conversationShares', () => ({
  ...jest.requireActual('../../../../../lib/conversationShares'),
  listGrantsForViewerOnPerson: (...args: unknown[]) => mockListGrantsForViewerOnPerson(...args),
  listSharedChannelIds: (...args: unknown[]) => mockListSharedChannelIds(...args),
}))

const mockResolveEmailThreadMembership = jest.fn()
const mockLoadEmailThreadWindowMessages = jest.fn()
jest.mock('../../../../../lib/personEmailThreads', () => ({
  ...jest.requireActual('../../../../../lib/personEmailThreads'),
  resolveEmailThreadMembership: (...args: unknown[]) => mockResolveEmailThreadMembership(...args),
  loadEmailThreadWindowMessages: (...args: unknown[]) => mockLoadEmailThreadWindowMessages(...args),
}))

const mockReadSummaryEpoch = jest.fn()
const mockResolveStaffUserIdsByEmail = jest.fn()
jest.mock('../../../../../lib/emailThreadSummaryStore', () => ({
  readSummaryEpoch: (...args: unknown[]) => mockReadSummaryEpoch(...args),
  resolveStaffUserIdsByEmail: (...args: unknown[]) => mockResolveStaffUserIdsByEmail(...args),
  lockSummaryEpoch: jest.fn(),
}))

const mockCheckEmailThreadSummaryRateLimit = jest.fn()
jest.mock('../../../../../lib/emailThreadSummaryGuards', () => ({
  ...jest.requireActual('../../../../../lib/emailThreadSummaryGuards'),
  checkEmailThreadSummaryRateLimit: (...args: unknown[]) => mockCheckEmailThreadSummaryRateLimit(...args),
}))

const mockRunEmailThreadSummary = jest.fn()
jest.mock('../../../../../lib/emailThreadSummaryRunner', () => ({
  runEmailThreadSummary: (...args: unknown[]) => mockRunEmailThreadSummary(...args),
}))

import { NextResponse } from 'next/server'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CustomerEmailThreadSummary, CustomerInteraction } from '../../../../../data/entities'
import { computeMessageSetDigest } from '../../../../../lib/emailThreadSummary'
import type { EmailThreadWindowEntry } from '../../../../../lib/personEmailThreads'
import routeDefault, { metadata, openApi, POST } from '../route'

const actualPersonEmailThreads: typeof import('../../../../../lib/personEmailThreads') = jest.requireActual(
  '../../../../../lib/personEmailThreads',
)

const INTERACTION_ID = '550e8400-e29b-41d4-a716-446655440001'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORGANIZATION_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_USER_ID = '77777777-7777-4777-8777-777777777777'
const ENTITY_ID = '55555555-5555-4555-8555-555555555555'
const ANCHOR_LINK_ID = '88888888-8888-4888-8888-888888888801'
const OLDER_LINK_ID = '88888888-8888-4888-8888-888888888802'
const NEWER_MESSAGE_ID = '99999999-9999-4999-8999-999999999901'
const OLDER_MESSAGE_ID = '99999999-9999-4999-8999-999999999902'
const SUMMARY_ID = '66666666-6666-4666-8666-666666666666'
const THREAD_KEY = 'thread-key-alpha'
const EPOCH = 7
const SUMMARY_TEXT = 'ZXQ-MARKER the customer threatens to cancel the renewal unless pricing changes'
const SENTIMENT = 'negative'
const STORED_SUMMARY_TEXT = 'STORED-MARKER the customer asked for a new quote'
const STORED_CREATED_AT = new Date('2026-12-10T08:30:00.000Z')
const NOT_FOUND_BODY = { error: 'Email not found' }
const INTERACTION_ENTITY_TYPE = 'customers:customer_interaction'
const PERSON_ENTITY_TYPE = 'customers:customer_entity'
const GRANTED_FEATURES = ['customers.interactions.view', 'customers.email.summarize']

type JsonBody = Record<string, unknown>
type Anchor = {
  id: string
  organizationId: string | null
  entity: { id: string } | null
  externalMessageId: string | null
  authorUserId: string | null
  visibility: string | null
  channelId: string | null
  interactionType: string
}

const WINDOW: EmailThreadWindowEntry[] = [
  {
    messageId: NEWER_MESSAGE_ID,
    updatedAt: '2026-12-02T10:00:00.000Z',
    linkId: ANCHOR_LINK_ID,
    authorUserId: null,
    occurredAt: new Date('2026-12-02T10:00:00.000Z'),
  },
  {
    messageId: OLDER_MESSAGE_ID,
    updatedAt: null,
    linkId: OLDER_LINK_ID,
    authorUserId: USER_ID,
    occurredAt: new Date('2026-12-01T10:00:00.000Z'),
  },
]
const MESSAGE_SET_DIGEST = computeMessageSetDigest(WINDOW)

function buildAnchor(overrides: Partial<Anchor> = {}): Anchor {
  return {
    id: INTERACTION_ID,
    organizationId: ORGANIZATION_ID,
    entity: { id: ENTITY_ID },
    externalMessageId: ANCHOR_LINK_ID,
    authorUserId: USER_ID,
    visibility: 'shared',
    channelId: null,
    interactionType: 'email',
    ...overrides,
  }
}

function buildWindowMessages(bodies: { newer: string | null; older: string | null }) {
  const base = {
    messageId: null,
    rfcMessageId: null,
    references: [],
    authoredByViewer: false,
    authorName: null,
    to: [],
    cc: [],
    providerKey: null,
  }
  return [
    {
      threadKey: THREAD_KEY,
      authorUserId: null,
      message: {
        ...base,
        id: ANCHOR_LINK_ID,
        direction: 'inbound',
        fromName: 'Ada Customer',
        fromEmail: 'Ada@Customer.test',
        subject: 'Renewal terms',
        bodyText: bodies.newer,
        sentAt: '2026-12-02T10:00:00.000Z',
      },
    },
    {
      threadKey: THREAD_KEY,
      authorUserId: USER_ID,
      message: {
        ...base,
        id: OLDER_LINK_ID,
        direction: 'outbound',
        fromName: null,
        fromEmail: null,
        subject: 'Renewal terms',
        bodyText: bodies.older,
        sentAt: '2026-12-01T10:00:00.000Z',
      },
    },
  ]
}

function buildStoredSummary() {
  return {
    id: SUMMARY_ID,
    summary: STORED_SUMMARY_TEXT,
    sentiment: 'positive',
    messageCount: 2,
    createdAt: STORED_CREATED_AT,
  }
}

function createInflightCache() {
  const entries = new Map<string, unknown>()
  return {
    entries,
    get: jest.fn(async (key: string) => entries.get(key) ?? null),
    set: jest.fn(async (key: string, value: unknown, _options?: { ttl?: number }) => {
      entries.set(key, value)
    }),
    delete: jest.fn(async (key: string) => entries.delete(key)),
  }
}

type Harness = {
  container: AwilixContainer
  rootEm: { fork: jest.Mock }
  forks: Array<{ forkIndex: number }>
  rbacService: { loadAcl: jest.Mock }
  commandBus: { execute: jest.Mock }
  cache: ReturnType<typeof createInflightCache>
  threadReader: { listThreadMessageIds: jest.Mock }
  recordAccess: { canRead: jest.Mock; filterIds: jest.Mock; projectRecord: jest.Mock }
  runAfterSuccess: jest.Mock
  findAnchor: jest.Mock
  findSummary: jest.Mock
}

let harness: Harness

function buildHarness(options: { withThreadReader?: boolean; withCache?: boolean } = {}): Harness {
  const forks: Array<{ forkIndex: number }> = []
  const rootEm = {
    fork: jest.fn(() => {
      const fork = { forkIndex: forks.length }
      forks.push(fork)
      return fork
    }),
  }
  const rbacService = {
    loadAcl: jest.fn(async () => ({ features: [...GRANTED_FEATURES], isSuperAdmin: false, organizations: null })),
  }
  const commandBus = {
    execute: jest.fn(async () => ({ result: { id: SUMMARY_ID, inserted: true }, logEntry: null })),
  }
  const cache = createInflightCache()
  const threadReader = { listThreadMessageIds: jest.fn() }
  const container = createContainer()
  container.register({
    em: asValue(rootEm),
    rbacService: asValue(rbacService),
    commandBus: asValue(commandBus),
  })
  if (options.withCache !== false) container.register({ cache: asValue(cache) })
  if (options.withThreadReader !== false) container.register({ messageThreadReader: asValue(threadReader) })

  const recordAccess = {
    canRead: jest.fn(async () => true),
    projectRecord: jest.fn(async (_entityType: string, record: Record<string, unknown>) => record),
    filterIds: jest.fn(async (_entityType: string, ids: readonly string[]) => [...ids]),
  }
  const runAfterSuccess = jest.fn(async () => undefined)
  const findAnchor = jest.fn(async (): Promise<Anchor | null> => buildAnchor())
  const findSummary = jest.fn(async (): Promise<ReturnType<typeof buildStoredSummary> | null> => null)

  mockCreateRequestContainer.mockResolvedValue(container)
  mockResolveRouteRecordReadGuard.mockReturnValue(recordAccess)
  mockRunRouteMutationGuards.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, runAfterSuccess })
  mockFindOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
    const entity = args[1]
    if (entity === CustomerInteraction) return findAnchor(...(args as []))
    if (entity === CustomerEmailThreadSummary) return findSummary(...(args as []))
    throw new Error('[internal] unexpected findOneWithDecryption target')
  })

  return { container, rootEm, forks, rbacService, commandBus, cache, threadReader, recordAccess, runAfterSuccess, findAnchor, findSummary }
}

function request(): Request {
  return new Request(`http://localhost/api/customers/interactions/${INTERACTION_ID}/thread-summary`, { method: 'POST' })
}

async function callRoute(id: string = INTERACTION_ID): Promise<{ response: Response; status: number; body: JsonBody }> {
  const response = await POST(request(), { params: Promise.resolve({ id }) })
  const body = (await response.json()) as JsonBody
  return { response, status: response.status, body }
}

function expectNoGeneration(): void {
  expect(mockRunEmailThreadSummary).not.toHaveBeenCalled()
  expect(harness.commandBus.execute).not.toHaveBeenCalled()
}

function expectMarkerReleased(): void {
  expect(harness.cache.set).toHaveBeenCalledTimes(1)
  const markerKey = harness.cache.set.mock.calls[0][0]
  expect(harness.cache.delete).toHaveBeenCalledWith(markerKey)
  expect(harness.cache.entries.size).toBe(0)
}

function serialize(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true, breakLength: Infinity })
}

function lastCommandCall(): { commandId: string; input: JsonBody; ctx: JsonBody } {
  const [commandId, options] = harness.commandBus.execute.mock.calls[0] as [string, { input: JsonBody; ctx: JsonBody }]
  return { commandId, input: options.input, ctx: options.ctx }
}

const originalForcedLocale = process.env.OM_FORCE_LOCALE

beforeEach(() => {
  jest.clearAllMocks()
  delete process.env.OM_FORCE_LOCALE
  mockRequestHeaders.acceptLanguage = ''
  mockRequestHeaders.localeCookie = ''
  mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID })
  mockResolveOrganizationScopeForRequest.mockResolvedValue({
    selectedId: ORGANIZATION_ID,
    filterIds: [ORGANIZATION_ID],
    allowedIds: [ORGANIZATION_ID],
    tenantId: TENANT_ID,
  })
  mockReadSummaryEpoch.mockResolvedValue(EPOCH)
  mockResolveStaffUserIdsByEmail.mockResolvedValue(new Map<string, string>())
  mockListGrantsForViewerOnPerson.mockResolvedValue([])
  mockListSharedChannelIds.mockResolvedValue([])
  mockResolveSupportedLocalesForRequest.mockResolvedValue(['en', 'pl', 'de'])
  mockResolveEmailThreadMembership.mockResolvedValue({ ok: true, threadKey: THREAD_KEY, window: WINDOW })
  mockLoadEmailThreadWindowMessages.mockResolvedValue(
    buildWindowMessages({ newer: 'We will cancel unless the price changes.', older: 'Here is the renewal offer.' }),
  )
  mockCheckEmailThreadSummaryRateLimit.mockResolvedValue(null)
  mockRunEmailThreadSummary.mockResolvedValue({ ok: true, output: { summary: SUMMARY_TEXT, sentiment: SENTIMENT } })
  harness = buildHarness()
})

afterAll(() => {
  if (originalForcedLocale === undefined) delete process.env.OM_FORCE_LOCALE
  else process.env.OM_FORCE_LOCALE = originalForcedLocale
})

describe('POST /api/customers/interactions/[id]/thread-summary — contract', () => {
  it('documents POST and requires only the interaction view feature declaratively', () => {
    expect(metadata.POST.requireAuth).toBe(true)
    expect(metadata.POST.requireFeatures).toEqual(['customers.interactions.view'])
    expect(metadata.path).toBe('/customers/interactions/[id]/thread-summary')
    expect(openApi.methods.POST).toBeDefined()
    expect(Object.keys(openApi.methods)).toEqual(['POST'])
    expect(openApi.methods.POST.responses.map((entry) => entry.status)).toEqual([200])
    expect(openApi.methods.POST.errors.map((entry) => entry.status)).toEqual([400, 401, 403, 404, 422, 429])
    expect(routeDefault).toBe(POST)
  })

  it('documents busy as a 200 refusal next to the other reasons', () => {
    const [okResponse] = openApi.methods.POST.responses
    const refusal = { ok: false, reason: 'busy' }
    expect(okResponse.schema.safeParse(refusal).success).toBe(true)
    expect(okResponse.schema.safeParse({ ok: false, reason: 'pending' }).success).toBe(false)
    expect(openApi.methods.POST.description).toContain('reason=busy')
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — caller checks', () => {
  it('answers 400 for an id that is not a uuid before authenticating', async () => {
    const { status, body } = await callRoute('not-a-uuid')

    expect(status).toBe(400)
    expect(body).toEqual({ error: 'Invalid interaction id' })
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it.each([
    ['no session', null],
    ['a session without a subject', { tenantId: TENANT_ID }],
    ['a session without a tenant', { sub: USER_ID }],
  ])('answers 401 for %s', async (_label, auth) => {
    mockGetAuthFromRequest.mockResolvedValue(auth)

    const { status, body } = await callRoute()

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  it('uses the auth the API dispatcher already verified instead of reading the request again', async () => {
    const response = await POST(request(), {
      params: Promise.resolve({ id: INTERACTION_ID }),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID } as never,
    })

    expect(response.status).toBe(200)
    expect(mockGetAuthFromRequest).not.toHaveBeenCalled()
  })

  it('answers 403 for an API key before reading anything', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'api_key:1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID, isApiKey: true })

    const { status, body } = await callRoute()

    expect(status).toBe(403)
    expect(body).toEqual({ error: 'Forbidden' })
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockReadSummaryEpoch).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — anchor readability', () => {
  const notFoundCases: Array<[string, () => void]> = [
    ['the anchor interaction does not exist', () => harness.findAnchor.mockResolvedValue(null)],
    ['the anchor has no externalMessageId', () => harness.findAnchor.mockResolvedValue(buildAnchor({ externalMessageId: null }))],
    ['the anchor has no CRM record', () => harness.findAnchor.mockResolvedValue(buildAnchor({ entity: null }))],
    ['the anchor has no organization', () => harness.findAnchor.mockResolvedValue(buildAnchor({ organizationId: null }))],
    [
      'the organization is outside the caller scope',
      () =>
        mockResolveOrganizationScopeForRequest.mockResolvedValue({
          selectedId: OTHER_ORGANIZATION_ID,
          filterIds: [OTHER_ORGANIZATION_ID],
          allowedIds: [OTHER_ORGANIZATION_ID],
          tenantId: TENANT_ID,
        }),
    ],
    [
      'the record guard denies the interaction',
      () => harness.recordAccess.canRead.mockImplementation(async (entityType: string) => entityType !== INTERACTION_ENTITY_TYPE),
    ],
    [
      'the record guard denies the CRM record',
      () => harness.recordAccess.canRead.mockImplementation(async (entityType: string) => entityType !== PERSON_ENTITY_TYPE),
    ],
    [
      'field access masks the email body',
      () =>
        harness.recordAccess.projectRecord.mockImplementation(async (_entityType: string, record: Record<string, unknown>) => ({
          ...record,
          body: '***',
        })),
    ],
    [
      'field access removes the email subject',
      () => harness.recordAccess.projectRecord.mockImplementation(async () => ({ body: 'readable' })),
    ],
    [
      'the email is private to another user',
      () => harness.findAnchor.mockResolvedValue(buildAnchor({ visibility: 'private', authorUserId: OTHER_USER_ID })),
    ],
    [
      'the thread membership cannot place the anchor',
      () => mockResolveEmailThreadMembership.mockResolvedValue({ ok: false, reason: 'not_found' }),
    ],
  ]

  it.each(notFoundCases)('answers the one generic 404 when %s', async (_label, arrange) => {
    arrange()

    const { status, body } = await callRoute()

    expect(status).toBe(404)
    expect(body).toEqual(NOT_FOUND_BODY)
    expect(harness.findSummary).not.toHaveBeenCalled()
    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('loads the anchor as a live email of the tenant with only the fields it needs', async () => {
    await callRoute()

    expect(harness.findAnchor).toHaveBeenCalledTimes(1)
    const [em, entity, where, options, scope] = harness.findAnchor.mock.calls[0] as unknown[]
    expect(em).toBe(harness.forks[0])
    expect(entity).toBe(CustomerInteraction)
    expect(where).toEqual({ id: INTERACTION_ID, tenantId: TENANT_ID, deletedAt: null, interactionType: 'email' })
    expect(options).toEqual({
      fields: ['id', 'organizationId', 'entity', 'externalMessageId', 'authorUserId', 'visibility', 'channelId', 'interactionType'],
    })
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
  })

  it('checks the record guard for both the interaction and the CRM record', async () => {
    await callRoute()

    expect(harness.recordAccess.canRead).toHaveBeenCalledWith(INTERACTION_ENTITY_TYPE, INTERACTION_ID)
    expect(harness.recordAccess.canRead).toHaveBeenCalledWith(PERSON_ENTITY_TYPE, ENTITY_ID)
  })

  it('lets the author read a private email and a grant holder read a shared conversation', async () => {
    harness.findAnchor.mockResolvedValue(buildAnchor({ visibility: 'private', authorUserId: USER_ID }))
    expect((await callRoute()).status).toBe(200)

    harness.findAnchor.mockResolvedValue(buildAnchor({ visibility: 'private', authorUserId: OTHER_USER_ID }))
    mockListGrantsForViewerOnPerson.mockResolvedValue([{ personEntityId: ENTITY_ID, ownerUserId: OTHER_USER_ID }])
    expect((await callRoute()).status).toBe(200)

    expect(mockListGrantsForViewerOnPerson).toHaveBeenLastCalledWith(
      expect.anything(),
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      USER_ID,
      ENTITY_ID,
    )
  })

  it('reads the erasure epoch before any interaction, share or thread read', async () => {
    await callRoute()

    expect(mockReadSummaryEpoch).toHaveBeenCalledTimes(1)
    expect(mockReadSummaryEpoch).toHaveBeenCalledWith(harness.forks[0], TENANT_ID)
    const epochOrder = mockReadSummaryEpoch.mock.invocationCallOrder[0]
    const laterReads = [
      mockResolveOrganizationScopeForRequest,
      mockFindOneWithDecryption,
      harness.recordAccess.canRead,
      mockListGrantsForViewerOnPerson,
      mockListSharedChannelIds,
      mockResolveEmailThreadMembership,
      mockLoadEmailThreadWindowMessages,
    ]
    for (const read of laterReads) {
      expect(read).toHaveBeenCalled()
      expect(epochOrder).toBeLessThan(Math.min(...read.mock.invocationCallOrder))
    }
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — organization scope', () => {
  it('serves an anchor in the selected organization to a caller whose home organization is another one', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: OTHER_ORGANIZATION_ID })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORGANIZATION_ID,
      filterIds: [ORGANIZATION_ID],
      allowedIds: [ORGANIZATION_ID, OTHER_ORGANIZATION_ID],
      tenantId: TENANT_ID,
    })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, cached: false, summary: SUMMARY_TEXT })
    const [, , anchorWhere, , anchorScope] = harness.findAnchor.mock.calls[0] as unknown[]
    expect(anchorWhere).toEqual({ id: INTERACTION_ID, tenantId: TENANT_ID, deletedAt: null, interactionType: 'email' })
    expect(anchorScope).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(harness.rbacService.loadAcl).toHaveBeenCalledWith(USER_ID, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect((harness.findSummary.mock.calls[0] as unknown[])[2]).toMatchObject({ organizationId: ORGANIZATION_ID })
    const { input, ctx } = lastCommandCall()
    expect(input).toMatchObject({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(ctx.selectedOrganizationId).toBe(ORGANIZATION_ID)
    expect(ctx.organizationIds).toEqual([ORGANIZATION_ID])
    expect(mockRunEmailThreadSummary.mock.calls[0][0]).toMatchObject({
      authContext: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: USER_ID },
    })
  })

  it('lets a super admin with no organization selected reach generation for an anchor in any organization', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: OTHER_ORGANIZATION_ID,
      isSuperAdmin: true,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    harness.rbacService.loadAcl.mockResolvedValue({ features: [], isSuperAdmin: true, organizations: null })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, cached: false, summary: SUMMARY_TEXT })
    expect(harness.rbacService.loadAcl).toHaveBeenCalledWith(USER_ID, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(mockRunEmailThreadSummary).toHaveBeenCalledTimes(1)
    expect(mockRunEmailThreadSummary.mock.calls[0][0]).toMatchObject({
      authContext: { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, features: [], isSuperAdmin: true },
    })
    const { input, ctx } = lastCommandCall()
    expect(input).toMatchObject({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(ctx.selectedOrganizationId).toBe(ORGANIZATION_ID)
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — thread membership', () => {
  it('answers unavailable when the messages thread reader is not registered', async () => {
    harness = buildHarness({ withThreadReader: false })
    mockResolveEmailThreadMembership.mockImplementation(
      (...args: Parameters<typeof actualPersonEmailThreads.resolveEmailThreadMembership>) =>
        actualPersonEmailThreads.resolveEmailThreadMembership(...args),
    )

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'unavailable' })
    expect(mockResolveEmailThreadMembership.mock.calls[0][1]).toMatchObject({ threadReader: null })
    expect(harness.findSummary).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('answers unavailable when the membership resolver reports it', async () => {
    mockResolveEmailThreadMembership.mockResolvedValue({ ok: false, reason: 'unavailable' })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('answers empty when the viewer can read no message of the thread', async () => {
    mockResolveEmailThreadMembership.mockResolvedValue({ ok: true, threadKey: THREAD_KEY, window: [] })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'empty' })
    expect(harness.findSummary).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('passes the anchor, the viewer, the shares, the registered reader and the window size', async () => {
    const grants = [{ personEntityId: ENTITY_ID, ownerUserId: OTHER_USER_ID }]
    mockListGrantsForViewerOnPerson.mockResolvedValue(grants)
    mockListSharedChannelIds.mockResolvedValue(['channel-1'])

    await callRoute()

    const [em, options] = mockResolveEmailThreadMembership.mock.calls[0] as [unknown, Record<string, unknown>]
    expect(em).toBe(harness.forks[0])
    expect(options).toMatchObject({
      anchor: { entityId: ENTITY_ID, externalMessageId: ANCHOR_LINK_ID },
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      viewerUserId: USER_ID,
      sharedConversations: grants,
      sharedChannelIds: ['channel-1'],
      threadReader: harness.threadReader,
      windowSize: 12,
    })
  })

  it('wires the record guard filterIds as the readable-interaction filter', async () => {
    const candidateIds = [INTERACTION_ID, '550e8400-e29b-41d4-a716-446655440002']
    harness.recordAccess.filterIds.mockResolvedValue([INTERACTION_ID])

    await callRoute()

    const options = mockResolveEmailThreadMembership.mock.calls[0][1] as {
      filterReadableInteractionIds: (ids: readonly string[]) => Promise<string[]>
    }
    await expect(options.filterReadableInteractionIds(candidateIds)).resolves.toEqual([INTERACTION_ID])
    expect(harness.recordAccess.filterIds).toHaveBeenCalledTimes(1)
    expect(harness.recordAccess.filterIds).toHaveBeenCalledWith(INTERACTION_ENTITY_TYPE, candidateIds)
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — stored summary', () => {
  it('returns a stored summary without any generation machinery', async () => {
    harness.findSummary.mockResolvedValue(buildStoredSummary())

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({
      ok: true,
      summary: STORED_SUMMARY_TEXT,
      sentiment: 'positive',
      messageCount: 2,
      generatedAt: STORED_CREATED_AT.toISOString(),
      cached: true,
    })
    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
    expect(mockCheckEmailThreadSummaryRateLimit).not.toHaveBeenCalled()
    expect(harness.cache.get).not.toHaveBeenCalled()
    expect(harness.cache.set).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockLoadEmailThreadWindowMessages).not.toHaveBeenCalled()
    expect(mockResolveStaffUserIdsByEmail).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('looks the summary up by the full key of the readable window and the locale', async () => {
    harness.findSummary.mockResolvedValue(buildStoredSummary())

    await callRoute()

    expect(harness.findSummary).toHaveBeenCalledTimes(1)
    const [em, entity, where, options, scope] = harness.findSummary.mock.calls[0] as unknown[]
    expect(em).toBe(harness.forks[0])
    expect(entity).toBe(CustomerEmailThreadSummary)
    expect(where).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      entityId: ENTITY_ID,
      threadKey: THREAD_KEY,
      messageSetDigest: MESSAGE_SET_DIGEST,
      locale: 'en',
    })
    expect(options).toBeUndefined()
    expect(scope).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
  })

  it('serves a stored summary to a user who lacks customers.email.summarize', async () => {
    harness.rbacService.loadAcl.mockResolvedValue({ features: ['customers.interactions.view'], isSuperAdmin: false })
    harness.findSummary.mockResolvedValue(buildStoredSummary())

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, cached: true, summary: STORED_SUMMARY_TEXT })
    expect(harness.rbacService.loadAcl).not.toHaveBeenCalled()
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — generation gates', () => {
  it('answers forbidden on a miss without customers.email.summarize and calls no model', async () => {
    harness.rbacService.loadAcl.mockResolvedValue({ features: ['customers.interactions.view'], isSuperAdmin: false })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'forbidden' })
    expect(harness.rbacService.loadAcl).toHaveBeenCalledWith(USER_ID, { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(mockCheckEmailThreadSummaryRateLimit).not.toHaveBeenCalled()
    expect(harness.cache.set).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockLoadEmailThreadWindowMessages).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it.each([
    ['the exact feature', { features: ['customers.email.summarize'], isSuperAdmin: false }],
    ['the module wildcard customers.*', { features: ['customers.*'], isSuperAdmin: false }],
    ['the nested wildcard customers.email.*', { features: ['customers.email.*'], isSuperAdmin: false }],
    ['the global wildcard', { features: ['*'], isSuperAdmin: false }],
    ['a super admin with no explicit grant', { features: [], isSuperAdmin: true }],
  ])('lets %s generate', async (_label, acl) => {
    harness.rbacService.loadAcl.mockResolvedValue(acl)

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, cached: false, summary: SUMMARY_TEXT })
    expect(mockRunEmailThreadSummary).toHaveBeenCalledTimes(1)
    expect(mockRunEmailThreadSummary.mock.calls[0][0]).toMatchObject({
      authContext: { features: acl.features, isSuperAdmin: acl.isSuperAdmin },
    })
  })

  it('does not treat a sibling feature as the summarize grant', async () => {
    harness.rbacService.loadAcl.mockResolvedValue({
      features: ['customers.interactions.*', 'customers.email.share_conversation'],
      isSuperAdmin: false,
    })

    const { body } = await callRoute()

    expect(body).toEqual({ ok: false, reason: 'forbidden' })
    expectNoGeneration()
  })

  it('returns the rate limiter response as is and calls no model', async () => {
    const limited = NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '42' } })
    mockCheckEmailThreadSummaryRateLimit.mockResolvedValue(limited)

    const response = await POST(request(), { params: Promise.resolve({ id: INTERACTION_ID }) })

    expect(response).toBe(limited)
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('42')
    await expect(response.json()).resolves.toEqual({ error: 'Too many requests' })
    expect(mockCheckEmailThreadSummaryRateLimit).toHaveBeenCalledWith(harness.container, { userId: USER_ID, tenantId: TENANT_ID })
    expect(harness.cache.set).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('answers busy without a model call while another request holds the single-flight marker', async () => {
    harness.cache.get.mockResolvedValue('token-of-the-request-in-flight')

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'busy' })
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(harness.cache.set).not.toHaveBeenCalled()
    expect(harness.cache.delete).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockLoadEmailThreadWindowMessages).not.toHaveBeenCalled()
    expectNoGeneration()
  })

  it('keys the single-flight marker by tenant, organization, record, window hash and locale', async () => {
    await callRoute()

    const [markerKey, , options] = harness.cache.set.mock.calls[0] as [string, unknown, { ttl?: number }]
    for (const part of [TENANT_ID, ORGANIZATION_ID, ENTITY_ID, MESSAGE_SET_DIGEST, 'en']) {
      expect(markerKey.split(':')).toContain(part)
    }
    expect(options).toEqual({ ttl: 45_000 })
  })

  it('still generates when no cache is registered for the marker', async () => {
    harness = buildHarness({ withCache: false })

    const { body } = await callRoute()

    expect(body).toMatchObject({ ok: true, cached: false })
  })

  it('returns the mutation guard rejection, calls no model and releases the marker', async () => {
    const rejection = Response.json({ error: 'Record is locked', code: 'record_locked' }, { status: 423 })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: false, errorBody: { error: 'Record is locked' }, errorStatus: 423, response: rejection })

    const response = await POST(request(), { params: Promise.resolve({ id: INTERACTION_ID }) })

    expect(response).toBe(rejection)
    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'Record is locked', code: 'record_locked' })
    expect(mockLoadEmailThreadWindowMessages).not.toHaveBeenCalled()
    expectNoGeneration()
    expectMarkerReleased()
  })

  it('runs the mutation guards for a create on the summary resource of this interaction', async () => {
    await callRoute()

    expect(mockRunRouteMutationGuards).toHaveBeenCalledTimes(1)
    const [guardInput] = mockRunRouteMutationGuards.mock.calls[0] as [Record<string, unknown>]
    expect(guardInput.container).toBe(harness.container)
    expect(guardInput.auth).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID, userId: USER_ID })
    expect(guardInput.input).toEqual({
      resourceKind: 'customers.email_thread_summary',
      resourceId: INTERACTION_ID,
      operation: 'create',
    })
    expect(Math.min(...mockRunRouteMutationGuards.mock.invocationCallOrder)).toBeLessThan(
      Math.min(...mockLoadEmailThreadWindowMessages.mock.invocationCallOrder),
    )
  })

  it.each([
    ['null', null],
    ['blank', '   \n\t '],
  ])('answers empty when every message body is %s, without a model call', async (_label, bodyText) => {
    mockLoadEmailThreadWindowMessages.mockResolvedValue(buildWindowMessages({ newer: bodyText, older: bodyText }))

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'empty' })
    expectNoGeneration()
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expectMarkerReleased()
  })

  it.each(['unavailable', 'forbidden', 'failed'] as const)('passes the runner refusal %s through', async (reason) => {
    mockRunEmailThreadSummary.mockResolvedValue({ ok: false, reason })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason })
    expect(harness.commandBus.execute).not.toHaveBeenCalled()
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expectMarkerReleased()
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — generation and storage', () => {
  it('builds the prompt from the decrypted window and runs the agent as the viewer', async () => {
    await callRoute()

    expect(mockLoadEmailThreadWindowMessages).toHaveBeenCalledWith(harness.forks[0], {
      window: WINDOW,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    })
    expect(mockResolveStaffUserIdsByEmail).toHaveBeenCalledWith(
      harness.forks[0],
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      ['Ada@Customer.test'],
    )
    expect(mockRunEmailThreadSummary).toHaveBeenCalledTimes(1)
    const runInput = mockRunEmailThreadSummary.mock.calls[0][0] as Record<string, unknown> & { prompt: string }
    expect(runInput.container).toBe(harness.container)
    expect({ ...runInput, container: null }).toMatchObject({
      interactionId: INTERACTION_ID,
      entityId: ENTITY_ID,
      messageCount: 2,
      authContext: {
        tenantId: TENANT_ID,
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        features: GRANTED_FEATURES,
        isSuperAdmin: false,
      },
    })
    expect(runInput.prompt).toContain('Language: English (en)')
    expect(runInput.prompt).toContain('Thread subject: Renewal terms')
    expect(runInput.prompt).toContain('We will cancel unless the price changes.')
    expect(runInput.prompt.indexOf('Here is the renewal offer.')).toBeLessThan(
      runInput.prompt.indexOf('We will cancel unless the price changes.'),
    )
  })

  it('stores through the command with the summary key and the epoch read first, then answers from the model output', async () => {
    const before = Date.now()

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(harness.commandBus.execute).toHaveBeenCalledTimes(1)
    const { commandId, input, ctx } = lastCommandCall()
    expect(commandId).toBe('customers.email_thread_summaries.create')
    expect(input).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      entityId: ENTITY_ID,
      threadKey: THREAD_KEY,
      messageSetDigest: MESSAGE_SET_DIGEST,
      locale: 'en',
      summary: SUMMARY_TEXT,
      sentiment: SENTIMENT,
      messageCount: 2,
      expectedEpoch: EPOCH,
    })
    expect(ctx.container).toBe(harness.container)
    expect(ctx.auth).toEqual({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID })
    expect(ctx.organizationScope).toBeNull()
    expect(ctx.selectedOrganizationId).toBe(ORGANIZATION_ID)
    expect(ctx.organizationIds).toEqual([ORGANIZATION_ID])

    expect(body).toEqual({
      ok: true,
      summary: SUMMARY_TEXT,
      sentiment: SENTIMENT,
      messageCount: 2,
      generatedAt: expect.any(String),
      cached: false,
    })
    const generatedAt = Date.parse(String(body.generatedAt))
    expect(generatedAt).toBeGreaterThanOrEqual(before)
    expect(generatedAt).toBeLessThanOrEqual(Date.now())
    expect(harness.findSummary).toHaveBeenCalledTimes(1)
    expect(harness.rootEm.fork).toHaveBeenCalledTimes(1)
    expect(harness.runAfterSuccess).toHaveBeenCalledTimes(1)
    expect(harness.runAfterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(
      harness.commandBus.execute.mock.invocationCallOrder[0],
    )
    expectMarkerReleased()
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('sends the epoch it read at the start, not a later one', async () => {
    mockReadSummaryEpoch.mockResolvedValueOnce(3).mockResolvedValue(99)

    await callRoute()

    expect(mockReadSummaryEpoch).toHaveBeenCalledTimes(1)
    expect(lastCommandCall().input.expectedEpoch).toBe(3)
  })

  it('re-reads the winner on the route EntityManager when the command lost the insert race', async () => {
    harness.commandBus.execute.mockResolvedValue({ result: { id: null, inserted: false }, logEntry: null })
    harness.findSummary.mockResolvedValueOnce(null).mockResolvedValueOnce(buildStoredSummary())

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({
      ok: true,
      summary: STORED_SUMMARY_TEXT,
      sentiment: 'positive',
      messageCount: 2,
      generatedAt: STORED_CREATED_AT.toISOString(),
      cached: true,
    })
    expect(harness.findSummary).toHaveBeenCalledTimes(2)
    expect(harness.rootEm.fork).toHaveBeenCalledTimes(1)
    const [firstEm, , firstWhere] = harness.findSummary.mock.calls[0] as unknown[]
    const [secondEm, secondEntity, secondWhere, , secondScope] = harness.findSummary.mock.calls[1] as unknown[]
    expect(firstEm).toBe(harness.forks[0])
    expect(secondEm).toBe(harness.forks[0])
    expect(Math.min(...harness.findSummary.mock.invocationCallOrder.slice(1))).toBeGreaterThan(
      harness.commandBus.execute.mock.invocationCallOrder[0],
    )
    expect(secondEntity).toBe(CustomerEmailThreadSummary)
    expect(secondWhere).toEqual(firstWhere)
    expect(secondScope).toEqual({ tenantId: TENANT_ID, organizationId: ORGANIZATION_ID })
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expectMarkerReleased()
  })

  it('answers failed when the command lost the race and the winner row is absent', async () => {
    harness.commandBus.execute.mockResolvedValue({ result: { id: null, inserted: false }, logEntry: null })
    harness.findSummary.mockResolvedValue(null)

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'failed' })
    expect(harness.findSummary).toHaveBeenCalledTimes(2)
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expectMarkerReleased()
  })

  it('answers failed without a re-read or an error report when an erasure made the result stale', async () => {
    harness.commandBus.execute.mockResolvedValue({
      result: { id: null, inserted: false, reason: 'stale' },
      logEntry: null,
    })

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'failed' })
    expect(harness.findSummary).toHaveBeenCalledTimes(1)
    expect(harness.rootEm.fork).toHaveBeenCalledTimes(1)
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expect(mockLoggerInfo).toHaveBeenCalledWith('Email thread summary was not stored', {
      code: null,
      reason: 'stale',
      interactionId: INTERACTION_ID,
    })
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(serialize(mockLoggerInfo.mock.calls)).not.toContain('ZXQ-MARKER')
    expectMarkerReleased()
  })

  it.each(['encryption_unavailable'] as const)(
    'answers failed without a re-read when the command refuses with %s',
    async (reason) => {
      harness.commandBus.execute.mockResolvedValue({ result: { id: null, inserted: false, reason }, logEntry: null })

      const { status, body } = await callRoute()

      expect(status).toBe(200)
      expect(body).toEqual({ ok: false, reason: 'failed' })
      expect(harness.findSummary).toHaveBeenCalledTimes(1)
      expect(harness.rootEm.fork).toHaveBeenCalledTimes(1)
      expect(harness.runAfterSuccess).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalledWith('Email thread summary was not stored', {
        code: null,
        reason,
        interactionId: INTERACTION_ID,
      })
      expect(mockReportError).toHaveBeenCalledTimes(1)
      expect(serialize([mockLoggerWarn.mock.calls, mockReportError.mock.calls])).not.toContain('ZXQ-MARKER')
      expectMarkerReleased()
    },
  )

  it('answers failed when the command throws and reports nothing that carries the summary text', async () => {
    const failure = Object.assign(new Error(`insert failed for summary ${SUMMARY_TEXT}`), {
      code: '23514',
      detail: `Failing row contains (${SUMMARY_TEXT}, ${SENTIMENT}).`,
      parameters: [SUMMARY_TEXT],
      cause: new Error(SUMMARY_TEXT),
    })
    harness.commandBus.execute.mockRejectedValue(failure)

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'failed' })
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expect(harness.findSummary).toHaveBeenCalledTimes(1)
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1)
    expect(mockLoggerWarn).toHaveBeenCalledWith('Email thread summary was not stored', {
      code: '23514',
      reason: null,
      interactionId: INTERACTION_ID,
    })
    expect(mockReportError).toHaveBeenCalledTimes(1)
    const [reported, context] = mockReportError.mock.calls[0] as [Error, Record<string, unknown>]
    expect(reported).not.toBe(failure)
    expect(reported.message).toBe('[internal] email_thread_summary_store_failed')
    expect(context).toEqual({
      module: 'customers',
      code: 'customers.email_thread_summary_store_failed',
      attributes: { code: '23514', reason: undefined },
    })
    const everythingReported = serialize([
      mockLoggerInfo.mock.calls,
      mockLoggerWarn.mock.calls,
      mockLoggerError.mock.calls,
      mockReportError.mock.calls,
    ])
    expect(everythingReported).not.toContain(SUMMARY_TEXT)
    expect(everythingReported).not.toContain('ZXQ-MARKER')
    expect(everythingReported).not.toContain('Failing row')
    expect(JSON.stringify(body)).not.toContain('ZXQ-MARKER')
    expectMarkerReleased()
  })

  it.each([
    [422, { error: 'Blocked by policy', code: 'policy_block' }, { status: 422, body: { error: 'Blocked by policy', code: 'policy_block' } }],
    [409, { error: 'Try again later' }, { status: 409 }],
  ])('keeps the %s status and body of a command interceptor rejection', async (expectedStatus, expectedBody, options) => {
    harness.commandBus.execute.mockRejectedValue(new CommandInterceptorError(String(expectedBody.error), options))

    const { status, body } = await callRoute()

    expect(status).toBe(expectedStatus)
    expect(body).toEqual(expectedBody)
    expect(mockLoggerWarn).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
    expect(harness.runAfterSuccess).not.toHaveBeenCalled()
    expectMarkerReleased()
  })

  it('treats an interceptor error without a status as an ordinary store failure', async () => {
    harness.commandBus.execute.mockRejectedValue(new CommandInterceptorError('interceptor crashed'))

    const { status, body } = await callRoute()

    expect(status).toBe(200)
    expect(body).toEqual({ ok: false, reason: 'failed' })
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/customers/interactions/[id]/thread-summary — locale', () => {
  it('asks the request resolver for the served locales and uses the default without a preference', async () => {
    await callRoute()

    expect(mockResolveSupportedLocalesForRequest).toHaveBeenCalledTimes(1)
    expect(lastCommandCall().input.locale).toBe('en')
  })

  it('follows Accept-Language within the served locales', async () => {
    mockRequestHeaders.acceptLanguage = 'pl-PL,pl;q=0.9,en;q=0.8'

    await callRoute()

    expect((harness.findSummary.mock.calls[0] as unknown[])[2]).toMatchObject({ locale: 'pl' })
    expect(lastCommandCall().input.locale).toBe('pl')
    expect((mockRunEmailThreadSummary.mock.calls[0][0] as { prompt: string }).prompt).toContain('Language: Polish (pl)')
  })

  it('prefers the served-locale cookie over Accept-Language', async () => {
    mockRequestHeaders.localeCookie = 'de'
    mockRequestHeaders.acceptLanguage = 'pl'

    await callRoute()

    expect(lastCommandCall().input.locale).toBe('de')
  })

  it('skips a preferred language the tenant does not serve', async () => {
    mockResolveSupportedLocalesForRequest.mockResolvedValue(['en', 'pl'])
    mockRequestHeaders.acceptLanguage = 'de,pl;q=0.8'

    await callRoute()

    expect(lastCommandCall().input.locale).toBe('pl')
  })

  it('lets OM_FORCE_LOCALE win over the cookie and Accept-Language', async () => {
    process.env.OM_FORCE_LOCALE = 'de'
    mockRequestHeaders.localeCookie = 'en'
    mockRequestHeaders.acceptLanguage = 'pl'

    await callRoute()

    expect((harness.findSummary.mock.calls[0] as unknown[])[2]).toMatchObject({ locale: 'de' })
    expect(lastCommandCall().input.locale).toBe('de')
  })

  it('keeps one stored summary per locale by putting the locale in the lookup key and the marker', async () => {
    mockRequestHeaders.acceptLanguage = 'pl'

    await callRoute()

    const markerKey = harness.cache.set.mock.calls[0][0] as string
    expect(markerKey.endsWith(':pl')).toBe(true)
  })
})
