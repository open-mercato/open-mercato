const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import { ImapUidValidityChangedError, classifyMailboxError, setImapClient, type ImapClient, type ImapMailboxStatus } from '../imap-client'
import { getImapChannelAdapter } from '../adapter'
import { buildInboundSourceOptions, configuredImapSources, rebaseImapStateForSources } from '../inbound-sources'
import { decodeCursor } from '@open-mercato/core/modules/communication_channels/lib/email-mime'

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

function mime(messageId: string | null, body = 'Hello'): Buffer {
  return Buffer.from(
    [
      ...(messageId ? [`Message-ID: <${messageId}>`] : []),
      'From: supplier@wholesale.example',
      'To: alice@example.com',
      'Subject: Offer',
      'Date: Wed, 21 May 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
    'utf-8',
  )
}

type FetchCall = { range: string; opts?: { limit?: number; mailbox?: string; expectedUidValidity?: number } }

function fakeClient(options: {
  statuses?: ImapMailboxStatus[]
  messages?: Record<string, Array<{ uid: number; messageId: string | null }>>
  inbox?: { uidValidity?: number; uidNext?: number }
  fetchErrors?: string[]
  search?: Record<string, number[]>
  selectedValidity?: Record<string, number>
}) {
  const fetchCalls: FetchCall[] = []
  const statusCalls: string[][] = []
  const selectCalls: number[] = []
  const searchCalls: Array<{ mailbox?: string; fromAddresses?: string[]; expectedUidValidity?: number }> = []
  const assertEpoch = (mailbox: string, expected: number | undefined) => {
    const selected = options.selectedValidity?.[mailbox]
    if (expected !== undefined && selected !== undefined && selected !== expected) {
      throw new ImapUidValidityChangedError(mailbox, expected, selected)
    }
  }
  const client: ImapClient = {
    connectAndValidate: async () => ({ capabilities: [] }),
    selectInbox: async () => {
      selectCalls.push(1)
      return options.inbox ?? {}
    },
    fetchUidRange: async (_connection, range, opts) => {
      fetchCalls.push({ range, opts })
      const mailbox = opts?.mailbox ?? 'INBOX'
      if (options.fetchErrors?.includes(mailbox)) throw new Error('Mailbox is locked')
      assertEpoch(mailbox, opts?.expectedUidValidity)
      const all = options.messages?.[mailbox] ?? []
      let selected: typeof all
      if (range.includes(':')) {
        const from = Number(range.split(':')[0])
        const matching = all.filter((message) => message.uid >= from)
        selected = matching.length > 0 ? matching : all.slice(-1)
      } else {
        const wanted = new Set(range.split(',').map(Number))
        selected = all.filter((message) => wanted.has(message.uid))
      }
      const limited = opts?.limit ? selected.slice(0, opts.limit) : selected
      return limited.map((message) => ({ uid: message.uid, rawBody: mime(message.messageId), internalDate: new Date('2026-11-29T08:00:00Z') }))
    },
    searchUidsByFromAndSince: async (_connection, criteria) => {
      searchCalls.push({ mailbox: criteria.mailbox, fromAddresses: criteria.fromAddresses, expectedUidValidity: criteria.expectedUidValidity })
      assertEpoch(criteria.mailbox ?? 'INBOX', criteria.expectedUidValidity)
      return options.search?.[criteria.mailbox ?? 'INBOX'] ?? []
    },
    statusMailboxes: async (_connection, paths) => {
      statusCalls.push(paths)
      return paths.map(
        (path) => options.statuses?.find((status) => status.path === path) ?? { path, error: { code: 'not_found', message: 'NONEXISTENT' } },
      )
    },
    listMailboxes: async () => [],
    appendSent: async () => undefined,
  }
  setImapClient(client)
  return { fetchCalls, statusCalls, selectCalls, searchCalls }
}

function decodeState(nextCursor: string | undefined): Record<string, unknown> {
  return decodeCursor(nextCursor) as Record<string, unknown>
}

afterEach(() => {
  setImapClient(null)
  mockReportError.mockClear()
})

describe('IMAP default path stays unchanged', () => {
  it.each([[undefined], [null], [['INBOX']], [['inbox']]])('uses SELECT INBOX and the old cursor shape for %p', async (inboundSources) => {
    const { fetchCalls, statusCalls, selectCalls } = fakeClient({
      inbox: { uidValidity: 7, uidNext: 12 },
      messages: { INBOX: [{ uid: 10, messageId: 'a@x' }, { uid: 11, messageId: 'b@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com',
      credentials,
      scope,
      channelState: { uidValidity: 7, uidNext: 10, lastFolder: 'INBOX' },
      ...(inboundSources === undefined ? {} : { inboundSources: inboundSources as string[] | null }),
    })
    expect(selectCalls).toHaveLength(1)
    expect(statusCalls).toHaveLength(0)
    expect(fetchCalls).toEqual([{ range: '10:*', opts: { limit: 201, expectedUidValidity: 7 } }])
    expect(decodeState(page.nextCursor)).toEqual({ uidValidity: 7, uidNext: 12, lastFolder: 'INBOX' })
    expect(page.sourceIssues).toBeUndefined()
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['a@x', 'b@x'])
  })
})

describe('IMAP INBOX fallback identities', () => {
  it('uses the same identity for poll and import and a new one when a UID is reused', async () => {
    const adapter = getImapChannelAdapter()
    const ids: string[] = []
    for (const uidValidity of [5, 6]) {
      const { searchCalls, fetchCalls } = fakeClient({
        inbox: { uidValidity, uidNext: 8 },
        messages: { INBOX: [{ uid: 7, messageId: null }] },
        search: { INBOX: [7] },
      })
      const poll = await adapter.fetchHistory({
        credentials, scope, conversationId: 'inbox', channelState: { uidValidity, uidNext: 7 },
      })
      const backlog = await adapter.importHistory({ credentials, scope, sinceDays: 30 })
      expect(searchCalls[0].expectedUidValidity).toBe(uidValidity)
      expect(fetchCalls.map((call) => call.opts?.expectedUidValidity)).toEqual([uidValidity, uidValidity])
      expect(poll.messages[0].channelMetadata?.legacyExternalMessageId).toBe('imap:7@alice@example.com')
      expect(poll.messages[0].externalMessageId).toBe(backlog.messages[0].externalMessageId)
      ids.push(poll.messages[0].externalMessageId)
    }
    expect(ids).toEqual(['imap:INBOX:5:7@alice@example.com', 'imap:INBOX:6:7@alice@example.com'])
  })

  it('rejects a resumed import if the mailbox was replaced between pages', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '1'
    try {
      const adapter = getImapChannelAdapter()
      const selectedValidity = { INBOX: 5 }
      fakeClient({
        inbox: { uidValidity: 5, uidNext: 9 },
        messages: { INBOX: [{ uid: 7, messageId: null }, { uid: 8, messageId: null }] },
        search: { INBOX: [7, 8] },
        selectedValidity,
      })
      const input = { credentials, scope, sinceDays: 30 }
      const first = await adapter.importHistory(input)
      expect(decodeState(first.nextCursor).uidValidity).toBe(5)
      selectedValidity.INBOX = 6
      await expect(adapter.importHistory({ ...input, cursor: first.nextCursor })).rejects.toBeInstanceOf(ImapUidValidityChangedError)
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })
})

describe('IMAP selected mailboxes', () => {
  it('reads only the configured folder and clears the INBOX fields when INBOX is not selected', async () => {
    const { fetchCalls, selectCalls } = fakeClient({
      statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 6 } }],
      messages: { Offers: [{ uid: 4, messageId: 'offer-1@x' }, { uid: 5, messageId: 'offer-2@x' }], INBOX: [{ uid: 99, messageId: 'doctor@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com',
      credentials,
      scope,
      channelState: { uidValidity: 7, uidNext: 99, lastFolder: 'INBOX', folders: { Offers: { uidValidity: 3, uidNext: 4 } } },
      inboundSources: ['Offers'],
    })
    expect(selectCalls).toHaveLength(0)
    expect(fetchCalls).toEqual([{ range: '4:*', opts: { limit: 201, mailbox: 'Offers', expectedUidValidity: 3 } }])
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['offer-1@x', 'offer-2@x'])
    expect(page.messages[0].channelMetadata).toMatchObject({ uid: 4, mailbox: 'Offers' })
    expect(decodeState(page.nextCursor)).toEqual({ folders: { Offers: { uidValidity: 3, uidNext: 6 } } })
  })

  it('bootstraps a folder without a start from now and fetches nothing from it', async () => {
    const { fetchCalls } = fakeClient({ statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 40 } }] })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope, channelState: {}, inboundSources: ['Offers'],
    })
    expect(fetchCalls).toHaveLength(0)
    expect(page.messages).toHaveLength(0)
    expect(decodeState(page.nextCursor)).toEqual({ folders: { Offers: { uidValidity: 3, uidNext: 40 } } })
  })

  it('restarts a folder whose UIDVALIDITY changed', async () => {
    const { fetchCalls } = fakeClient({ statuses: [{ path: 'Offers', state: { uidValidity: 9, uidNext: 2 } }] })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 50 } } }, inboundSources: ['Offers'],
    })
    expect(fetchCalls).toHaveLength(0)
    expect(decodeState(page.nextCursor)).toEqual({ folders: { Offers: { uidValidity: 9, uidNext: 2 } } })
  })

  it('keeps INBOX in the top-level fields when it is selected with another folder and skips idle folders', async () => {
    const { fetchCalls } = fakeClient({
      statuses: [
        { path: 'INBOX', state: { uidValidity: 7, uidNext: 20 } },
        { path: 'Offers', state: { uidValidity: 3, uidNext: 6 } },
      ],
      messages: { Offers: [{ uid: 5, messageId: 'offer@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { uidValidity: 7, uidNext: 20, lastFolder: 'INBOX', folders: { Offers: { uidValidity: 3, uidNext: 5 } } },
      inboundSources: ['INBOX', 'Offers'],
    })
    expect(fetchCalls).toEqual([{ range: '5:*', opts: { limit: 201, mailbox: 'Offers', expectedUidValidity: 3 } }])
    expect(decodeState(page.nextCursor)).toEqual({
      uidValidity: 7,
      uidNext: 20,
      lastFolder: 'INBOX',
      folders: { Offers: { uidValidity: 3, uidNext: 6 } },
      folderRotation: 1,
    })
  })

  it('qualifies the fallback id by folder and UIDVALIDITY so two messages without Message-ID both survive', async () => {
    fakeClient({
      statuses: [
        { path: 'Offers', state: { uidValidity: 3, uidNext: 8 } },
        { path: 'Oferty/2026', state: { uidValidity: 4, uidNext: 8 } },
      ],
      messages: { Offers: [{ uid: 7, messageId: null }], 'Oferty/2026': [{ uid: 7, messageId: null }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 7 }, 'Oferty/2026': { uidValidity: 4, uidNext: 7 } } },
      inboundSources: ['Offers', 'Oferty/2026'],
    })
    expect(page.messages.map((message) => message.externalMessageId)).toEqual([
      'imap:Offers:3:7@alice@example.com',
      'imap:Oferty%2F2026:4:7@alice@example.com',
    ])
  })

  it('ingests a Message-ID present in two folders once per page', async () => {
    fakeClient({
      statuses: [
        { path: 'Offers', state: { uidValidity: 3, uidNext: 8 } },
        { path: 'Suppliers', state: { uidValidity: 4, uidNext: 3 } },
      ],
      messages: { Offers: [{ uid: 7, messageId: 'same@x' }], Suppliers: [{ uid: 2, messageId: 'same@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 7 }, Suppliers: { uidValidity: 4, uidNext: 2 } } },
      inboundSources: ['Offers', 'Suppliers'],
    })
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['same@x'])
    expect(decodeState(page.nextCursor).folders).toEqual({
      Offers: { uidValidity: 3, uidNext: 8 },
      Suppliers: { uidValidity: 4, uidNext: 3 },
    })
  })

  it('reports a missing folder and keeps syncing the others', async () => {
    fakeClient({
      statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 6 } }],
      messages: { Offers: [{ uid: 5, messageId: 'offer@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 5 }, Gone: { uidValidity: 1, uidNext: 30 } } },
      inboundSources: ['Gone', 'Offers'],
    })
    expect(page.sourceIssues).toEqual([{ source: 'Gone', code: 'not_found', message: 'NONEXISTENT' }])
    expect(page.messages).toHaveLength(1)
    expect(decodeState(page.nextCursor).folders).toEqual({
      Gone: { uidValidity: 1, uidNext: 30 },
      Offers: { uidValidity: 3, uidNext: 6 },
    })
  })

  it('reports a folder that fails to open while fetching and keeps its cursor', async () => {
    fakeClient({
      statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 9 } }],
      fetchErrors: ['Offers'],
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 5 } } }, inboundSources: ['Offers'],
    })
    expect(page.sourceIssues).toEqual([{ source: 'Offers', code: 'unavailable', message: 'Mailbox is locked' }])
    expect(decodeState(page.nextCursor).folders).toEqual({ Offers: { uidValidity: 3, uidNext: 5 } })
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'channel_imap', code: 'channel_imap.mailbox_fetch_failed' })
  })

  it('keeps the cursor and reports the folder when it is rebuilt between STATUS and the fetch', async () => {
    const { fetchCalls } = fakeClient({
      statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 9 } }],
      selectedValidity: { Offers: 77 },
      messages: { Offers: [{ uid: 6, messageId: 'o6@x' }] },
    })
    const page = await getImapChannelAdapter().fetchHistory({
      conversationId: 'alice@example.com', credentials, scope,
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 5 } } }, inboundSources: ['Offers'],
    })
    expect(fetchCalls[0]?.opts?.expectedUidValidity).toBe(3)
    expect(page.messages).toEqual([])
    expect(page.sourceIssues).toEqual([expect.objectContaining({ source: 'Offers', code: 'unavailable' })])
    expect(decodeState(page.nextCursor).folders).toEqual({ Offers: { uidValidity: 3, uidNext: 5 } })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('applies the per-poll cap across folders and rotates the starting folder', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '2'
    try {
      const { fetchCalls } = fakeClient({
        statuses: [
          { path: 'A', state: { uidValidity: 1, uidNext: 4 } },
          { path: 'B', state: { uidValidity: 2, uidNext: 4 } },
        ],
        messages: {
          A: [{ uid: 1, messageId: 'a1@x' }, { uid: 2, messageId: 'a2@x' }, { uid: 3, messageId: 'a3@x' }],
          B: [{ uid: 1, messageId: 'b1@x' }, { uid: 2, messageId: 'b2@x' }, { uid: 3, messageId: 'b3@x' }],
        },
      })
      const first = await getImapChannelAdapter().fetchHistory({
        conversationId: 'alice@example.com', credentials, scope,
        channelState: { folders: { A: { uidValidity: 1, uidNext: 1 }, B: { uidValidity: 2, uidNext: 1 } } },
        inboundSources: ['A', 'B'],
      })
      expect(first.messages.map((message) => message.externalMessageId)).toEqual(['a1@x', 'a2@x'])
      expect(first.hasMore).toBe(true)
      expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['A'])
      const firstState = decodeState(first.nextCursor)
      expect(firstState).toEqual({
        folders: { A: { uidValidity: 1, uidNext: 3 }, B: { uidValidity: 2, uidNext: 1 } },
        folderRotation: 1,
      })

      const second = await getImapChannelAdapter().fetchHistory({
        conversationId: 'alice@example.com', credentials, scope, channelState: firstState, inboundSources: ['A', 'B'],
      })
      expect(second.messages.map((message) => message.externalMessageId)).toEqual(['b1@x', 'b2@x'])
      expect(decodeState(second.nextCursor).folderRotation).toBe(0)
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })
})

