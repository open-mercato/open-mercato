import {
  setImapClient,
  type ImapClient,
} from '../imap-client'
import {
  setSmtpClient,
  toTransientRejections,
  type SmtpClient,
} from '../smtp-client'
import { getImapChannelAdapter } from '../adapter'
import { imapCapabilities } from '../capabilities'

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

function buildSimpleMime(messageId: string, body: string): Buffer {
  return Buffer.from(
    [
      `Message-ID: <${messageId}>`,
      'From: alice@example.com',
      'To: bob@example.com',
      'Subject: Hello',
      'Date: Wed, 21 May 2026 10:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
    ].join('\r\n'),
    'utf-8',
  )
}

afterEach(() => {
  setImapClient(null)
  setSmtpClient(null)
})

describe('ImapChannelAdapter wiring', () => {
  it('exposes the right providerKey, channelType, and capabilities', () => {
    const adapter = getImapChannelAdapter()
    expect(adapter.providerKey).toBe('imap')
    expect(adapter.channelType).toBe('email')
    expect(adapter.capabilities).toBe(imapCapabilities)
    expect(adapter.capabilities.realtimePush).toBe(false)
    expect(adapter.capabilities.reactions).toBe(false)
    expect(adapter.capabilities.threading).toBe(true)
  })

  it('exports the required optional methods (validateCredentials, fetchHistory, resolveContact)', () => {
    const adapter = getImapChannelAdapter()
    expect(typeof adapter.validateCredentials).toBe('function')
    expect(typeof adapter.fetchHistory).toBe('function')
    expect(typeof adapter.resolveContact).toBe('function')
    expect(adapter.refreshCredentials).toBeUndefined()
    expect(adapter.sendReaction).toBeUndefined()
    expect(adapter.removeReaction).toBeUndefined()
    expect(adapter.editMessage).toBeUndefined()
    expect(adapter.deleteMessage).toBeUndefined()
  })
})

