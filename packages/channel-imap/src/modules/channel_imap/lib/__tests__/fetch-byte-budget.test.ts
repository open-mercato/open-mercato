import { getImapClient, setImapClient, type ImapConnectionOptions } from '../imap-client'
import { getImapChannelAdapter } from '../adapter'
import { decodeCursor } from '@open-mercato/core/modules/communication_channels/lib/email-mime'

type StoredMessage = { uid: number; source: Buffer }

const mailboxes = new Map<string, StoredMessage[]>()
const sourceFetchedUids: number[] = []
const uidNextOverride = new Map<string, number>()
let lockedPath = 'INBOX'
let lastImapFlowOptions: Record<string, unknown> | undefined

jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async (_host: string) => [{ address: '93.184.216.34', family: 4 }]),
}))

function selectUids(range: string, messages: StoredMessage[]): StoredMessage[] {
  const wanted = new Set<number>()
  for (const part of range.split(',')) {
    const [start, end] = part.split(':')
    const from = Number(start)
    if (end === undefined) {
      wanted.add(from)
      continue
    }
    const to = end === '*' ? Number.POSITIVE_INFINITY : Number(end)
    for (const message of messages) if (message.uid >= from && message.uid <= to) wanted.add(message.uid)
  }
  const selected = messages.filter((message) => wanted.has(message.uid))
  if (selected.length === 0 && range.endsWith(':*') && messages.length > 0) return [messages[messages.length - 1]]
  return selected
}

function uidNextOf(path: string, messages: StoredMessage[]): number {
  const highest = messages.reduce((max, message) => Math.max(max, message.uid), 0)
  return uidNextOverride.get(path) ?? highest + 1
}

jest.mock('imapflow', () => {
  class FakeImapFlow {
    secureConnection = true
    mailbox: Record<string, unknown> | null = null
    constructor(options: Record<string, unknown>) {
      lastImapFlowOptions = options
    }
    on() {}
    async connect() {}
    async logout() {}
    async getMailboxLock(path: string) {
      lockedPath = path
      const messages = mailboxes.get(path) ?? []
      this.mailbox = { uidValidity: BigInt(3), uidNext: uidNextOf(path, messages), exists: messages.length }
      return { release() {} }
    }
    async status(path: string) {
      const messages = mailboxes.get(path) ?? []
      return { path, uidValidity: BigInt(3), uidNext: uidNextOf(path, messages), messages: messages.length }
    }
    async search() {
      return (mailboxes.get(lockedPath) ?? []).map((message) => message.uid)
    }
    fetch(range: string, query: Record<string, unknown>) {
      const matched = selectUids(range, mailboxes.get(lockedPath) ?? [])
      return (async function* () {
        for (const message of matched) {
          if (query.source) {
            sourceFetchedUids.push(message.uid)
            yield { uid: message.uid, source: message.source, size: message.source.byteLength, internalDate: new Date('2026-01-01T00:00:00Z') }
          } else {
            yield { uid: message.uid, size: message.source.byteLength }
          }
        }
      })()
    }
    async list() {
      return []
    }
    async append() {}
  }
  return { ImapFlow: FakeImapFlow }
})

function mime(uid: number, totalBytes: number): StoredMessage {
  const head = [
    `Message-ID: <m${uid}@example.com>`,
    'From: bob@example.com',
    'To: alice@example.com',
    'Subject: Hello',
    'Date: Wed, 21 May 2026 10:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '',
  ].join('\r\n')
  const padding = Math.max(1, totalBytes - Buffer.byteLength(head))
  return { uid, source: Buffer.from(head + 'x'.repeat(padding)) }
}

const connection: ImapConnectionOptions = {
  host: 'imap.example.com',
  port: 993,
  user: 'alice@example.com',
  pass: 'secret',
  transport: 'tls',
}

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
const scope = { tenantId: 't', organizationId: 'o' }

function state(nextCursor: string | undefined): Record<string, unknown> {
  return decodeCursor(nextCursor) as Record<string, unknown>
}

const ORIGINAL_ENV = { ...process.env }

beforeEach(() => {
  mailboxes.clear()
  sourceFetchedUids.length = 0
  uidNextOverride.clear()
  lastImapFlowOptions = undefined
  process.env.OM_CHANNEL_IMAP_MAX_MIME_BYTES = '2000'
  process.env.OM_CHANNEL_IMAP_MAX_PAGE_BYTES = '2500'
  setImapClient(null)
})

afterAll(() => {
  process.env = ORIGINAL_ENV
  setImapClient(null)
})