describe('IMAP source listing and changes', () => {
  it('marks outbound, discarded and container mailboxes as not selectable', () => {
    const options = buildInboundSourceOptions([
      { path: 'Sent Items', name: 'Sent Items', specialUse: '\\Sent', flags: [] },
      { path: 'INBOX', name: 'Inbox', specialUse: '\\Inbox', flags: [] },
      { path: 'Offers', name: 'Offers', flags: [] },
      { path: 'Drafts', name: 'Drafts', specialUse: '\\Drafts', flags: [] },
      { path: 'Trash', name: 'Trash', specialUse: '\\Trash', flags: [] },
      { path: 'Spam', name: 'Spam', specialUse: '\\Junk', flags: [] },
      { path: '[Gmail]/All Mail', name: 'All Mail', specialUse: '\\All', flags: [] },
      { path: '[Gmail]', name: '[Gmail]', flags: ['\\Noselect', '\\HasChildren'] },
      { path: 'Sent', name: 'Sent', flags: [] },
    ])
    expect(options[0]).toEqual({ id: 'INBOX', name: 'INBOX', selectable: true })
    const byId = Object.fromEntries(options.map((option) => [option.id, option]))
    expect(byId.Offers).toEqual({ id: 'Offers', name: 'Offers', selectable: true })
    expect(byId.Sent).toEqual({ id: 'Sent', name: 'Sent', selectable: true })
    for (const id of ['Sent Items', 'Drafts', 'Trash', 'Spam', '[Gmail]/All Mail']) {
      expect(byId[id]).toMatchObject({ selectable: false, unselectableReason: 'not_inbound' })
    }
    expect(byId['[Gmail]']).toMatchObject({ selectable: false, unselectableReason: 'not_selectable' })
  })

  it('rejects a literal Sent folder on a server without SPECIAL-USE', () => {
    const options = buildInboundSourceOptions([
      { path: 'INBOX', name: 'INBOX', flags: [] },
      { path: 'Sent', name: 'Sent', flags: [] },
    ])
    expect(options.find((option) => option.id === 'Sent')).toMatchObject({ selectable: false, unselectableReason: 'not_inbound' })
  })

  it('treats nothing or exactly INBOX as the default', () => {
    expect(configuredImapSources(null)).toBeNull()
    expect(configuredImapSources(['inbox'])).toBeNull()
    expect(configuredImapSources(['Offers', 'inbox', 'Offers'])).toEqual(['Offers', 'INBOX'])
  })

  it('captures STATUS starts for added folders only', async () => {
    const { statusCalls } = fakeClient({ statuses: [{ path: 'Offers', state: { uidValidity: 3, uidNext: 12 } }] })
    const plan = await getImapChannelAdapter().prepareInboundSourcesChange({
      credentials, scope, previousSources: null, nextSources: ['INBOX', 'Offers', 'Gone'],
    })
    expect(statusCalls).toEqual([['Offers', 'Gone']])
    expect(plan).toEqual({
      data: { starts: { Offers: { uidValidity: 3, uidNext: 12 } } },
      issues: [{ source: 'Gone', code: 'not_found', message: 'NONEXISTENT' }],
    })
  })

  it('reports an added folder whose STATUS has no UIDNEXT instead of capturing a start', async () => {
    fakeClient({ statuses: [{ path: 'Offers', state: { uidValidity: 3 } }] })
    const plan = await getImapChannelAdapter().prepareInboundSourcesChange({
      credentials, scope, previousSources: null, nextSources: ['INBOX', 'Offers'],
    })
    expect(plan).toEqual({ data: { starts: {} }, issues: [{ source: 'Offers', code: 'unavailable' }] })
  })

  it('makes no provider call when nothing is added', async () => {
    const { statusCalls } = fakeClient({})
    await expect(
      getImapChannelAdapter().prepareInboundSourcesChange({ credentials, scope, previousSources: ['Offers', 'Old'], nextSources: ['Offers'] }),
    ).resolves.toEqual({})
    expect(statusCalls).toHaveLength(0)
  })

  it('rebases the cursor: keeps kept folders, starts added ones, drops removed ones and INBOX fields', () => {
    const next = rebaseImapStateForSources({
      channelState: { uidValidity: 7, uidNext: 99, lastFolder: 'INBOX', folders: { Old: { uidValidity: 1, uidNext: 5 }, Offers: { uidValidity: 3, uidNext: 40 } }, folderRotation: 1 },
      previousSources: ['INBOX', 'Old', 'Offers'],
      nextSources: ['Offers', 'Invoices', 'Later'],
      plan: { data: { starts: { Invoices: { uidValidity: 8, uidNext: 2 } } } },
    })
    expect(next).toEqual({ folders: { Offers: { uidValidity: 3, uidNext: 40 }, Invoices: { uidValidity: 8, uidNext: 2 } } })
  })

  it('restores the default cursor shape, starting INBOX where the save captured it', () => {
    const next = rebaseImapStateForSources({
      channelState: { folders: { Offers: { uidValidity: 3, uidNext: 40 } }, folderRotation: 0 },
      previousSources: ['Offers'],
      nextSources: null,
      plan: { data: { starts: { INBOX: { uidValidity: 7, uidNext: 120 } } } },
    })
    expect(next).toEqual({ uidValidity: 7, uidNext: 120, lastFolder: 'INBOX' })
  })

  it('keeps the INBOX cursor when moving from the default to INBOX plus a folder', () => {
    const next = rebaseImapStateForSources({
      channelState: { uidValidity: 7, uidNext: 99, lastFolder: 'INBOX' },
      previousSources: null,
      nextSources: ['INBOX', 'Offers'],
      plan: { data: { starts: { Offers: { uidValidity: 3, uidNext: 12 } } } },
    })
    expect(next).toEqual({ uidValidity: 7, uidNext: 99, lastFolder: 'INBOX', folders: { Offers: { uidValidity: 3, uidNext: 12 } } })
  })

  it('keeps a mailbox literally named __proto__ as an ordinary cursor entry', () => {
    const next = rebaseImapStateForSources({
      channelState: {},
      previousSources: null,
      nextSources: ['__proto__'],
      plan: { data: { starts: JSON.parse('{"__proto__":{"uidValidity":1,"uidNext":5}}') } },
    })
    expect(JSON.stringify(next)).toBe('{"folders":{"__proto__":{"uidValidity":1,"uidNext":5}}}')
  })

  it('classifies a missing mailbox apart from other failures', () => {
    expect(classifyMailboxError(Object.assign(new Error('Command failed'), { serverResponseCode: 'NONEXISTENT' })).code).toBe('not_found')
    expect(classifyMailboxError(new Error("Mailbox doesn't exist: Offers")).code).toBe('not_found')
    expect(classifyMailboxError(new Error('Socket timeout')).code).toBe('unavailable')
  })
})

