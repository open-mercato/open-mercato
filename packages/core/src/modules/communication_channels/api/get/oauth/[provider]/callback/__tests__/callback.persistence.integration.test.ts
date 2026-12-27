import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { IntegrationCredentials } from '@open-mercato/core/modules/integrations/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { StartedTestContainer } from 'testcontainers'
import { CommunicationChannel, ExternalConversation, ExternalMessage } from '../../../../../../data/entities'
import { COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME, encryptOAuthState } from '../../../../../../lib/oauth-state'
import type { FetchHistoryInput, HistoryPage } from '../../../../../../lib/adapter'
import pollChannel, { type PollChannelJobPayload } from '../../../../../../workers/poll-channel'
import { Migration20261205120100_communication_channels } from '../../../../../../migrations/Migration20261205120100_communication_channels'
import { GET } from '../route'

const mockGetAuth = jest.fn()
const mockResolve = jest.fn()
const mockExchange = jest.fn()
const mockSaveCredentials = jest.fn()
const mockEnqueuePoll = jest.fn()
const mockFetchHistory = jest.fn<Promise<HistoryPage>, [FetchHistoryInput]>()

jest.mock('../../../../../../lib/queue', () => ({
  ...jest.requireActual('../../../../../../lib/queue'),
  getCommunicationChannelsQueue: () => ({ enqueue: mockEnqueuePoll }),
}))


jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: mockResolve }),
}))

jest.mock('../../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (provider: string) => provider === 'gmail' ? {
    channelType: 'email',
    capabilities: { realtimePush: false },
    exchangeOAuthCode: mockExchange,
    fetchHistory: mockFetchHistory,
  } : undefined,
}))

const provider = 'gmail'
const integrationId = 'channel_gmail'
const mailbox = 'owner@example.com'
const history = { historyId: '16201' }
const savedRowId = randomUUID()
const scope = { tenantId: randomUUID(), organizationId: randomUUID(), userId: randomUUID() }

function callbackRequest(error?: string) {
  const state = randomUUID()
  const cookie = encryptOAuthState({
    ...scope,
    state,
    nonce: randomUUID(),
    providerKey: provider,
    returnUrl: '/backend/profile/communication-channels',
    expiresAt: Date.now() + 60_000,
  })
  const url = new URL('https://app.example.com/api/communication_channels/oauth/gmail/callback')
  url.search = new URLSearchParams(error ? { error, state } : { code: 'test-code', state }).toString()
  return new Request(url, {
    headers: { cookie: `${COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(cookie)}` },
  })
}

