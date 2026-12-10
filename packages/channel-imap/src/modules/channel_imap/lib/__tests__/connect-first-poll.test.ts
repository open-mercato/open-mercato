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

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import connectCredentialChannelCommand from '@open-mercato/core/modules/communication_channels/commands/connect-credential-channel'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import { ImapChannelAdapter } from '../adapter'
import { setImapClient } from '../imap-client'
import { setSmtpClient } from '../smtp-client'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const credentials = {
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

function createMailbox() {
  const mailbox = { uidValidity: 7, uidNext: 1, uids: [] as number[] }
  const deliver = () => mailbox.uids.push(mailbox.uidNext++)
  setImapClient({
    connectAndValidate: async () => ({ capabilities: [] }),
    selectInbox: async () => ({ uidValidity: mailbox.uidValidity, uidNext: mailbox.uidNext }),
    fetchUidRange: async (_connection, range) => {
      const inRange = mailbox.uids.filter((uid) => uid >= Number(range.split(':')[0]))
      return (inRange.length > 0 ? inRange : mailbox.uids.slice(-1)).map((uid) => ({
          uid,
          rawBody: Buffer.from(
            `From: bob@example.com\r\nTo: alice@example.com\r\nMessage-ID: <m${uid}@example.com>\r\nSubject: Mail ${uid}\r\n\r\nHello`,
          ),
      }))
    },
    appendSent: async () => undefined,
  })
  setSmtpClient({
    verify: async () => undefined,
    send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }),
  })
  return { mailbox, deliver }
}

async function connect(adapter: ImapChannelAdapter, existing: Partial<CommunicationChannel> | null = null) {
  let created: Partial<CommunicationChannel> | null = null
  ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em, entity) =>
    entity === CommunicationChannel ? existing : { id: 'credential-row' },
  )
  const em = {
    fork: () => em,
    create: (_entity: unknown, data: Partial<CommunicationChannel>) => (created = { id: 'channel-1', ...data }),
    persist: () => undefined,
    flush: async () => undefined,
    transactional: async (work: () => Promise<unknown>) => work(),
  }
  const services: Record<string, unknown> = {
    em,
    channelAdapterRegistry: { get: () => adapter },
    integrationCredentialsService: { saveInstance: async () => 'credential-row' },
  }
  const result = await connectCredentialChannelCommand.execute(
    {
      providerKey: 'imap',
      displayName: 'Work mail',
      credentials,
      userId: USER_ID,
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
    },
    { container: { resolve: (token: string) => services[token] } } as never,
  )
  expect(result.status).toBe('connected')
  return (existing ?? created) as Partial<CommunicationChannel>
}

async function poll(adapter: ImapChannelAdapter, channel: Partial<CommunicationChannel>) {
  const page = await adapter.fetchHistory({
    conversationId: 'alice@example.com',
    credentials,
    channelState: channel.channelState ?? undefined,
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
  })
  if (page.nextCursor) channel.channelState = JSON.parse(Buffer.from(page.nextCursor, 'base64').toString('utf8'))
  return page.messages.map((message) => message.externalMessageId)
}

describe('IMAP connect then first poll', () => {
  const adapter = new ImapChannelAdapter()

  afterEach(() => {
    setImapClient(null)
    setSmtpClient(null)
  })

  it('ingests mail received after the connect and skips mail that already existed', async () => {
    const { deliver } = createMailbox()
    deliver()
    deliver()
    const channel = await connect(adapter)
    deliver()

    const ingested = await poll(adapter, channel)

    expect(ingested).toHaveLength(1)
    expect(ingested[0]).toContain('m3@example.com')
  })

  it('ingests the first mail delivered to an empty mailbox', async () => {
    const { deliver } = createMailbox()
    const channel = await connect(adapter)
    deliver()

    await expect(poll(adapter, channel)).resolves.toHaveLength(1)
  })

  it('keeps the existing cursor on reconnect, so mail from the disconnected period is ingested', async () => {
    const { deliver } = createMailbox()
    deliver()
    deliver()
    const channel = await connect(adapter, {
      id: 'channel-1',
      channelState: { uidValidity: 7, uidNext: 2, lastFolder: 'INBOX' },
    })

    expect(channel.channelState).toEqual({ uidValidity: 7, uidNext: 2, lastFolder: 'INBOX' })
    await expect(poll(adapter, channel)).resolves.toHaveLength(1)
  })

  it('re-bootstraps without importing when UIDVALIDITY changes before the first poll', async () => {
    const { mailbox, deliver } = createMailbox()
    const channel = await connect(adapter)
    deliver()
    mailbox.uidValidity = 8

    await expect(poll(adapter, channel)).resolves.toEqual([])
    expect(channel.channelState).toMatchObject({ uidValidity: 8 })
    deliver()
    await expect(poll(adapter, channel)).resolves.toHaveLength(1)
  })

  it('does not import an older mail when the new one is removed before the first poll', async () => {
    const { mailbox, deliver } = createMailbox()
    deliver()
    const channel = await connect(adapter)
    deliver()
    mailbox.uids.pop()

    await expect(poll(adapter, channel)).resolves.toEqual([])
  })
})