describe('ImapChannelAdapter.sendMessage', () => {
  it('sends via SMTP and best-effort appends to Sent', async () => {
    const sendCalls: Array<Record<string, unknown>> = []
    const appendCalls: Array<{ raw: Buffer }> = []
    const smtp: SmtpClient = {
      verify: async () => undefined,
      send: async (_options, message) => {
        sendCalls.push(message as unknown as Record<string, unknown>)
        return { messageId: '<outbound@example.com>', raw: Buffer.from('RAW'), response: '250 OK' }
      },
    }
    const imap: ImapClient = {
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({}),
      fetchUidRange: async () => [],
      appendSent: async (_options, raw) => {
        appendCalls.push({ raw })
      },
    }
    setSmtpClient(smtp)
    setImapClient(imap)

    const adapter = getImapChannelAdapter()
    const result = await adapter.sendMessage({
      content: { html: '<p>Hi</p>', bodyFormat: 'html' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { subject: 'Hi', to: ['bob@example.com'], inReplyTo: '<thread@example.com>' },
    })
    expect(result.status).toBe('sent')
    expect(result.externalMessageId).toBe('<outbound@example.com>')
    expect(sendCalls).toHaveLength(1)
    expect(sendCalls[0].to).toEqual(['bob@example.com'])
    expect(sendCalls[0].subject).toBe('Hi')
    expect(sendCalls[0].inReplyTo).toBe('<thread@example.com>')
    expect(appendCalls).toHaveLength(1)
  })

  it('returns failed when no recipients are provided', async () => {
    setSmtpClient({ verify: async () => undefined, send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }) })
    setImapClient({ connectAndValidate: async () => ({ capabilities: [] }), selectInbox: async () => ({}), fetchUidRange: async () => [], appendSent: async () => undefined })
    const adapter = getImapChannelAdapter()
    const result = await adapter.sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: {},
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/at least one recipient/i)
  })

  it.each([
    ['cc', { cc: ['copy@example.com'] }],
    ['bcc', { bcc: ['hidden@example.com'] }],
  ])('sends a retry that owes only a %s recipient, keeping header roles', async (_role, copies) => {
    const sendCalls: Array<Record<string, unknown>> = []
    setSmtpClient({
      verify: async () => undefined,
      send: async (_options, message) => {
        sendCalls.push(message as unknown as Record<string, unknown>)
        return { messageId: '<retry@example.com>', raw: Buffer.alloc(0) }
      },
    })
    setImapClient({ connectAndValidate: async () => ({ capabilities: [] }), selectInbox: async () => ({}), fetchUidRange: async () => [], appendSent: async () => undefined })

    const result = await getImapChannelAdapter().sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { subject: 'Hi', to: [], ...copies },
    })

    expect(result.status).toBe('sent')
    expect(sendCalls).toHaveLength(1)
    expect(sendCalls[0].to).toEqual([])
    expect(sendCalls[0].cc).toEqual(copies.cc ?? [])
    expect(sendCalls[0].bcc).toEqual(copies.bcc ?? [])
  })

  it('reports a partial rejection with the accepted/rejected split', async () => {
    setSmtpClient({
      verify: async () => undefined,
      send: async () => ({
        messageId: '<out@example.com>',
        raw: Buffer.alloc(0),
        response: '250 OK',
        accepted: ['bob@example.com'],
        rejected: ['ghost@example.com'],
      }),
    })
    setImapClient({ connectAndValidate: async () => ({ capabilities: [] }), selectInbox: async () => ({}), fetchUidRange: async () => [], appendSent: async () => undefined })
    const result = await getImapChannelAdapter().sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { to: ['bob@example.com', 'ghost@example.com'] },
    })
    expect(result.status).toBe('failed')
    expect(result.externalMessageId).toBe('<out@example.com>')
    expect(result.error).toBe('SMTP_SEND_PARTIALLY_REJECTED: relay rejected 1 of 2 recipients')
    expect(result.metadata).toEqual({ response: '250 OK', accepted: ['bob@example.com'], rejected: ['ghost@example.com'] })
  })

  it('carries the temporarily refused recipients so the hub can retry them', async () => {
    setSmtpClient({
      verify: async () => undefined,
      send: async () => ({
        messageId: '<out@example.com>',
        raw: Buffer.alloc(0),
        response: '250 OK',
        accepted: ['bob@example.com'],
        rejected: ['busy@example.com'],
        rejectedTransient: ['busy@example.com'],
      }),
    })
    setImapClient({ connectAndValidate: async () => ({ capabilities: [] }), selectInbox: async () => ({}), fetchUidRange: async () => [], appendSent: async () => undefined })
    const result = await getImapChannelAdapter().sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { to: ['bob@example.com', 'busy@example.com'] },
    })
    expect(result.metadata).toMatchObject({ rejected: ['busy@example.com'], rejectedTransient: ['busy@example.com'] })
  })

  it('keeps individual refusal codes when the relay accepts nobody', async () => {
    const to = ['busy@example.com', 'ghost@example.com']
    setSmtpClient({
      verify: async () => undefined,
      send: async () => {
        throw Object.assign(new Error('All recipients were rejected'), {
          code: 'EENVELOPE',
          rejected: to,
          rejectedErrors: [{ recipient: to[0], responseCode: 450 }, { recipient: to[1], responseCode: 550 }],
        })
      },
    })
    await expect(getImapChannelAdapter().sendMessage({
      content: { text: 'hi', bodyFormat: 'text' }, credentials,
      scope: { tenantId: 't', organizationId: 'o' }, metadata: { to },
    })).resolves.toMatchObject({
      status: 'failed', transient: false, metadata: { accepted: [], rejected: to, rejectedTransient: [to[0]] },
    })
  })

  it('reads temporary (4xx) refusals from nodemailer rejectedErrors', () => {
    expect(toTransientRejections([
      { recipient: 'busy@example.com', responseCode: 450 },
      { recipient: 'ghost@example.com', responseCode: 550 },
      { recipient: 'odd@example.com' },
    ])).toEqual(['busy@example.com'])
    expect(toTransientRejections([{ recipient: 'ghost@example.com', responseCode: 550 }])).toBeUndefined()
    expect(toTransientRejections(undefined)).toBeUndefined()
  })

  it('swallows IMAP append failures without failing the send', async () => {
    setSmtpClient({
      verify: async () => undefined,
      send: async () => ({ messageId: '<out@example.com>', raw: Buffer.from('RAW') }),
    })
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({}),
      fetchUidRange: async () => [],
      appendSent: async () => {
        throw new Error('NO such folder')
      },
    })
    const adapter = getImapChannelAdapter()
    const result = await adapter.sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { to: ['bob@example.com'] },
    })
    expect(result.status).toBe('sent')
  })

  it('reports a send the server refused for some recipients as failed', async () => {
    const appendCalls: Buffer[] = []
    setSmtpClient({
      verify: async () => undefined,
      send: async () => ({
        messageId: '<partial@example.com>',
        raw: Buffer.from('RAW'),
        response: '250 2.0.0 Ok: queued',
        accepted: ['bob@example.com'],
        rejected: ['timeout@example.com'],
      }),
    })
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({}),
      fetchUidRange: async () => [],
      appendSent: async (_options, raw) => {
        appendCalls.push(raw)
      },
    })
    const adapter = getImapChannelAdapter()
    const result = await adapter.sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { to: ['bob@example.com', 'timeout@example.com'] },
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('SMTP_SEND_PARTIALLY_REJECTED: relay rejected 1 of 2 recipients')
    expect(result.externalMessageId).toBe('<partial@example.com>')
    expect(result.metadata).toEqual({
      response: '250 2.0.0 Ok: queued',
      accepted: ['bob@example.com'],
      rejected: ['timeout@example.com'],
    })
    expect(appendCalls).toHaveLength(1)
  })

  it('keeps reporting sent when the server rejected no recipients', async () => {
    setSmtpClient({
      verify: async () => undefined,
      send: async () => ({
        messageId: '<clean@example.com>',
        raw: Buffer.from('RAW'),
        response: '250 OK',
        accepted: ['bob@example.com'],
        rejected: [],
      }),
    })
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({}),
      fetchUidRange: async () => [],
      appendSent: async () => undefined,
    })
    const adapter = getImapChannelAdapter()
    const result = await adapter.sendMessage({
      content: { text: 'hi', bodyFormat: 'text' },
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      metadata: { to: ['bob@example.com'] },
    })
    expect(result.status).toBe('sent')
    expect(result.metadata).toEqual({ response: '250 OK' })
  })
})