describe('IMAP history import over selected mailboxes', () => {
  it('searches each selected folder and pages through them with folder-qualified ids', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '2'
    try {
      const { searchCalls, fetchCalls } = fakeClient({
        statuses: [
          { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } },
          { path: 'Invoices', state: { uidValidity: 4, uidNext: 10 } },
        ],
        search: { Offers: [1, 5], Invoices: [2], INBOX: [100] },
        messages: {
          Offers: [{ uid: 1, messageId: null }, { uid: 5, messageId: 'o5@x' }],
          Invoices: [{ uid: 2, messageId: 'i2@x' }],
        },
      })
      const adapter = getImapChannelAdapter()
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'] })
      expect(searchCalls.map((call) => call.mailbox)).toEqual(['Offers', 'Invoices'])
      expect(first.totalCandidates).toBe(3)
      expect(new Set(first.messages.map((message) => message.externalMessageId))).toEqual(new Set(['o5@x', 'imap:Offers:3:1@alice@example.com']))
      expect(first.hasMore).toBe(true)
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'], cursor: first.nextCursor })
      expect(second.messages.map((message) => message.externalMessageId)).toEqual(['i2@x'])
      expect(second.hasMore).toBe(false)
      expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['Offers', 'Invoices'])
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })

  it('skips a folder whose UIDVALIDITY changed between import pages', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '1'
    try {
      const statuses: ImapMailboxStatus[] = [{ path: 'Offers', state: { uidValidity: 3, uidNext: 10 } }]
      const { fetchCalls } = fakeClient({
        statuses,
        search: { Offers: [1, 5] },
        messages: { Offers: [{ uid: 1, messageId: 'o1@x' }, { uid: 5, messageId: 'o5@x' }] },
      })
      const adapter = getImapChannelAdapter()
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers'] })
      expect(first.messages.map((message) => message.externalMessageId)).toEqual(['o5@x'])
      statuses[0] = { path: 'Offers', state: { uidValidity: 99, uidNext: 2 } }
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers'], cursor: first.nextCursor })
      expect(second.messages).toEqual([])
      expect(fetchCalls).toHaveLength(1)
      expect(second.sourceIssues).toBeUndefined()
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })

  it('keeps importing a folder whose UIDVALIDITY was unknown on the first page', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '1'
    try {
      const statuses: ImapMailboxStatus[] = [{ path: 'Offers', state: { uidNext: 10 } }]
      fakeClient({
        statuses,
        search: { Offers: [1, 5] },
        messages: { Offers: [{ uid: 1, messageId: 'o1@x' }, { uid: 5, messageId: 'o5@x' }] },
      })
      const adapter = getImapChannelAdapter()
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers'] })
      expect(first.messages.map((message) => message.externalMessageId)).toEqual(['o5@x'])
      statuses[0] = { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } }
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers'], cursor: first.nextCursor })
      expect(second.messages.map((message) => message.externalMessageId)).toEqual(['o1@x'])
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })

  it('checks the epoch on the selected mailbox and drops a folder rebuilt after the STATUS of its page', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '1'
    try {
      const selectedValidity: Record<string, number> = {}
      const { fetchCalls } = fakeClient({
        statuses: [
          { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } },
          { path: 'Invoices', state: { uidValidity: 4, uidNext: 10 } },
        ],
        search: { Offers: [1, 3, 5], Invoices: [2] },
        selectedValidity,
        messages: {
          Offers: [{ uid: 1, messageId: 'o1@x' }, { uid: 3, messageId: 'o3@x' }, { uid: 5, messageId: 'o5@x' }],
          Invoices: [{ uid: 2, messageId: 'i2@x' }],
        },
      })
      const adapter = getImapChannelAdapter()
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'] })
      expect(first.messages.map((message) => message.externalMessageId)).toEqual(['o5@x'])
      selectedValidity.Offers = 99
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'], cursor: first.nextCursor })
      expect(second.messages).toEqual([])
      expect(fetchCalls[1]?.opts).toEqual(expect.objectContaining({ mailbox: 'Offers', expectedUidValidity: 3 }))
      expect(second.sourceIssues).toBeUndefined()
      expect(second.hasMore).toBe(true)
      const third = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'], cursor: second.nextCursor })
      expect(third.messages.map((message) => message.externalMessageId)).toEqual(['i2@x'])
      expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['Offers', 'Offers', 'Invoices'])
      expect(third.hasMore).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })

  it('drops the whole folder when its STATUS fails on a later import page instead of skipping one batch', async () => {
    const previous = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '1'
    try {
      const statuses: ImapMailboxStatus[] = [
        { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } },
        { path: 'Invoices', state: { uidValidity: 4, uidNext: 10 } },
      ]
      const { fetchCalls } = fakeClient({
        statuses,
        search: { Offers: [1, 3, 5], Invoices: [2] },
        messages: {
          Offers: [{ uid: 1, messageId: 'o1@x' }, { uid: 3, messageId: 'o3@x' }, { uid: 5, messageId: 'o5@x' }],
          Invoices: [{ uid: 2, messageId: 'i2@x' }],
        },
      })
      const adapter = getImapChannelAdapter()
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'] })
      expect(first.messages.map((message) => message.externalMessageId)).toEqual(['o5@x'])
      statuses[0] = { path: 'Offers', error: { code: 'unavailable', message: 'NO [UNAVAILABLE]' } }
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'], cursor: first.nextCursor })
      expect(second.messages).toEqual([])
      expect(second.hasMore).toBe(true)
      expect(second.sourceIssues).toEqual([{ source: 'Offers', code: 'unavailable' }])
      statuses[0] = { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } }
      const third = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'], cursor: second.nextCursor })
      expect(third.messages.map((message) => message.externalMessageId)).toEqual(['i2@x'])
      expect(third.hasMore).toBe(false)
      expect(third.sourceIssues).toBeUndefined()
      expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['Offers', 'Invoices'])
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = previous
    }
  })

  it('reports a folder that cannot be read when the import starts and imports the others', async () => {
    const { fetchCalls } = fakeClient({
      statuses: [
        { path: 'Offers', error: { code: 'not_found', message: 'NONEXISTENT' } },
        { path: 'Invoices', state: { uidValidity: 4, uidNext: 10 } },
      ],
      search: { Invoices: [2] },
      messages: { Invoices: [{ uid: 2, messageId: 'i2@x' }] },
    })
    const page = await getImapChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'] })
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['i2@x'])
    expect(page.sourceIssues).toEqual([{ source: 'Offers', code: 'not_found' }])
    expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['Invoices'])

    fakeClient({ statuses: [{ path: 'Offers', error: { code: 'unavailable', message: 'NO [UNAVAILABLE]' } }] })
    const empty = await getImapChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers'] })
    expect(empty).toMatchObject({ messages: [], hasMore: false, sourceIssues: [{ source: 'Offers', code: 'unavailable' }] })
  })

  it('skips a folder rebuilt between its STATUS and its search when the import starts', async () => {
    const { searchCalls, fetchCalls } = fakeClient({
      statuses: [
        { path: 'Offers', state: { uidValidity: 3, uidNext: 10 } },
        { path: 'Invoices', state: { uidValidity: 4, uidNext: 10 } },
      ],
      search: { Offers: [1], Invoices: [2] },
      selectedValidity: { Offers: 99 },
      messages: { Offers: [{ uid: 1, messageId: 'o1@x' }], Invoices: [{ uid: 2, messageId: 'i2@x' }] },
    })
    const page = await getImapChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Offers', 'Invoices'] })
    expect(searchCalls.map((call) => [call.mailbox, call.expectedUidValidity])).toEqual([['Offers', 3], ['Invoices', 4]])
    expect(page.totalCandidates).toBe(1)
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['i2@x'])
    expect(fetchCalls.map((call) => call.opts?.mailbox)).toEqual(['Invoices'])
    expect(page.sourceIssues).toBeUndefined()
  })

  it('keeps the INBOX-only import for a default channel', async () => {
    const { searchCalls, statusCalls } = fakeClient({ search: { INBOX: [3] }, messages: { INBOX: [{ uid: 3, messageId: 'in@x' }] } })
    const page = await getImapChannelAdapter().importHistory({ credentials, scope, sinceDays: 30 })
    expect(statusCalls).toHaveLength(0)
    expect(searchCalls).toEqual([{ mailbox: undefined, fromAddresses: undefined }])
    expect(page.messages.map((message) => message.externalMessageId)).toEqual(['in@x'])
  })
})