describe('IMAP inbound fetch byte limits', () => {
  it('AC-1: a message larger than OM_CHANNEL_IMAP_MAX_MIME_BYTES is never downloaded and the connection caps literals', async () => {
    mailboxes.set('INBOX', [mime(10, 500), mime(11, 50_000), mime(12, 500)])
    const result = await getImapClient().fetchUidRange(connection, '10:*', { limit: 201 })
    expect(result.map((item) => item.uid)).toEqual([10, 12])
    expect(sourceFetchedUids).not.toContain(11)
    expect(result.skippedUids).toEqual([11])
    expect(lastImapFlowOptions?.maxLiteralSize).toBe(2000)
  })

  it('AC-2: one fetch holds at most OM_CHANNEL_IMAP_MAX_PAGE_BYTES of raw mail and reports the rest as deferred', async () => {
    mailboxes.set('INBOX', [mime(10, 1000), mime(11, 1000), mime(12, 1000), mime(13, 1000)])
    const result = await getImapClient().fetchUidRange(connection, '10:*', { limit: 201 })
    expect(result.map((item) => item.uid)).toEqual([10, 11])
    expect(sourceFetchedUids).toEqual([10, 11])
    expect(result.deferredUids).toEqual([12, 13])
  })

  it('AC-3: an INBOX poll over the byte budget resumes the deferred mail on the next call', async () => {
    mailboxes.set('INBOX', [mime(10, 1000), mime(11, 1000), mime(12, 1000)])
    const adapter = getImapChannelAdapter()
    const first = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { uidValidity: 3, uidNext: 10, lastFolder: 'INBOX' },
    })
    expect(first.messages.map((message) => message.externalMessageId)).toEqual(['m10@example.com', 'm11@example.com'])
    expect(first.hasMore).toBe(true)
    expect(state(first.nextCursor)).toMatchObject({ uidNext: 12 })
    const second = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState: state(first.nextCursor),
    })
    expect(second.messages.map((message) => message.externalMessageId)).toEqual(['m12@example.com'])
    expect(second.hasMore).toBe(false)
  })

  it('AC-4: an INBOX poll steps over an oversized message instead of parsing it', async () => {
    mailboxes.set('INBOX', [mime(10, 50_000)])
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { uidValidity: 3, uidNext: 10, lastFolder: 'INBOX' },
    })
    expect(page.messages).toHaveLength(0)
    expect(sourceFetchedUids).toEqual([])
    expect(state(page.nextCursor)).toMatchObject({ uidNext: 11 })
  })

  it('AC-5: a history import over the byte budget keeps the deferred UIDs in its cursor', async () => {
    mailboxes.set('INBOX', [mime(10, 1000), mime(11, 1000), mime(12, 1000)])
    const adapter = getImapChannelAdapter()
    const first = await adapter.importHistory!({ credentials, scope, sinceDays: 14 })
    expect(first.messages).toHaveLength(2)
    expect(first.hasMore).toBe(true)
    const second = await adapter.importHistory!({ credentials, scope, sinceDays: 14, cursor: first.nextCursor })
    expect(second.messages).toHaveLength(1)
    expect(second.hasMore).toBe(false)
    const imported = [...first.messages, ...second.messages].map((message) => message.externalMessageId).sort()
    expect(imported).toEqual(['m10@example.com', 'm11@example.com', 'm12@example.com'])
  })

  it('AC-6: a selected-mailboxes poll shares one byte budget across mailboxes and resumes the rest', async () => {
    mailboxes.set('Offers', [mime(10, 1000), mime(11, 1000)])
    mailboxes.set('Archive', [mime(20, 1000), mime(21, 1000)])
    const adapter = getImapChannelAdapter()
    const channelState = { folders: { Offers: { uidValidity: 3, uidNext: 10 }, Archive: { uidValidity: 3, uidNext: 20 } } }
    const first = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState, inboundSources: ['Offers', 'Archive'],
    })
    expect(first.messages.map((message) => message.externalMessageId)).toEqual(['m10@example.com', 'm11@example.com'])
    expect(first.hasMore).toBe(true)
    const second = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState: state(first.nextCursor), inboundSources: ['Offers', 'Archive'],
    })
    expect(second.messages.map((message) => message.externalMessageId)).toEqual(['m20@example.com', 'm21@example.com'])
  })

  it('AC-7: a selected-mailboxes import over the byte budget keeps the deferred UIDs in its cursor', async () => {
    mailboxes.set('Offers', [mime(10, 1000), mime(11, 1000)])
    mailboxes.set('Archive', [mime(20, 1000), mime(21, 1000)])
    const adapter = getImapChannelAdapter()
    const first = await adapter.importHistory!({ credentials, scope, sinceDays: 14, inboundSources: ['Offers', 'Archive'] })
    expect(first.messages).toHaveLength(2)
    expect(first.hasMore).toBe(true)
    const second = await adapter.importHistory!({ credentials, scope, sinceDays: 14, inboundSources: ['Offers', 'Archive'], cursor: first.nextCursor })
    expect(second.hasMore).toBe(false)
    const imported = [...first.messages, ...second.messages].map((message) => message.externalMessageId).sort()
    expect(imported).toEqual(['m10@example.com', 'm11@example.com', 'm20@example.com', 'm21@example.com'])
  })

  it('AC-8: a selected-mailboxes poll does not report more mail when only a message below the cursor was deferred', async () => {
    mailboxes.set('Offers', [mime(10, 2000)])
    mailboxes.set('Archive', [mime(20, 1000)])
    uidNextOverride.set('Archive', 25)
    const channelState = { folders: { Offers: { uidValidity: 3, uidNext: 10 }, Archive: { uidValidity: 3, uidNext: 21 } } }
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState, inboundSources: ['Offers', 'Archive'],
    })
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['m10@example.com'])
    expect(page.hasMore).toBe(false)
    expect(state(page.nextCursor)).toMatchObject({ folders: { Archive: { uidNext: 21 } } })
  })

  it('AC-9: a selected-mailboxes poll whose probe was filled by a skipped message still reports more mail', async () => {
    mailboxes.set('Offers', [mime(10, 50_000), mime(11, 500), mime(12, 500), mime(13, 500)])
    const adapter = getImapChannelAdapter()
    const channelState = { folders: { Offers: { uidValidity: 3, uidNext: 10 } } }
    const first = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState, inboundSources: ['Offers'], limit: 2,
    })
    expect(first.messages.map((message) => message.externalMessageId)).toEqual(['m11@example.com', 'm12@example.com'])
    expect(first.hasMore).toBe(true)
    const second = await adapter.fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState: state(first.nextCursor), inboundSources: ['Offers'], limit: 2,
    })
    expect(second.messages.map((message) => message.externalMessageId)).toEqual(['m13@example.com'])
    expect(second.hasMore).toBe(false)
  })
})