describe('ImapChannelAdapter.fetchHistory', () => {
  // Spec B § Bounded, cursor-driven IMAP inbound.
  //
  // The "30-min wall-clock window" approach was replaced with zero-history
  // bootstrap + incremental UID FETCH. UIDVALIDITY mismatch now triggers a
  // bootstrap (zero messages, cursor persisted) rather than a 1:* full
  // resync — that path uses the explicit `/import-history` endpoint.

  it('bootstrap: no prior cursor → persists UIDVALIDITY + UIDNEXT, fetches zero messages', async () => {
    const fetchCalls: string[] = []
    const imap: ImapClient = {
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 1, uidNext: 60 }),
      fetchUidRange: async (_options, range) => {
        fetchCalls.push(range)
        return []
      },
      appendSent: async () => undefined,
    }
    setImapClient(imap)
    setSmtpClient({ verify: async () => undefined, send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }) })
    const adapter = getImapChannelAdapter()
    const page = await adapter.fetchHistory!({
      conversationId: 'INBOX',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
    } as Parameters<NonNullable<ReturnType<typeof getImapChannelAdapter>['fetchHistory']>>[0])
    expect(fetchCalls).toEqual([]) // ZERO fetches on bootstrap — by design
    expect(page.messages).toHaveLength(0)
    expect(page.hasMore).toBe(false)
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8'))
    expect(decoded.uidValidity).toBe(1)
    expect(decoded.uidNext).toBe(60)
  })

  it('UIDVALIDITY mismatch: discards cursor and re-bootstraps (no full resync)', async () => {
    const fetchCalls: string[] = []
    const imap: ImapClient = {
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 999, uidNext: 50 }),
      fetchUidRange: async (_options, range) => {
        fetchCalls.push(range)
        return []
      },
      appendSent: async () => undefined,
    }
    setImapClient(imap)
    setSmtpClient({ verify: async () => undefined, send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }) })
    const adapter = getImapChannelAdapter()
    const page = await adapter.fetchHistory!({
      conversationId: 'INBOX',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      ...({ channelState: { uidValidity: 1, uidNext: 40 } } as unknown as Record<string, unknown>),
    } as Parameters<NonNullable<ReturnType<typeof getImapChannelAdapter>['fetchHistory']>>[0])
    // UIDVALIDITY mismatch triggers bootstrap — no fetch.
    expect(fetchCalls).toEqual([])
    expect(page.messages).toHaveLength(0)
    expect(page.hasMore).toBe(false)
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8'))
    expect(decoded.uidValidity).toBe(999)
    expect(decoded.uidNext).toBe(50)
  })

  it('fetches incremental UID range from the stored cursor', async () => {
    const fetchCalls: string[] = []
    const imap: ImapClient = {
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 1, uidNext: 60 }),
      fetchUidRange: async (_options, range) => {
        fetchCalls.push(range)
        return [
          { uid: 55, rawBody: buildSimpleMime('c@x', 'C'), internalDate: new Date('2026-05-03T00:00:00Z') },
        ]
      },
      appendSent: async () => undefined,
    }
    setImapClient(imap)
    setSmtpClient({ verify: async () => undefined, send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }) })
    const adapter = getImapChannelAdapter()
    const page = await adapter.fetchHistory!({
      conversationId: 'INBOX',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      ...({ channelState: { uidValidity: 1, uidNext: 50 } } as unknown as Record<string, unknown>),
    } as Parameters<NonNullable<ReturnType<typeof getImapChannelAdapter>['fetchHistory']>>[0])
    expect(fetchCalls).toEqual(['50:*'])
    expect(page.messages).toHaveLength(1)
    expect(page.hasMore).toBe(false)
    // Regression (inbound-skip bug): on drain, the cursor must anchor to the
    // highest FETCHED uid + 1 (55 + 1 = 56), NOT the server's UIDNEXT (60).
    // Jumping to serverUidNext steps over INBOX messages that sit at a UID
    // below it (Gmail UID gaps from labels/threads), permanently dropping them.
    const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8'))
    expect(decoded.uidNext).toBe(56)
  })

  it('signals hasMore=true when more UIDs remain than HARD_CAP', async () => {
    // Force HARD_CAP to a small value via env override so the test is bounded.
    const originalCap = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '2'
    try {
      const fetchCalls: string[] = []
      const imap: ImapClient = {
        connectAndValidate: async () => ({ capabilities: [] }),
        selectInbox: async () => ({ uidValidity: 1, uidNext: 100 }),
        fetchUidRange: async (_options, range) => {
          fetchCalls.push(range)
          // Return 3 messages (HARD_CAP+1) so the probe detects "more remain".
          return [
            { uid: 50, rawBody: buildSimpleMime('a@x', 'A'), internalDate: new Date() },
            { uid: 51, rawBody: buildSimpleMime('b@x', 'B'), internalDate: new Date() },
            { uid: 52, rawBody: buildSimpleMime('c@x', 'C'), internalDate: new Date() },
          ]
        },
        appendSent: async () => undefined,
      }
      setImapClient(imap)
      setSmtpClient({ verify: async () => undefined, send: async () => ({ messageId: 'x', raw: Buffer.alloc(0) }) })
      const adapter = getImapChannelAdapter()
      const page = await adapter.fetchHistory!({
        conversationId: 'INBOX',
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        ...({ channelState: { uidValidity: 1, uidNext: 50 } } as unknown as Record<string, unknown>),
      } as Parameters<NonNullable<ReturnType<typeof getImapChannelAdapter>['fetchHistory']>>[0])
      expect(page.messages).toHaveLength(2) // capped at HARD_CAP
      expect(page.hasMore).toBe(true)
      const decoded = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8'))
      // Cursor advances PAST the last fetched UID (so next poll picks up
      // from highest+1), not all the way to server uidNext.
      expect(decoded.uidNext).toBe(52)
    } finally {
      if (originalCap === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = originalCap
    }
  })
})

