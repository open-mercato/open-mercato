import type { QueuedJob } from '@open-mercato/queue'
import { ChannelIngestDeadLetter } from '@open-mercato/core/modules/communication_channels/data/entities'
import pollChannelHandler, {
  type PollChannelJobPayload,
} from '@open-mercato/core/modules/communication_channels/workers/poll-channel'
import { getImapChannelAdapter } from '../adapter'
import { setImapClient } from '../imap-client'

jest.mock('@open-mercato/core/modules/communication_channels/lib/inbound-sources-fence', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/communication_channels/lib/inbound-sources-fence')
  return {
    ...actual,
    assertInboundSourcesVersion: jest.fn(async () => undefined),
    withInboundSourcesFence: jest.fn(async (_em: unknown, _channel: unknown, _version: unknown, work: () => Promise<unknown>) => ({
      current: true,
      value: await work(),
    })),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (entity: unknown, where: unknown) => Promise<unknown> }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  ),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/channel-state-write', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/communication_channels/lib/channel-state-write')
  return {
    ...actual,
    withLockedChannel: jest.fn(
      async (
        em: { findOne: (entity: unknown, where: unknown) => Promise<unknown> },
        lookup: { id: string },
        work: (channel: unknown, tx: unknown) => Promise<unknown>,
      ) => {
        const row = await em.findOne(null, { id: lookup.id })
        if (!row) return null
        return work(row, em)
      },
    ),
  }
})

const imapCredentials = {
  imapHost: 'imap.example.com',
  imapPort: 993,
  imapTls: 'tls',
  imapUser: 'alice@example.com',
  imapPassword: 'secret',
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
  smtpTls: 'tls',
  smtpUser: 'alice@example.com',
  smtpPassword: 'secret',
  fromAddress: 'alice@example.com',
}

function makeRawMime(headers: string[], body: string): Buffer {
  return Buffer.from([...headers, 'MIME-Version: 1.0', '', body].join('\r\n'), 'utf-8')
}

afterEach(() => {
  setImapClient(null)
})

