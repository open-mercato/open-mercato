/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: jest.fn((em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em)),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(async () => []),
}))
jest.mock('@open-mercato/core/modules/integrations/data/entities', () => ({
  IntegrationCredentials: class IntegrationCredentials {},
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton', () => ({
  getChannelAdapter: jest.fn(),
  getChannelAdapterRegistry: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/channel-state-write', () => ({
  ...jest.requireActual('@open-mercato/core/modules/communication_channels/lib/channel-state-write'),
  withLockedChannel: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/communication_channels/events', () => ({
  emitCommunicationChannelsEvent: jest.fn(),
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { GET } from '@open-mercato/core/modules/communication_channels/api/get/oauth/[provider]/callback/route'
import { pushRegister } from '@open-mercato/core/modules/communication_channels/commands/push-register'
import { pushRenew } from '@open-mercato/core/modules/communication_channels/commands/push-renew'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import {
  getChannelAdapter,
  getChannelAdapterRegistry,
} from '@open-mercato/core/modules/communication_channels/lib/adapter-registry-singleton'
import { withLockedChannel } from '@open-mercato/core/modules/communication_channels/lib/channel-state-write'
import {
  COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME,
  encryptOAuthState,
} from '@open-mercato/core/modules/communication_channels/lib/oauth-state'
import { getGmailChannelAdapter } from '../adapter'
import { GmailApiError, setGmailApiClient } from '../gmail-client'
import { setGoogleOAuthClient } from '../oauth'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const CHANNEL_ID = '44444444-4444-4444-8444-444444444444'

function createMailbox() {
  const mailbox = { historyId: 100, profileFails: false, watchFails: false, mails: [] as Array<{ id: string; historyId: number }> }
  const deliver = (id: string) => mailbox.mails.push({ id, historyId: ++mailbox.historyId })
  setGmailApiClient({
    getProfile: async () => {
      if (mailbox.profileFails) throw new GmailApiError('Gmail API GET failed: 503', 503, 'Service Unavailable')
      return { emailAddress: 'alice@gmail.com', historyId: String(mailbox.historyId) }
    },
    listHistory: async (_auth, input) => ({
      historyId: String(mailbox.historyId),
      history: mailbox.mails
        .filter((mail) => mail.historyId > Number(input.startHistoryId))
        .map((mail) => ({ id: String(mail.historyId), messagesAdded: [{ message: { id: mail.id, threadId: mail.id } }] })),
    }),
    getMessageRaw: async (_auth, id) => ({
      id,
      threadId: id,
      labelIds: ['INBOX'],
      raw: Buffer.from(
        `From: bob@example.com\r\nTo: alice@gmail.com\r\nMessage-ID: <${id}@example.com>\r\nSubject: ${id}\r\n\r\nHello`,
      ).toString('base64url'),
    }),
    listMessages: async () => ({}),
    sendRawMessage: async () => ({ id: '', threadId: '' }),
    trashMessage: async () => undefined,
    watchInbox: async () => {
      if (mailbox.watchFails) throw new GmailApiError('Gmail API watch failed: 403', 403, 'Forbidden')
      return { historyId: String(mailbox.historyId), expiration: String(Date.now() + 6 * 24 * 3600 * 1000) }
    },
    stopWatch: async () => undefined,
  })
  return { mailbox, deliver }
}

async function connect(existing: Partial<CommunicationChannel> | null = null) {
  let channel: Partial<CommunicationChannel> | null = existing
  let savedCredentials: Record<string, unknown> = {}
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em, entity) =>
    entity === CommunicationChannel ? channel : { id: 'credential-row' },
  )
  ;(withLockedChannel as jest.Mock).mockImplementation(async (_em, _target, apply) =>
    apply(channel, { flush: async () => undefined }),
  )
  const em = {
    fork: () => em,
    create: (_entity: unknown, data: Partial<CommunicationChannel>) => (channel = { id: CHANNEL_ID, ...data }),
    persist: () => undefined,
    flush: async () => undefined,
    transactional: async (work: () => Promise<unknown>) => work(),
  }
  const usedStates = new Set<string>()
  const services: Record<string, unknown> = {
    em,
    cache: { has: async (key: string) => usedStates.has(key), set: async (key: string) => usedStates.add(key) },
    integrationCredentialsService: {
      resolve: async (_integrationId: string, scope: { userId?: string | null }) =>
        scope.userId ? savedCredentials : { clientId: 'client-id', clientSecret: 'client-secret' },
      resolveById: async () => savedCredentials,
      saveInstance: async (_integrationId: string, _channelId: string, credentials: Record<string, unknown>) => {
        savedCredentials = credentials
        return 'credential-row'
      },
    },
  }
  const container = { resolve: (token: string) => services[token] } as Parameters<typeof pushRegister>[0]['container']
  ;(createRequestContainer as jest.Mock).mockResolvedValue(container)

  const state = encryptOAuthState({
    state: 'state-nonce',
    nonce: 'nonce',
    userId: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    providerKey: 'gmail',
    returnUrl: '/backend/profile/communication-channels',
    expiresAt: Date.now() + 60_000,
  })
  const response = await GET(
    new Request('https://app.example.com/api/communication_channels/oauth/gmail/callback?code=code-1&state=state-nonce', {
      headers: { cookie: `${COMMUNICATION_CHANNELS_OAUTH_STATE_COOKIE_NAME}=${encodeURIComponent(state)}` },
    }),
    { params: { provider: 'gmail' } },
  )
  expect(new URL(response.headers.get('location') ?? '').searchParams.get('oauth')).toBe('connected')

  const connected = channel as unknown as Partial<CommunicationChannel>
  const fetchIds = async () => {
    const page = await getGmailChannelAdapter().fetchHistory!({
      conversationId: 'alice@gmail.com',
      credentials: savedCredentials,
      channelState: connected.channelState ?? undefined,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    })
    if (page.nextCursor) connected.channelState = JSON.parse(Buffer.from(page.nextCursor, 'base64').toString('utf8'))
    return page.messages.map((message) => message.externalMessageId)
  }
  return { channel: connected, fetchIds, container }
}

describe('Gmail OAuth connect then first fetch', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      OM_HUB_OAUTH_STATE_KEY: 'connect-first-fetch-state-key',
      APP_URL: 'https://app.example.com',
    }
    delete process.env.OM_GMAIL_PUBSUB_TOPIC
    const adapter = getGmailChannelAdapter()
    ;(getChannelAdapter as jest.Mock).mockReturnValue(adapter)
    ;(getChannelAdapterRegistry as jest.Mock).mockReturnValue({ get: () => adapter })
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID })
    setGoogleOAuthClient({
      buildAuthorizeUrl: () => '',
      exchangeCode: async () => ({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, token_type: 'Bearer' }),
      refreshToken: async () => ({ access_token: 'access', expires_in: 3600, token_type: 'Bearer' }),
      fetchUserInfo: async () => ({ email: 'alice@gmail.com', name: 'Alice' }),
    })
  })

  afterEach(() => {
    process.env = originalEnv
    setGmailApiClient(null)
    setGoogleOAuthClient(null)
  })

  it.each([
    { push: 'not configured', topic: undefined },
    { push: 'registration refused', topic: 'projects/p/topics/t' },
  ])('ingests mail received after the connect and skips older mail when push is $push', async ({ topic }) => {
    if (topic) process.env.OM_GMAIL_PUBSUB_TOPIC = topic
    const { mailbox, deliver } = createMailbox()
    mailbox.watchFails = true
    deliver('before-connect')
    const { channel, fetchIds } = await connect()
    expect(channel.channelState).toMatchObject({ historyId: '101', pushStatus: 'failed' })
    deliver('after-connect')

    const ingested = await fetchIds()

    expect(ingested).toHaveLength(1)
    expect(ingested[0]).toContain('after-connect')
  })

  it('replaces the seeded cursor with the watch cursor when push registration succeeds', async () => {
    process.env.OM_GMAIL_PUBSUB_TOPIC = 'projects/p/topics/t'
    const { deliver } = createMailbox()
    deliver('before-connect')
    const { channel, fetchIds } = await connect()
    expect(channel.channelState).toMatchObject({ historyId: '101', pushStatus: 'active' })
    deliver('after-connect')

    const ingested = await fetchIds()

    expect(ingested).toHaveLength(1)
    expect(ingested[0]).toContain('after-connect')
  })

  it('keeps the existing cursor on reconnect, so mail from the disconnected period is ingested', async () => {
    const { deliver } = createMailbox()
    deliver('already-ingested')
    deliver('while-disconnected')
    const { channel, fetchIds } = await connect({
      id: CHANNEL_ID,
      providerKey: 'gmail',
      userId: USER_ID,
      organizationId: ORG_ID,
      channelState: { historyId: '101' },
    })

    expect(channel.channelState).toMatchObject({ historyId: '101', pushStatus: 'failed' })
    const ingested = await fetchIds()
    expect(ingested).toHaveLength(1)
    expect(ingested[0]).toContain('while-disconnected')
  })

  it('seeds the cursor on reconnect when the channel state holds only push keys', async () => {
    const { deliver } = createMailbox()
    deliver('before-reconnect')
    const { channel, fetchIds } = await connect({
      id: CHANNEL_ID,
      providerKey: 'gmail',
      userId: USER_ID,
      organizationId: ORG_ID,
      channelState: { pushStatus: 'failed' },
    })
    expect(channel.channelState).toMatchObject({ historyId: '101', pushStatus: 'failed' })
    deliver('after-reconnect')

    const ingested = await fetchIds()

    expect(ingested).toHaveLength(1)
    expect(ingested[0]).toContain('after-reconnect')
  })

  it.each([pushRegister, pushRenew])('keeps unsynced mail across %p', async (register) => {
    process.env.OM_GMAIL_PUBSUB_TOPIC = 'projects/example/topics/gmail'
    const { mailbox, deliver } = createMailbox()
    const { channel, fetchIds, container } = await connect()
    mailbox.historyId = 109
    deliver('pending')
    mailbox.historyId = 120
    await register({
      container,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: USER_ID },
      input: { channelId: CHANNEL_ID },
    })
    expect(channel.channelState).toMatchObject({ pushStatus: 'active', historyId: '100' })
    await expect(fetchIds()).resolves.toEqual(['pending@example.com'])
    await expect(fetchIds()).resolves.toEqual([])
    expect(channel.channelState).toMatchObject({ historyId: '120' })
  })

  it('still connects when the history cursor cannot be read, and bootstraps on the first fetch', async () => {
    const { mailbox, deliver } = createMailbox()
    mailbox.profileFails = true
    const { channel, fetchIds } = await connect()
    expect(channel.status).toBe('connected')
    expect(channel.channelState).not.toHaveProperty('historyId')
    mailbox.profileFails = false
    deliver('before-first-fetch')

    await expect(fetchIds()).resolves.toEqual([])
    expect(channel.channelState).toMatchObject({ historyId: '101' })
  })
})