describe('ImapChannelAdapter.importHistory', () => {
  // Spec B § Phase B6 — operator-triggered backlog import. Distinct from
  // fetchHistory's zero-history bootstrap: this reaches backward in time and
  // pulls messages matching SEARCH SINCE + optional FROM list.

  function makeImap(args: {
    onSearch: (criteria: { fromAddresses?: string[]; sinceDate?: Date }) => number[]
    onFetch: (range: string) => Array<{ uid: number; rawBody: Buffer; internalDate?: Date }>
  }): ImapClient {
    return {
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 1, uidNext: 100 }),
      fetchUidRange: async (_options, range) => args.onFetch(range),
      searchUidsByFromAndSince: async (_options, criteria) => args.onSearch(criteria),
      appendSent: async () => undefined,
    } as ImapClient
  }

  it('queries SEARCH SINCE only when no contactEmails provided, then fetches the page', async () => {
    const searchCalls: Array<{ fromAddresses?: string[]; sinceDate?: Date }> = []
    const fetchCalls: string[] = []
    setImapClient(makeImap({
      onSearch: (c) => {
        searchCalls.push(c)
        return [101, 102, 103]
      },
      onFetch: (range) => {
        fetchCalls.push(range)
        return [
          { uid: 103, rawBody: buildSimpleMime('a@x', 'A') },
          { uid: 102, rawBody: buildSimpleMime('b@x', 'B') },
          { uid: 101, rawBody: buildSimpleMime('c@x', 'C') },
        ]
      },
    }))
    const adapter = getImapChannelAdapter()
    const page = await adapter.importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 14,
    })
    expect(searchCalls).toHaveLength(1)
    expect(searchCalls[0].fromAddresses).toBeUndefined()
    expect(searchCalls[0].sinceDate).toBeInstanceOf(Date)
    expect(fetchCalls[0]).toBe('103,102,101') // newest UIDs first
    expect(page.messages).toHaveLength(3)
    expect(page.hasMore).toBe(false)
    expect(page.totalCandidates).toBe(3)
    expect(page.nextCursor).toBeUndefined()
  })

  it('chunks contactEmails to ≤30 per SEARCH and unions results', async () => {
    const searchCalls: Array<{ fromAddresses?: string[]; sinceDate?: Date }> = []
    setImapClient(makeImap({
      onSearch: (c) => {
        searchCalls.push(c)
        return (c.fromAddresses ?? []).map((_addr, i) => 1000 + searchCalls.length * 100 + i)
      },
      onFetch: () => [],
    }))
    const senders = Array.from({ length: 65 }, (_v, i) => `s${i}@example.com`)
    const adapter = getImapChannelAdapter()
    const page = await adapter.importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 30,
      contactEmails: senders,
    })
    expect(searchCalls).toHaveLength(3) // ceil(65/30) = 3 chunks
    expect(searchCalls.every((c) => (c.fromAddresses ?? []).length <= 30)).toBe(true)
    // Union of UIDs returned across chunks: 30 + 30 + 5 = 65
    expect(page.totalCandidates).toBe(65)
  })

  it('paginates: PAGE_SIZE-bounded batches with cursor resumption', async () => {
    const originalCap = process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
    process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = '2'
    try {
      const fetchCalls: string[] = []
      setImapClient(makeImap({
        onSearch: () => [10, 20, 30, 40, 50],
        onFetch: (range) => {
          fetchCalls.push(range)
          return range.split(',').map((u) => ({ uid: Number(u), rawBody: buildSimpleMime(`m${u}@x`, 'X') }))
        },
      }))
      const adapter = getImapChannelAdapter()
      const page1 = await adapter.importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
      })
      expect(page1.messages).toHaveLength(2)
      expect(page1.hasMore).toBe(true)
      expect(page1.nextCursor).toBeTruthy()
      expect(fetchCalls[0]).toBe('50,40') // newest first, capped at 2

      const page2 = await adapter.importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
        cursor: page1.nextCursor,
      })
      expect(page2.messages).toHaveLength(2)
      expect(page2.hasMore).toBe(true)
      expect(fetchCalls[1]).toBe('30,20')

      const page3 = await adapter.importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
        cursor: page2.nextCursor,
      })
      expect(page3.messages).toHaveLength(1)
      expect(page3.hasMore).toBe(false)
      expect(fetchCalls[2]).toBe('10')
    } finally {
      if (originalCap === undefined) delete process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL
      else process.env.OM_CHANNEL_IMAP_HARD_CAP_PER_POLL = originalCap
    }
  })

  it('respects maxMessages cap', async () => {
    setImapClient(makeImap({
      onSearch: () => Array.from({ length: 50 }, (_v, i) => i + 1),
      onFetch: () => [],
    }))
    const adapter = getImapChannelAdapter()
    const page = await adapter.importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 30,
      maxMessages: 10,
    })
    expect(page.totalCandidates).toBe(10)
  })

  it('clamps sinceDays to [1, 365]', async () => {
    const sinceDates: Date[] = []
    setImapClient(makeImap({
      onSearch: (c) => {
        if (c.sinceDate) sinceDates.push(c.sinceDate)
        return []
      },
      onFetch: () => [],
    }))
    const adapter = getImapChannelAdapter()
    await adapter.importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 9999,
    })
    await adapter.importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 0,
    })
    expect(sinceDates).toHaveLength(2)
    const now = Date.now()
    const ms365 = 365 * 24 * 60 * 60 * 1000
    const ms1 = 1 * 24 * 60 * 60 * 1000
    expect(now - sinceDates[0].getTime()).toBeGreaterThan(ms365 - 5000)
    expect(now - sinceDates[0].getTime()).toBeLessThan(ms365 + 5000)
    expect(now - sinceDates[1].getTime()).toBeGreaterThan(ms1 - 5000)
    expect(now - sinceDates[1].getTime()).toBeLessThan(ms1 + 5000)
  })
})