async function reconnect(error?: string) {
  const response = await GET(callbackRequest(error), { params: { provider } })
  expect(response.status).toBe(302)
  return new URL(response.headers.get('location') ?? '').searchParams
}

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('Gmail OAuth reconnect against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>
  let em: EntityManager<PostgreSqlDriver>

  beforeAll(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OM_HUB_OAUTH_STATE_KEY: randomUUID() })
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'channels', POSTGRES_USER: 'channels', POSTGRES_PASSWORD: 'channels' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      entities: [CommunicationChannel, ExternalConversation, ExternalMessage, IntegrationCredentials, User],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'channels', user: 'channels', password: 'channels',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    jest.restoreAllMocks()
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  beforeEach(() => {
    jest.resetAllMocks()
    em = orm.em.fork()
    mockGetAuth.mockResolvedValue({ sub: scope.userId, tenantId: scope.tenantId })
    mockExchange.mockResolvedValue({ credentials: { access_token: 'test-token' }, externalIdentifier: mailbox })
    mockSaveCredentials.mockResolvedValue(savedRowId)
    const usedState = new Set<string>()
    const services = new Map<string, unknown>([
      ['em', orm.em.fork()],
      ['cache', { has: async (key: string) => usedState.has(key), set: async (key: string) => { usedState.add(key) } }],
      ['integrationCredentialsService', {
        resolve: async () => ({ clientId: 'test-client', clientSecret: 'test-secret' }),
        saveInstance: mockSaveCredentials,
      }],
    ])
    mockResolve.mockImplementation((key: string) => services.get(key))
  })

  afterEach(async () => {
    await orm?.schema.clear()
  })

  function legacyChannel(overrides: Partial<CommunicationChannel> = {}) {
    return em.create(CommunicationChannel, {
      ...scope,
      providerKey: provider,
      channelType: 'email',
      displayName: 'Legacy Gmail',
      externalIdentifier: null,
      credentialsRef: randomUUID(),
      channelState: history,
      createdAt: new Date('2026-01-02T00:00:00Z'),
      ...overrides,
    })
  }

  function readChannels() {
    return findWithDecryption(em.fork({ clear: true }), CommunicationChannel, {}, { orderBy: { id: 'asc' } })
  }

  it('requires reconnect for a sole legacy mailbox with an out-of-scope reference', async () => {
    const foreign = em.create(IntegrationCredentials, {
      ...scope, id: randomUUID(), organizationId: randomUUID(), integrationId, credentials: {},
    })
    const valid = em.create(IntegrationCredentials, {
      ...scope, id: randomUUID(), userId: randomUUID(), integrationId, credentials: {},
    })
    const affected = legacyChannel({ credentialsRef: foreign.id, status: 'connected', isActive: true })
    const unaffected = legacyChannel({
      userId: valid.userId,
      credentialsRef: valid.id,
      status: 'connected',
      isActive: true,
    })
    await em.flush()

    const migration = new Migration20261205120100_communication_channels(em.getDriver(), orm.config)
    await migration.up()
    for (const statement of migration.getQueries()) await em.execute(statement)

    const channels = new Map((await readChannels()).map((channel) => [channel.id, channel]))
    expect(channels.get(affected.id)).toMatchObject({
      status: 'requires_reauth',
      isActive: false,
      credentialsRef: null,
    })
    expect(channels.get(unaffected.id)).toMatchObject({
      status: 'connected',
      isActive: true,
      credentialsRef: valid.id,
    })
  })

  it('passes the persisted OAuth watermark to a delayed poll and retry, then preserves the committed cursor on reconnect', async () => {
    const watermark = '2026-09-04T09:58:00.000Z'
    const initialChannelState = { receivedWatermark: watermark }
    const syncedState = { ...initialChannelState, deltaLink: 'delta-after-retry' }
    const received = new Date('2026-09-04T10:01:00.000Z')
    mockExchange.mockResolvedValue({
      credentials: { access_token: 'test-token' },
      externalIdentifier: mailbox,
      initialChannelState,
    })
    em.create(User, {
      id: scope.userId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      email: mailbox,
      isConfirmed: true,
    })
    em.create(IntegrationCredentials, { ...scope, integrationId, credentials: {} })
    await em.flush()

    const connected = await reconnect()
    expect(connected.get('oauth')).toBe('connected')
    const [{ id: channelId, channelState }] = await readChannels()
    expect(connected.get('channelId')).toBe(channelId)
    expect(channelState).toEqual(initialChannelState)

    const delivered = {
      externalMessageId: 'post-connect@example.com',
      externalConversationId: 'post-connect-thread',
      senderIdentifier: 'sender@example.com',
      body: 'Received after connect',
      bodyFormat: 'text' as const,
      timestamp: received,
      channelPayload: {},
      channelContentType: 'text/plain',
      channelMetadata: {},
    }
    mockFetchHistory
      .mockRejectedValueOnce(Object.assign(new Error('[internal] Mail service unavailable'), { transient: true }))
      .mockImplementation(async ({ channelState: state }) => {
        if (state?.deltaLink === syncedState.deltaLink) return { messages: [], hasMore: false }
        expect(state).toEqual(initialChannelState)
        return {
          messages: [delivered],
          nextCursor: Buffer.from(JSON.stringify(syncedState)).toString('base64'),
          hasMore: false,
        }
      })

    const execute = jest.fn(async () => ({ result: {}, logEntry: null }))
    const workerServices = new Map<string, unknown>([
      ['em', orm.em],
      ['channelAdapterRegistry', { get: () => ({ fetchHistory: mockFetchHistory }) }],
      ['commandBus', { execute }],
    ])
    const context = {
      jobId: randomUUID(),
      attemptNumber: 1,
      queueName: 'communication-channels-poll',
      resolve: <Value>(name: string) => workerServices.get(name) as Value,
    }
    const poll = (payload: PollChannelJobPayload) => pollChannel({
      id: randomUUID(),
      createdAt: '2026-09-04T10:10:00.000Z',
      payload,
    }, context)
    const payload: PollChannelJobPayload = { channelId, scope, attempt: 1 }

    await poll(payload)
    expect(mockEnqueuePoll).toHaveBeenCalledWith(
      expect.objectContaining({ channelId, attempt: 2 }),
      expect.objectContaining({ delayMs: expect.any(Number) }),
    )
    expect((await readChannels())[0].channelState).toEqual(initialChannelState)
    expect(execute).not.toHaveBeenCalled()

    await poll(mockEnqueuePoll.mock.calls[0][0])
    expect((await readChannels())[0].channelState).toEqual(syncedState)
    await poll(payload)
    expect(mockFetchHistory.mock.calls.map(([input]) => input.channelState)).toEqual([
      initialChannelState, initialChannelState, syncedState,
    ])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledWith('communication_channels.message.ingest_inbound',
      expect.objectContaining({ input: expect.objectContaining({ channelId, message: delivered }) }),
    )

    mockExchange.mockResolvedValueOnce({
      credentials: { access_token: 'test-token' },
      externalIdentifier: mailbox,
      initialChannelState: { receivedWatermark: '2026-09-04T10:15:00.000Z' },
    })
    expect((await reconnect()).get('channelId')).toBe(channelId)
    expect(await readChannels()).toEqual([expect.objectContaining({ id: channelId, channelState: syncedState })])
  })

  it('preserves the original ID and email history, retires only owned duplicates, and reconnects again in place', async () => {
    const original = legacyChannel({ isActive: false, status: 'requires_reauth' })
    const duplicate = legacyChannel({
      createdAt: new Date('2026-01-01T00:00:00Z'), isPrimary: true, status: 'requires_reauth',
    })
    const later = new Date('2026-01-03T00:00:00Z')
    const foreignScopes = [
      { ...scope, organizationId: randomUUID() },
      { ...scope, userId: randomUUID() },
      { ...scope, tenantId: randomUUID() },
    ]
    const foreignChannels = foreignScopes.map((foreignScope) => legacyChannel({ ...foreignScope, createdAt: later }))
    em.create(IntegrationCredentials, { ...scope, integrationId, credentials: {} })
    for (const foreignScope of foreignScopes) {
      em.create(IntegrationCredentials, { ...foreignScope, integrationId, credentials: {} })
    }
    await em.flush()
    const historyScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
    const conversation = em.create(ExternalConversation, {
      ...historyScope, channelId: original.id, externalConversationId: 'existing-thread',
    })
    await em.flush()
    const message = em.create(ExternalMessage, {
      ...historyScope, channelId: original.id, conversationId: conversation.id,
      externalMessageId: 'existing-email', direction: 'inbound',
    })
    await em.flush()
    const foreignIds = foreignChannels.map(({ id }) => id)
    const foreignBefore = (await readChannels()).filter(({ id }) => foreignIds.includes(id))

    const first = await reconnect()
    expect(first.get('oauth')).toBe('connected')
    expect(first.get('channelId')).toBe(original.id)
    const firstRows = await readChannels()
    expect(firstRows).toHaveLength(5)
    const connected = {
      ...scope, externalIdentifier: mailbox, credentialsRef: savedRowId, channelState: history,
      isActive: true, isPrimary: true, status: 'connected',
    }
    expect(firstRows.find(({ id }) => id === original.id)).toMatchObject(connected)
    expect(firstRows.find(({ id }) => id === duplicate.id)).toMatchObject({
      isActive: false, isPrimary: false, status: 'disconnected', lastError: 'superseded_by_reconnect',
    })
    expect(firstRows.filter(({ id }) => foreignIds.includes(id))).toEqual(foreignBefore)

    const second = await reconnect()
    expect(second.get('oauth')).toBe('connected')
    expect(second.get('channelId')).toBe(original.id)
    expect(mockSaveCredentials).toHaveBeenCalledTimes(2)
    expect(mockSaveCredentials).toHaveBeenLastCalledWith(
      integrationId, original.id, expect.objectContaining({ userId: scope.userId }), scope,
    )
    const finalRows = await readChannels()
    expect(finalRows.find(({ id }) => id === original.id)).toMatchObject(connected)
    expect(finalRows.filter(({ id }) => id !== original.id)).toEqual(firstRows.filter(({ id }) => id !== original.id))
    expect(await findOneWithDecryption(em.fork(), ExternalMessage, { id: message.id })).toMatchObject({
      channelId: original.id, conversationId: conversation.id, externalMessageId: 'existing-email',
    })
    expect(await findOneWithDecryption(em.fork(), ExternalConversation, { id: conversation.id })).toMatchObject({
      channelId: original.id, externalConversationId: 'existing-thread',
    })
  })

  it('leaves persisted channels unchanged when save rejected', async () => {
    legacyChannel({ isPrimary: true })
    legacyChannel({ createdAt: new Date('2026-01-01T00:00:00Z') })
    mockSaveCredentials.mockRejectedValueOnce(new Error('[internal] Test credential save failed'))
    await em.flush()
    const before = await readChannels()

    const result = await reconnect()

    expect(result.get('oauth')).toBe('error')
    expect(result.get('code')).toBe('credentials_persist_failed')
    expect(result.has('channelId')).toBe(false)
    expect(mockSaveCredentials).toHaveBeenCalledTimes(1)
    expect(await readChannels()).toEqual(before)
  })

  it.each([
    { path: 'adopted channel', externalIdentifier: null },
    { path: 'reconnected channel', externalIdentifier: mailbox },
  ])('keeps the transaction usable when the credential statement fails for an $path', async ({ externalIdentifier }) => {
    const serviceEm = orm.em.fork({ useContext: true })
    const resolveService = mockResolve.getMockImplementation() as (key: string) => unknown
    mockResolve.mockImplementation((key: string) => (key === 'em' ? serviceEm : resolveService(key)))
    mockSaveCredentials.mockImplementationOnce(async () => {
      await serviceEm.execute('select 1 / 0')
      return savedRowId
    })
    legacyChannel({ isPrimary: true, externalIdentifier })
    await em.flush()

    const result = await reconnect()

    expect(result.get('code')).toBe('credentials_persist_failed')
    expect(await readChannels()).toHaveLength(1)
  })

  it.each([
    { error: 'access_denied', session: {}, resultCode: 'access_denied' },
    { session: { sub: randomUUID() }, resultCode: 'user_mismatch' },
    { session: { tenantId: randomUUID() }, resultCode: 'tenant_mismatch' },
  ])('leaves persisted channels unchanged for $resultCode', async ({ error, session, resultCode }) => {
    legacyChannel({ isPrimary: true })
    await em.flush()
    const before = await readChannels()
    mockGetAuth.mockResolvedValue({ sub: scope.userId, tenantId: scope.tenantId, ...session })

    const result = await reconnect(error)

    expect(result.get('oauth')).toBe('error')
    expect(result.get('code')).toBe(resultCode)
    expect(mockExchange).not.toHaveBeenCalled()
    expect(mockSaveCredentials).not.toHaveBeenCalled()
    expect(await readChannels()).toEqual(before)
  })
})
