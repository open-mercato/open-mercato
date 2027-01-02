/**
 * End-to-end regression test for security issue #14650:
 *
 * A single ~55 KB email containing 1,100 `image/png` MIME parts with
 * `Content-ID` headers previously caused `mailparser` 3.9.17's `simpleParser`
 * to never settle, halting the `poll-channel` worker and blocking every other
 * tenant's mailbox poll behind it.
 *
 * This test wires the real `ImapChannelAdapter` (and real `mailparser`) into
 * the real `poll-channel` worker across two tenant mailboxes processed back to
 * back:
 *   - Tenant A's mailbox has the poison email at UID 10 and a normal email at UID 11.
 *   - Tenant B's mailbox has a normal email at UID 1.
 *
 * Asserts that:
 *   1. Tenant A's poll settles promptly (no hang).
 *   2. UID 10 is written to `ChannelIngestDeadLetter` with `MimeParseError`.
 *   3. UID 11 is ingested normally and Tenant A's cursor advances to `uidNext: 12`.
 *   4. Tenant B's poll runs immediately afterwards and ingests its email cleanly.
 */
import pollChannelHandler, {
  type PollChannelJobPayload,
} from '@open-mercato/core/modules/communication_channels/workers/poll-channel'
import { ChannelIngestDeadLetter } from '@open-mercato/core/modules/communication_channels/data/entities'
import type { QueuedJob } from '@open-mercato/queue'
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

jest.mock('@open-mercato/core/modules/communication_channels/lib/channel-state-write', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/communication_channels/lib/channel-state-write')
  return {
    ...actual,
    withLockedChannel: jest.fn(async (_em: unknown, target: { id: string }, work: (row: unknown, tx: unknown) => Promise<unknown>) => {
      const row = channelStore.get(target.id)
      if (!row) return null
      return work(row, { flush: async () => undefined })
    }),
  }
})

const channelStore = new Map<string, Record<string, unknown>>()

function buildPoisonImagePartsMime(partCount = 1100): Buffer {
  const lines: string[] = [
    'Message-ID: <poison-e2e-14650@attacker.example>',
    'From: attacker@attacker.example',
    'To: tenant-a@example.com',
    'Subject: Poison email',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
  ]
  for (let index = 0; index < partCount; index += 1) {
    lines.push('--b', 'Content-Type: image/png', `Content-ID: <cid-${index}@attacker.example>`, '', 'x')
  }
  lines.push('--b--', '')
  return Buffer.from(lines.join('\r\n'), 'utf-8')
}