describe('ImapChannelAdapter.verifyWebhook + getStatus', () => {
  it('verifyWebhook returns a non-message event since IMAP has no webhook', async () => {
    const adapter = getImapChannelAdapter()
    const event = await adapter.verifyWebhook({
      rawBody: '',
      headers: {},
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
    })
    expect(event.eventType).toBe('other')
  })

  it('getStatus returns sent as best-effort placeholder', async () => {
    const adapter = getImapChannelAdapter()
    const status = await adapter.getStatus({
      externalMessageId: 'x',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
    })
    expect(status.status).toBe('sent')
  })
})

describe('ImapChannelAdapter.resolveContact', () => {
  it('returns an email-only hint for email-shaped identifiers', async () => {
    const adapter = getImapChannelAdapter()
    const hint = await adapter.resolveContact!({
      senderIdentifier: 'alice@example.com',
      senderDisplayName: 'Alice',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
    })
    expect(hint).toEqual({ email: 'alice@example.com', displayName: 'Alice' })
  })

  it('returns null when sender is not email-shaped', async () => {
    const adapter = getImapChannelAdapter()
    const hint = await adapter.resolveContact!({
      senderIdentifier: 'no-at-sign',
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
    })
    expect(hint).toBeNull()
  })
})

function buildPoisonImagePartsMime(partCount = 1100): Buffer {
  const lines: string[] = [
    'Message-ID: <poison-14650@example.com>',
    'From: attacker@example.com',
    'To: alice@example.com',
    'Subject: Poison parts',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"',
    '',
  ]
  for (let index = 0; index < partCount; index += 1) {
    lines.push('--b', 'Content-Type: image/png', `Content-ID: <i${index}@example.com>`, '', 'x')
  }
  lines.push('--b--', '')
  return Buffer.from(lines.join('\r\n'), 'utf-8')
}

