import type { QueuedJob } from '@open-mercato/queue'
import pollChannel, { type PollChannelJobPayload } from '@open-mercato/core/modules/communication_channels/workers/poll-channel'
import { getGmailChannelAdapter } from '../adapter'
import { encodeBase64Url, setGmailApiClient, type GmailApiClient } from '../gmail-client'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, where: Record<string, unknown>, options: unknown) => Promise<unknown> },
    entity: unknown,
    where: Record<string, unknown>,
    options: unknown,
  ) => em.findOne(entity, where, options),
}))
jest.mock('@open-mercato/core/modules/communication_channels/commands/ingest-inbound-message', () => ({
  COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID: 'communication_channels.message.ingest_inbound',
}))
jest.mock('@open-mercato/core/modules/communication_channels/lib/queue', () => ({
  COMMUNICATION_CHANNELS_QUEUES: { poll: 'communication-channels-poll' },
  getCommunicationChannelsQueue: jest.fn(),
}))

afterEach(() => setGmailApiClient(null))

it('persists draft-only poll progress, then ingests only delivered mail on the next poll', async () => {
  const scope = {
    tenantId: '22222222-2222-4222-8222-222222222222',
    organizationId: '33333333-3333-4333-8333-333333333333',
  }
  let saved = {
    id: '11111111-1111-4111-8111-111111111111',
    ...scope,
    providerKey: 'gmail',
    channelType: 'email',
    externalIdentifier: 'mailbox@example.com',
    userId: null,
    credentialsRef: 'fixture-credentials',
    capabilities: { realtimePush: false },
    isActive: true,
    status: 'connected',
    lastError: null,
    channelState: { historyId: '100' },
    lastPolledAt: new Date('2026-01-01T00:00:00.000Z'),
  }
  let managed = structuredClone(saved)
  const findOne = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    expect(where).toMatchObject({ id: saved.id, ...scope, deletedAt: null })
    managed = structuredClone(saved)
    return managed
  })
  type TestEntityManager = {
    findOne: typeof findOne
    fork: () => TestEntityManager
    execute: (sql: string) => Promise<unknown[]>
    transactional: (work: (transaction: TestEntityManager) => Promise<unknown>) => Promise<unknown>
  }
  const em: TestEntityManager = {
    findOne,
    fork: () => em,
    execute: jest.fn(async (sql: string) => (
      sql.includes('inbound_sources_updated_at') ? [{ inbound_sources_updated_at: null, is_active: true }] : []
    )),
    transactional: jest.fn(async (work: (transaction: TestEntityManager) => Promise<unknown>) => {
      const result = await work(em)
      saved = structuredClone(managed)
      return result
    }),
  }
  const execute = jest.fn(async () => ({ result: {}, logEntry: null }))
  const credentials = { accessToken: 'fixture-access', email: 'mailbox@example.com' }
  const services = {
    em,
    channelAdapterRegistry: { get: () => getGmailChannelAdapter() },
    commandBus: { execute },
    integrationCredentialsService: { resolve: async () => credentials },
  }
  const ctx = {
    jobId: 'fixture-poll',
    attemptNumber: 1,
    queueName: 'communication-channels-poll',
    resolve: <Value,>(name: string): Value => services[name as keyof typeof services] as Value,
  }
  const job: QueuedJob<PollChannelJobPayload> = {
    id: 'fixture-poll',
    createdAt: new Date().toISOString(),
    payload: { channelId: saved.id, scope },
  }
  const listHistory = jest.fn<ReturnType<GmailApiClient['listHistory']>, Parameters<GmailApiClient['listHistory']>>()
    .mockResolvedValueOnce({
      history: [{ id: '200', messagesAdded: [{ message: { id: 'draft', threadId: 'thread', labelIds: ['INBOX'] } }] }],
      historyId: '201',
    })
    .mockResolvedValueOnce({
      history: [{ id: '300', messagesAdded: [{ message: { id: 'delivered', threadId: 'thread' } }] }],
      historyId: '301',
    })
  const getMessageRaw = jest.fn<ReturnType<GmailApiClient['getMessageRaw']>, Parameters<GmailApiClient['getMessageRaw']>>(async (_auth, id) => ({
    id,
    threadId: 'thread',
    labelIds: id === 'draft' ? ['DRAFT'] : ['INBOX'],
    raw: encodeBase64Url(Buffer.from([
      `Message-ID: <${id}@example.com>`,
      'From: sender@example.com',
      'To: mailbox@example.com',
      'Subject: Worker regression',
      'Content-Type: text/plain; charset=utf-8',
      '',
      id === 'draft' ? 'Unsent draft' : 'Delivered message',
    ].join('\r\n'))),
  }))
  const api: GmailApiClient = {
    listHistory,
    getMessageRaw,
    listMessages: jest.fn(async () => ({})),
    sendRawMessage: jest.fn(async () => ({ id: 'unused', threadId: 'unused' })),
    getProfile: jest.fn(async () => ({ emailAddress: 'mailbox@example.com', historyId: '100' })),
    trashMessage: jest.fn(async () => undefined),
    watchInbox: jest.fn(async () => ({ historyId: '100', expiration: '0' })),
    stopWatch: jest.fn(async () => undefined),
  }
  setGmailApiClient(api)

  await pollChannel(job, ctx)

  expect(execute).not.toHaveBeenCalled()
  expect(saved.channelState).toMatchObject({ historyId: '201' })
  expect(em.transactional).toHaveBeenCalledTimes(1)

  await pollChannel(job, ctx)

  expect(listHistory.mock.calls.map(([, input]) => input.startHistoryId)).toEqual(['100', '201'])
  expect(getMessageRaw.mock.calls.map(([, id]) => id)).toEqual(['draft', 'delivered'])
  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledWith('communication_channels.message.ingest_inbound', expect.objectContaining({
    input: expect.objectContaining({
      channelId: saved.id,
      scope,
      message: expect.objectContaining({ channelMetadata: expect.objectContaining({ gmailMessageId: 'delivered' }) }),
    }),
  }))
  expect(saved.channelState).toMatchObject({ historyId: '301' })
  expect(em.transactional).toHaveBeenCalledTimes(2)
})