function buildNormalMime(messageId: string, to: string, body: string): Buffer {
  return Buffer.from(
    [
      `Message-ID: <${messageId}>`,
      'From: customer@example.org',
      `To: ${to}`,
      'Subject: Legitimate email',
      'Date: Wed, 21 May 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
    'utf-8',
  )
}

function makeCredentials(fromAddress: string) {
  return {
    imapHost: `imap.${fromAddress.split('@')[1]}`,
    imapPort: 993,
    imapTls: 'tls',
    imapUser: fromAddress,
    imapPassword: 'secret',
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    smtpTls: 'tls',
    smtpUser: fromAddress,
    smtpPassword: 'secret',
    fromAddress,
  }
}

describe('mailparser hang multi-tenant poll integration (#14650)', () => {
  afterEach(() => {
    setImapClient(null)
    channelStore.clear()
    delete process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS
  })

  it('dead-letters the poison email, advances tenant A cursor, and continues polling tenant B', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'

    const poisonMime = buildPoisonImagePartsMime(1100)
    const tenantANormalMime = buildNormalMime('tenant-a-normal@example.org', 'a@tenant-a.example', 'Hello Tenant A')
    const tenantBNormalMime = buildNormalMime('tenant-b-normal@example.org', 'b@tenant-b.example', 'Hello Tenant B')

    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async (conn) =>
        conn.user === 'a@tenant-a.example'
          ? { uidValidity: 100, uidNext: 12 }
          : { uidValidity: 200, uidNext: 2 },
      fetchUidRange: async (conn) =>
        conn.user === 'a@tenant-a.example'
          ? [
              { uid: 10, rawBody: poisonMime },
              { uid: 11, rawBody: tenantANormalMime },
            ]
          : [{ uid: 1, rawBody: tenantBNormalMime }],
      searchUidsByFromAndSince: async () => [],
      appendSent: async () => undefined,
    })

    const channelA: Record<string, unknown> = {
      id: 'channel-tenant-a',
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      externalIdentifier: 'a@tenant-a.example',
      credentialsRef: 'cred-a',
      capabilities: { realtimePush: false },
      channelState: { uidValidity: 100, uidNext: 10 },
      lastPolledAt: new Date('2026-05-21T09:00:00.000Z'),
      lastError: null,
      inboundSources: null,
      inboundSourcesUpdatedAt: null,
    }
    const channelB: Record<string, unknown> = {
      id: 'channel-tenant-b',
      tenantId: 'tenant-b',
      organizationId: 'org-b',
      isActive: true,
      status: 'connected',
      providerKey: 'imap',
      channelType: 'email',
      externalIdentifier: 'b@tenant-b.example',
      credentialsRef: 'cred-b',
      capabilities: { realtimePush: false },
      channelState: { uidValidity: 200, uidNext: 1 },
      lastPolledAt: new Date('2026-05-21T09:00:00.000Z'),
      lastError: null,
      inboundSources: null,
      inboundSourcesUpdatedAt: null,
    }
    channelStore.set('channel-tenant-a', channelA)
    channelStore.set('channel-tenant-b', channelB)

    const deadLetters: Array<Record<string, unknown>> = []
    const ingested: Array<{ channelId: string; externalMessageId: string; body: string }> = []

    const makeContext = (channel: Record<string, unknown>, creds: Record<string, unknown>) => {
      const em: Record<string, unknown> = {
        findOne: jest.fn(async (entity: unknown) =>
          entity === ChannelIngestDeadLetter ? null : channel,
        ),
        create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
          if (entity === ChannelIngestDeadLetter) deadLetters.push(data)
          return data
        }),
        persist: jest.fn(),
        flush: jest.fn(async () => undefined),
      }
      em.fork = jest.fn(() => em)
      em.transactional = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(em))

      return {
        jobId: `job-${channel.id}`,
        attemptNumber: 1,
        queueName: 'communication-channels-poll',
        resolve: ((name: string) => {
          if (name === 'em') return { fork: () => em }
          if (name === 'channelAdapterRegistry') return { get: () => getImapChannelAdapter() }
          if (name === 'commandBus') {
            return {
              execute: async (_id: string, args: { input: { channelId: string; message: { externalMessageId: string; body: string } } }) => {
                ingested.push({
                  channelId: args.input.channelId,
                  externalMessageId: args.input.message.externalMessageId,
                  body: args.input.message.body,
                })
                return { result: { status: 'created' }, logEntry: null }
              },
            }
          }
          if (name === 'integrationCredentialsService') {
            return { resolve: async () => creds }
          }
          return null
        }) as <T>(name: string) => T,
      }
    }

    const jobA: QueuedJob<PollChannelJobPayload> = {
      id: 'job-a',
      createdAt: new Date().toISOString(),
      payload: {
        channelId: 'channel-tenant-a',
        scope: { tenantId: 'tenant-a', organizationId: 'org-a' },
      },
    }
    const jobB: QueuedJob<PollChannelJobPayload> = {
      id: 'job-b',
      createdAt: new Date().toISOString(),
      payload: {
        channelId: 'channel-tenant-b',
        scope: { tenantId: 'tenant-b', organizationId: 'org-b' },
      },
    }

    const startedAt = Date.now()
    await pollChannelHandler(jobA, makeContext(channelA, makeCredentials('a@tenant-a.example')))
    await pollChannelHandler(jobB, makeContext(channelB, makeCredentials('b@tenant-b.example')))
    const elapsedMs = Date.now() - startedAt

    expect(elapsedMs).toBeLessThan(10_000)

    // Tenant A's poison email was dead-lettered and did not stop ingestion or cursor progress.
    expect(deadLetters).toHaveLength(1)
    expect(deadLetters[0]).toMatchObject({
      tenantId: 'tenant-a',
      organizationId: 'org-a',
      channelId: 'channel-tenant-a',
      providerKey: 'imap',
      externalUid: '10',
      errorClass: 'MimeParseError',
    })
    expect(channelA.status).toBe('connected')
    expect(channelA.lastError).toBeNull()
    expect(channelA.channelState).toEqual({
      uidValidity: 100,
      uidNext: 12,
      lastFolder: 'INBOX',
    })

    // Both Tenant A's normal email and Tenant B's email were ingested cleanly.
    expect(ingested.map((entry) => ({ channelId: entry.channelId, externalMessageId: entry.externalMessageId }))).toEqual([
      { channelId: 'channel-tenant-a', externalMessageId: 'tenant-a-normal@example.org' },
      { channelId: 'channel-tenant-b', externalMessageId: 'tenant-b-normal@example.org' },
    ])
    expect(channelB.status).toBe('connected')
    expect(channelB.channelState).toEqual({
      uidValidity: 200,
      uidNext: 2,
      lastFolder: 'INBOX',
    })
  })
})