describe('ImapChannelAdapter permanent MIME parse failure recovery (#14650)', () => {
  afterEach(() => {
    delete process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS
    delete process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS
  })

  it('skips a hanging 1,100 image/png email at UID 10, returns UID 11, reports failedMessages, and advances uidNext to 12', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    const poison = buildPoisonImagePartsMime()
    const normal = buildSimpleMime('normal-11@example.com', 'Normal body')
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 42, uidNext: 12 }),
      fetchUidRange: async () => [
        { uid: 10, rawBody: poison },
        { uid: 11, rawBody: normal },
      ],
      searchUidsByFromAndSince: async () => [],
      appendSent: async () => undefined,
    })

    const page = await getImapChannelAdapter().fetchHistory!({
      conversationId: 'alice@example.com',
      credentials,
      channelState: { uidValidity: 42, uidNext: 10 },
      scope: { tenantId: 't', organizationId: 'o' },
    })

    expect(page.messages).toHaveLength(1)
    expect(page.messages[0].externalMessageId).toBe('normal-11@example.com')
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0]).toMatchObject({
      externalUid: '10',
      errorClass: 'MimeParseError',
    })
    const nextState = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8')) as {
      uidValidity: number
      uidNext: number
    }
    expect(nextState.uidValidity).toBe(42)
    expect(nextState.uidNext).toBe(12)
  })

  it('advances uidNext past a lone hanging email at UID 10 so the mailbox does not stall', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 42, uidNext: 11 }),
      fetchUidRange: async () => [{ uid: 10, rawBody: buildPoisonImagePartsMime() }],
      searchUidsByFromAndSince: async () => [],
      appendSent: async () => undefined,
    })

    const page = await getImapChannelAdapter().fetchHistory!({
      conversationId: 'alice@example.com',
      credentials,
      channelState: { uidValidity: 42, uidNext: 10 },
      scope: { tenantId: 't', organizationId: 'o' },
    })

    expect(page.messages).toEqual([])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0].externalUid).toBe('10')
    const nextState = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8')) as { uidNext: number }
    expect(nextState.uidNext).toBe(11)
  })

  it('skips a poison email in selected inboundSources mailboxes and advances that folder cursor', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    const poison = buildPoisonImagePartsMime()
    const normal = buildSimpleMime('offers-11@example.com', 'Offers body')
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 42, uidNext: 12 }),
      statusMailboxes: async () => [{ path: 'Offers', state: { uidValidity: 7, uidNext: 12 } }],
      fetchUidRange: async () => [
        { uid: 10, rawBody: poison },
        { uid: 11, rawBody: normal },
      ],
      searchUidsByFromAndSince: async () => [],
      appendSent: async () => undefined,
    })

    const page = await getImapChannelAdapter().fetchHistory!({
      conversationId: 'alice@example.com',
      credentials,
      channelState: { folders: { Offers: { uidValidity: 7, uidNext: 10 } } },
      inboundSources: ['Offers'],
      scope: { tenantId: 't', organizationId: 'o' },
    })

    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['offers-11@example.com'])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0]).toMatchObject({
      externalUid: '10',
      errorClass: 'MimeParseError',
      channelMetadata: { uid: 10, mailbox: 'Offers' },
    })
    const nextState = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8')) as {
      folders?: Record<string, { uidNext: number }>
    }
    expect(nextState.folders?.Offers?.uidNext).toBe(12)
  })

  it('skips a hanging email during importHistory and still imports the normal message', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 42, uidNext: 12 }),
      searchUidsByFromAndSince: async () => [10, 11],
      fetchUidRange: async () => [
        { uid: 11, rawBody: buildSimpleMime('normal-import@example.com', 'Normal import') },
        { uid: 10, rawBody: buildPoisonImagePartsMime() },
      ],
      appendSent: async () => undefined,
    })

    const page = await getImapChannelAdapter().importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 30,
    })

    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['normal-import@example.com'])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0].externalUid).toBe('10')
    expect(page.hasMore).toBe(false)
  })

  it('skips a poison email during selected-mailbox importHistory and returns the normal message', async () => {
    process.env.OM_CHANNEL_MIME_PARSE_TIMEOUT_MS = '250'
    setImapClient({
      connectAndValidate: async () => ({ capabilities: [] }),
      selectInbox: async () => ({ uidValidity: 42, uidNext: 12 }),
      statusMailboxes: async () => [{ path: 'Offers', state: { uidValidity: 7, uidNext: 12 } }],
      searchUidsByFromAndSince: async () => [10, 11],
      fetchUidRange: async () => [
        { uid: 11, rawBody: buildSimpleMime('offers-import@example.com', 'Offers import') },
        { uid: 10, rawBody: buildPoisonImagePartsMime() },
      ],
      appendSent: async () => undefined,
    })

    const page = await getImapChannelAdapter().importHistory!({
      credentials,
      scope: { tenantId: 't', organizationId: 'o' },
      sinceDays: 30,
      inboundSources: ['Offers'],
    })

    expect(page.messages.map((m) => m.externalMessageId)).toEqual(['offers-import@example.com'])
    expect(page.failedMessages).toHaveLength(1)
    expect(page.failedMessages![0]).toMatchObject({
      externalUid: '10',
      channelMetadata: { uid: 10, mailbox: 'Offers' },
    })
  })

  it('sorts out-of-order UIDs and yields cleanly on page parse budget exhaustion without skipping lower UIDs', async () => {
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '10'
    let now = 1_000_000
    let tick = 0
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1
      // First call creates budget (t=0); second call (after UID 12 parsed) advances past 10ms budget.
      return tick >= 2 ? now + 25 : now
    })
    try {
      const allFetched = [
        { uid: 15, rawBody: buildSimpleMime('uid-15@example.com', 'Later UID') },
        { uid: 12, rawBody: buildSimpleMime('uid-12@example.com', 'Earlier UID') },
      ]
      setImapClient({
        connectAndValidate: async () => ({ capabilities: [] }),
        selectInbox: async () => ({ uidValidity: 42, uidNext: 16 }),
        fetchUidRange: async (_conn, range) => {
          const fromUid = Number.parseInt(range.split(':')[0], 10)
          return allFetched.filter((item) => item.uid >= fromUid)
        },
        searchUidsByFromAndSince: async () => [],
        appendSent: async () => undefined,
      })

      const first = await getImapChannelAdapter().fetchHistory!({
        conversationId: 'alice@example.com',
        credentials,
        channelState: { uidValidity: 42, uidNext: 12 },
        scope: { tenantId: 't', organizationId: 'o' },
      })
      expect(first.messages.map((m) => m.externalMessageId)).toEqual(['uid-12@example.com'])
      expect(first.hasMore).toBe(true)
      const firstCursor = JSON.parse(Buffer.from(first.nextCursor!, 'base64').toString('utf-8')) as {
        uidValidity: number
        uidNext: number
      }
      expect(firstCursor.uidNext).toBe(13)

      // Reset clock for second tick — completes UID 15 without re-fetching UID 12.
      now = 2_000_000
      tick = 0
      const second = await getImapChannelAdapter().fetchHistory!({
        conversationId: 'alice@example.com',
        credentials,
        channelState: firstCursor,
        scope: { tenantId: 't', organizationId: 'o' },
      })
      expect(second.messages.map((m) => m.externalMessageId)).toEqual(['uid-15@example.com'])
      expect(second.hasMore).toBe(false)
      const secondCursor = JSON.parse(Buffer.from(second.nextCursor!, 'base64').toString('utf-8')) as { uidNext: number }
      expect(secondCursor.uidNext).toBe(16)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('yields mid-page in fetchHistoryFromSources when page parse budget expires and preserves folder cursors', async () => {
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '10'
    let tick = 0
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1
      return tick >= 2 ? 1_000_025 : 1_000_000
    })
    try {
      setImapClient({
        connectAndValidate: async () => ({ capabilities: [] }),
        selectInbox: async () => ({ uidValidity: 42, uidNext: 20 }),
        statusMailboxes: async () => [{ path: 'Offers', state: { uidValidity: 7, uidNext: 16 } }],
        fetchUidRange: async () => [
          { uid: 15, rawBody: buildSimpleMime('offers-15@example.com', 'Offers 15') },
          { uid: 12, rawBody: buildSimpleMime('offers-12@example.com', 'Offers 12') },
        ],
        searchUidsByFromAndSince: async () => [],
        appendSent: async () => undefined,
      })

      const page = await getImapChannelAdapter().fetchHistory!({
        conversationId: 'alice@example.com',
        credentials,
        channelState: { folders: { Offers: { uidValidity: 7, uidNext: 12 } } },
        inboundSources: ['Offers'],
        scope: { tenantId: 't', organizationId: 'o' },
      })
      expect(page.messages.map((m) => m.externalMessageId)).toEqual(['offers-12@example.com'])
      expect(page.hasMore).toBe(true)
      const nextState = JSON.parse(Buffer.from(page.nextCursor!, 'base64').toString('utf-8')) as {
        folders?: Record<string, { uidNext: number }>
      }
      expect(nextState.folders?.Offers?.uidNext).toBe(13)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('yields mid-page in importHistory when page parse budget expires and resumes deferred UIDs on the next call', async () => {
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '10'
    let now = 1_000_000
    let tick = 0
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1
      return tick >= 3 ? now + 25 : now
    })
    const allByUid = new Map<number, Buffer>([
      [12, buildSimpleMime('imp-12@example.com', 'Import 12')],
      [11, buildSimpleMime('imp-11@example.com', 'Import 11')],
      [10, buildSimpleMime('imp-10@example.com', 'Import 10')],
    ])
    try {
      setImapClient({
        connectAndValidate: async () => ({ capabilities: [] }),
        selectInbox: async () => ({ uidValidity: 42, uidNext: 20 }),
        searchUidsByFromAndSince: async () => [10, 11, 12],
        fetchUidRange: async (_conn, range) =>
          range.split(',').map((token) => {
            const uid = Number.parseInt(token, 10)
            return { uid, rawBody: allByUid.get(uid)! }
          }),
        appendSent: async () => undefined,
      })

      const first = await getImapChannelAdapter().importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
      })
      expect(first.messages.map((m) => m.externalMessageId)).toEqual(['imp-12@example.com'])
      expect(first.hasMore).toBe(true)
      expect(first.nextCursor).toBeDefined()

      // Resume with fresh budget: imports remaining UIDs 11 and 10 cleanly.
      now = 2_000_000
      tick = -100
      const second = await getImapChannelAdapter().importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
        cursor: first.nextCursor,
      })
      expect(second.messages.map((m) => m.externalMessageId)).toEqual(['imp-11@example.com', 'imp-10@example.com'])
      expect(second.hasMore).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('yields mid-page in selected-mailbox importHistory when page parse budget expires and resumes deferred UIDs', async () => {
    process.env.OM_CHANNEL_PAGE_PARSE_BUDGET_MS = '10'
    let now = 1_000_000
    let tick = 0
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 1
      return tick >= 3 ? now + 25 : now
    })
    const allByUid = new Map<number, Buffer>([
      [22, buildSimpleMime('offers-imp-22@example.com', 'Offers 22')],
      [21, buildSimpleMime('offers-imp-21@example.com', 'Offers 21')],
    ])
    try {
      setImapClient({
        connectAndValidate: async () => ({ capabilities: [] }),
        selectInbox: async () => ({ uidValidity: 42, uidNext: 30 }),
        statusMailboxes: async () => [{ path: 'Offers', state: { uidValidity: 7, uidNext: 30 } }],
        searchUidsByFromAndSince: async () => [21, 22],
        fetchUidRange: async (_conn, range) =>
          range.split(',').map((token) => {
            const uid = Number.parseInt(token, 10)
            return { uid, rawBody: allByUid.get(uid)! }
          }),
        appendSent: async () => undefined,
      })

      const first = await getImapChannelAdapter().importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
        inboundSources: ['Offers'],
      })
      expect(first.messages.map((m) => m.externalMessageId)).toEqual(['offers-imp-22@example.com'])
      expect(first.hasMore).toBe(true)
      expect(first.nextCursor).toBeDefined()

      now = 2_000_000
      tick = -100
      const second = await getImapChannelAdapter().importHistory!({
        credentials,
        scope: { tenantId: 't', organizationId: 'o' },
        sinceDays: 30,
        inboundSources: ['Offers'],
        cursor: first.nextCursor,
      })
      expect(second.messages.map((m) => m.externalMessageId)).toEqual(['offers-imp-21@example.com'])
      expect(second.hasMore).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })
})