describe('IMAP nested HTML & malformed email poll integration (#14651)', () => {
  it('polls real mailparser + ImapChannelAdapter + poll-channel across two tenants without stalling or blocking', async () => {
    const deepDivsMime = makeRawMime(
      [
        'Message-ID: <deep-divs-10@example.com>',
        'From: attacker@example.com',
        'To: alice@example.com',
        'Subject: Deep nested divs',
        'Content-Type: text/html; charset=utf-8',
      ],
      `${'<div>'.repeat(10_000)}Surviving nested text${'</div>'.repeat(10_000)}`,
    )
    const nestedQuotesMime = makeRawMime(
      [
        'Message-ID: <nested-quotes-11@example.com>',
        'From: attacker@example.com',
        'To: alice@example.com',
        'Subject: Nested quotes',
        'Content-Type: text/html; charset=utf-8',
      ],
      `${'<blockquote>'.repeat(100)}${'quote word '.repeat(180_000)}${'</blockquote>'.repeat(100)}`,
    )
    const mixedMime = Buffer.from(
      [
        'Message-ID: <mixed-13@example.com>',
        'From: partner@example.com',
        'To: alice@example.com',
        'Subject: Mixed body',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="mix-int"',
        '',
        '--mix-int',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Text intro',
        '--mix-int',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML detail</p>',
        '--mix-int--',
        '',
      ].join('\r\n'),
      'utf-8',
    )
    const normalMime = makeRawMime(
      [
        'Message-ID: <normal-14@example.com>',
        'From: customer@example.com',
        'To: alice@example.com',
        'Subject: Normal order',
        'Content-Type: text/plain; charset=utf-8',
      ],
      'Normal body after hostile mail',
    )
    const tenantBMime = makeRawMime(
      [
        'Message-ID: <tenant-b-1@example.com>',
        'From: buyer@tenant-b.example',
        'To: bob@tenant-b.example',
        'Subject: Tenant B mail',
        'Content-Type: text/plain; charset=utf-8',
      ],
      'Tenant B unaffected',
    )

    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async (connection) =>
        connection.user === 'alice@example.com'
          ? { uidValidity: 1, uidNext: 15 }
          : { uidValidity: 2, uidNext: 2 },
      fetchUidRange: async (connection) => {
        if (connection.user === 'alice@example.com') {
          return [
            { uid: 10, rawBody: deepDivsMime, internalDate: new Date('2026-05-21T10:00:00.000Z') },
            { uid: 11, rawBody: nestedQuotesMime, internalDate: new Date('2026-05-21T10:01:00.000Z') },
            { uid: 12, rawBody: null as unknown as Buffer, internalDate: new Date('2026-05-21T10:02:00.000Z') },
            { uid: 13, rawBody: mixedMime, internalDate: new Date('2026-05-21T10:03:00.000Z') },
            { uid: 14, rawBody: normalMime, internalDate: new Date('2026-05-21T10:04:00.000Z') },
          ]
        }
        return [
          { uid: 1, rawBody: tenantBMime, internalDate: new Date('2026-05-21T10:05:00.000Z') },
        ]
      },
      appendSent: async () => undefined,
    })

    const channelA: Record<string, unknown> = {
      id: 'channel-a',
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      providerKey: 'imap',
      channelType: 'email',
      isActive: true,
      status: 'connected',
      lastError: null,
      externalIdentifier: 'alice@example.com',
      credentialsRef: 'cred-a',
      capabilities: { realtimePush: false },
      channelState: { uidValidity: 1, uidNext: 10 },
      lastPolledAt: null,
      inboundSourcesUpdatedAt: null,
    }
    const channelB: Record<string, unknown> = {
      id: 'channel-b',
      tenantId: 'tenant-b',
      organizationId: 'org-b',
      providerKey: 'imap',
      channelType: 'email',
      isActive: true,
      status: 'connected',
      lastError: null,
      externalIdentifier: 'bob@tenant-b.example',
      credentialsRef: 'cred-b',
      capabilities: { realtimePush: false },
      channelState: { uidValidity: 2, uidNext: 1 },
      lastPolledAt: null,
      inboundSourcesUpdatedAt: null,
    }

    const deadLetters: Array<Record<string, unknown>> = []
    const ingested: Array<{ channelId: string; message: Record<string, unknown> }> = []
    const channelsById = new Map<string, Record<string, unknown>>([
      ['channel-a', channelA],
      ['channel-b', channelB],
    ])

    const makeCtx = () => {
      const em: Record<string, jest.Mock> = {
        findOne: jest.fn(async (entity: unknown, where: { id?: string; channelId?: string; externalMessageId?: string }) => {
          if (entity === ChannelIngestDeadLetter) {
            return deadLetters.find(
              (dl) => dl.channelId === where.channelId && dl.externalMessageId === where.externalMessageId,
            ) ?? null
          }
          return where?.id ? channelsById.get(where.id) ?? null : null
        }),
        create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
          if (entity === ChannelIngestDeadLetter) {
            deadLetters.push(data)
          }
          return data
        }),
        persist: jest.fn(),
        flush: jest.fn(async () => undefined),
        fork: jest.fn(),
        transactional: jest.fn(),
      }
      em.fork.mockReturnValue(em)
      em.transactional.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(em))
      return {
        jobId: 'integration-job',
        attemptNumber: 1,
        queueName: 'communication-channels-poll',
        resolve: ((name: string) => {
          if (name === 'em') return em
          if (name === 'channelAdapterRegistry') return { get: () => getImapChannelAdapter() }
          if (name === 'commandBus') {
            return {
              execute: jest.fn(async (_cmdId: string, args: { input: { channelId: string; message: Record<string, unknown> } }) => {
                ingested.push({ channelId: args.input.channelId, message: args.input.message })
                return { result: {}, logEntry: null }
              }),
            }
          }
          if (name === 'integrationCredentialsService') {
            return {
              resolve: async (_integrationId: string, scope: { tenantId: string }) =>
                scope.tenantId === 'tenant-a'
                  ? imapCredentials
                  : { ...imapCredentials, imapUser: 'bob@tenant-b.example', fromAddress: 'bob@tenant-b.example' },
            }
          }
          return null
        }) as <T>(name: string) => T,
      }
    }

    const start = performance.now()
    await pollChannelHandler(
      {
        id: 'job-a',
        createdAt: new Date().toISOString(),
        payload: {
          channelId: 'channel-a',
          scope: { tenantId: 'tenant-a', organizationId: 'org-a' },
          attempt: 1,
        },
      } as QueuedJob<PollChannelJobPayload>,
      makeCtx(),
    )
    await pollChannelHandler(
      {
        id: 'job-b',
        createdAt: new Date().toISOString(),
        payload: {
          channelId: 'channel-b',
          scope: { tenantId: 'tenant-b', organizationId: 'org-b' },
          attempt: 1,
        },
      } as QueuedJob<PollChannelJobPayload>,
      makeCtx(),
    )
    const elapsedMs = performance.now() - start

    expect(elapsedMs).toBeLessThan(2000)

    // Tenant A stays connected, advances cursor to 15, dead-letters UID 12, and ingests UIDs 10, 11, 13, 14.
    expect(channelA.lastError).toBeNull()
    expect(channelA.status).toBe('connected')
    expect(channelA.channelState).toEqual({ uidValidity: 1, uidNext: 15, lastFolder: 'INBOX' })
    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]).toMatchObject({
      channelId: 'channel-a',
      externalMessageId: 'imap:INBOX:1:12@alice@example.com',
      externalUid: '12',
    })

    const ingestedA = ingested.filter((entry) => entry.channelId === 'channel-a').map((entry) => entry.message)
    expect(ingestedA.map((m) => m.externalMessageId)).toEqual([
      'deep-divs-10@example.com',
      'nested-quotes-11@example.com',
      'mixed-13@example.com',
      'normal-14@example.com',
    ])
    const mixedIngested = ingestedA.find((m) => m.externalMessageId === 'mixed-13@example.com')
    expect((mixedIngested?.channelPayload as Record<string, unknown>)?.text).toContain('Text intro')
    expect((mixedIngested?.channelPayload as Record<string, unknown>)?.text).toContain('HTML detail')

    // Tenant B polled cleanly and advanced to UID 2.
    expect(channelB.status).toBe('connected')
    expect(channelB.channelState).toEqual({ uidValidity: 2, uidNext: 2, lastFolder: 'INBOX' })
    const ingestedB = ingested.filter((entry) => entry.channelId === 'channel-b').map((entry) => entry.message)
    expect(ingestedB.map((m) => m.externalMessageId)).toEqual(['tenant-b-1@example.com'])
  })
})
