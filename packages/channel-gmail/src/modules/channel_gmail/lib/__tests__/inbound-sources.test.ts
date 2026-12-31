const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

import {
  encodeBase64Url,
  GmailApiError,
  setGmailApiClient,
  type GmailApiClient,
  type GmailHistoryListInput,
  type GmailMessagesListInput,
  type GmailWatchInput,
} from '../gmail-client'
import { getGmailChannelAdapter } from '../adapter'
import { acceptsGmailMessage, buildGmailInboundSourceOptions, configuredGmailSources } from '../inbound-sources'
import { decodeCursor } from '@open-mercato/core/modules/communication_channels/lib/email-mime'

const credentials = { accessToken: 'access', email: 'alice@gmail.com' }
const scope = { tenantId: 't', organizationId: 'o' }

function raw(messageId: string): string {
  return encodeBase64Url(
    Buffer.from(
      [
        `Message-ID: <${messageId}>`,
        'From: supplier@wholesale.example',
        'To: alice@gmail.com',
        'Subject: Offer',
        'Date: Wed, 21 May 2026 10:00:00 +0000',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Body',
      ].join('\r\n'),
      'utf-8',
    ),
  )
}

type MessageFixture = { labelIds: string[] }

function fakeApi(options: {
  messages?: Record<string, MessageFixture>
  history?: Array<Record<string, unknown>>
  labels?: Array<{ id: string; name: string; type?: string }>
  lists?: Record<string, Array<{ messages: Array<{ id: string; threadId: string }>; nextPageToken?: string }>>
  labelsError?: boolean
  historyError?: GmailApiError
  getErrors?: string[]
}) {
  const historyCalls: GmailHistoryListInput[] = []
  const listCalls: GmailMessagesListInput[] = []
  const watchCalls: GmailWatchInput[] = []
  const getCalls: string[] = []
  const listPages = new Map<string, number>()
  const api: GmailApiClient = {
    listHistory: async (_auth, input) => {
      historyCalls.push(input)
      if (options.historyError) throw options.historyError
      return { historyId: '500', history: options.history as never }
    },
    listMessages: async (_auth, input) => {
      listCalls.push(input)
      const key = `${(input.labelIds ?? []).join('+')}|${input.query ?? ''}`
      const pages = options.lists?.[key] ?? []
      const index = input.pageToken ? Number(input.pageToken.replace('p', '')) : 0
      listPages.set(key, index)
      return pages[index] ?? {}
    },
    getMessageRaw: async (_auth, id) => {
      getCalls.push(id)
      if (options.getErrors?.includes(id)) throw new GmailApiError('boom', 500, 'boom')
      const fixture = options.messages?.[id]
      if (!fixture) throw new GmailApiError('gone', 404, 'gone')
      return { id, threadId: `t-${id}`, labelIds: fixture.labelIds, raw: raw(`${id}@mail.gmail.com`), internalDate: '1764400000000' }
    },
    sendRawMessage: async () => ({ id: 'x', threadId: 'x' }),
    getProfile: async () => ({ emailAddress: 'alice@gmail.com', historyId: '900' }),
    trashMessage: async () => undefined,
    watchInbox: async (_auth, input) => {
      watchCalls.push(input)
      return { historyId: '777', expiration: String(Date.now() + 1000) }
    },
    stopWatch: async () => undefined,
    listLabels: async () => {
      if (options.labelsError) throw new Error('labels down')
      return { labels: (options.labels ?? [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_1', name: 'Offers', type: 'user' }]) as never }
    },
  }
  setGmailApiClient(api)
  return { historyCalls, listCalls, watchCalls, getCalls }
}

function state(nextCursor: string | undefined): Record<string, unknown> {
  const decoded = decodeCursor(nextCursor) as Record<string, unknown>
  delete decoded.lastSyncedAt
  return decoded
}

afterEach(() => {
  setGmailApiClient(null)
  mockReportError.mockClear()
})

describe('Gmail default path stays unchanged', () => {
  it.each([[undefined], [null], [['INBOX']]])('lists INBOX history only for %p', async (inboundSources) => {
    const { historyCalls } = fakeApi({
      history: [{ id: '1', messagesAdded: [{ message: { id: 'm1', threadId: 't', labelIds: ['INBOX'] } }] }],
      messages: { m1: { labelIds: ['INBOX'] } },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' },
      ...(inboundSources === undefined ? {} : { inboundSources: inboundSources as string[] | null }),
    })
    expect(historyCalls).toEqual([{ startHistoryId: '100', pageToken: undefined }])
    expect(page.messages).toHaveLength(1)
    expect(state(page.nextCursor)).toEqual({ historyId: '500' })
    expect(page.sourceIssues).toBeUndefined()
  })

  it('watches INBOX with the legacy body for a default channel', async () => {
    const { watchCalls } = fakeApi({})
    await getGmailChannelAdapter().registerPush({
      channelId: 'c', credentials, scope, notificationUrl: '', providerConfig: { pubsubTopic: 'projects/p/topics/t' },
    })
    expect(watchCalls).toEqual([{ topicName: 'projects/p/topics/t', labelIds: ['INBOX'] }])
  })
})

describe('Gmail selected labels', () => {
  it('reads history across labels and keeps only messages that carry a selected label', async () => {
    const { historyCalls, getCalls } = fakeApi({
      history: [
        { id: '1', messagesAdded: [{ message: { id: 'doctor', threadId: 't1', labelIds: ['INBOX'] } }] },
        { id: '2', messagesAdded: [{ message: { id: 'offer', threadId: 't2', labelIds: ['INBOX', 'Label_1'] } }] },
        { id: '3', messagesAdded: [{ message: { id: 'nolabels', threadId: 't3' } }] },
        { id: '4', labelsAdded: [{ message: { id: 'moved', threadId: 't4' }, labelIds: ['Label_1'] }] },
        { id: '5', labelsAdded: [{ message: { id: 'starred', threadId: 't5' }, labelIds: ['STARRED'] }] },
      ],
      messages: {
        offer: { labelIds: ['INBOX', 'Label_1'] },
        nolabels: { labelIds: ['INBOX'] },
        moved: { labelIds: ['Label_1'] },
      },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(historyCalls).toEqual([
      { startHistoryId: '100', pageToken: undefined, labelId: null, historyTypes: ['messageAdded', 'labelAdded'] },
    ])
    expect(getCalls).toEqual(['offer', 'nolabels', 'moved'])
    expect(page.messages.map((message) => message.channelMetadata.gmailMessageId)).toEqual(['offer', 'moved'])
    expect(state(page.nextCursor)).toEqual({ historyId: '500' })
  })

  it('bounds the history pages read per tick with selected labels and keeps its place', async () => {
    const pages: Array<Record<string, unknown>> = Array.from({ length: 12 }, (_, index) => ({
      historyId: '500',
      history: [{ id: String(index), labelsAdded: [{ message: { id: `other-${index}`, threadId: 't' }, labelIds: ['CATEGORY_UPDATES'] }] }],
      nextPageToken: `h${index + 1}`,
    }))
    const calls: GmailHistoryListInput[] = []
    fakeApi({})
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({
      ...api,
      listHistory: async (_auth, input) => {
        calls.push(input)
        const index = input.pageToken ? Number(String(input.pageToken).slice(1)) : 0
        return pages[index] as never
      },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(calls).toHaveLength(10)
    expect(state(page.nextCursor)).toEqual({ historyId: '100', pendingHistoryPageToken: 'h10' })
    expect(page.hasMore).toBe(true)
  })

  it('skips the user’s own replies and drafts in a labelled conversation', async () => {
    fakeApi({
      history: [
        { id: '1', labelsAdded: [
          { message: { id: 'reply', threadId: 't' }, labelIds: ['Label_1'] },
          { message: { id: 'draft', threadId: 't' }, labelIds: ['Label_1'] },
          { message: { id: 'supplier', threadId: 't' }, labelIds: ['Label_1'] },
        ] },
      ],
      messages: {
        reply: { labelIds: ['SENT', 'Label_1'] },
        draft: { labelIds: ['DRAFT', 'Label_1'] },
        supplier: { labelIds: ['INBOX', 'Label_1'] },
      },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(page.messages.map((message) => message.channelMetadata.gmailMessageId)).toEqual(['supplier'])
  })

  it('skips a candidate whose fetched message carries no labels', async () => {
    fakeApi({
      history: [{ id: '1', labelsAdded: [{ message: { id: 'bare', threadId: 't' }, labelIds: ['Label_1'] }] }],
      messages: {},
    })
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({
      ...api,
      getMessageRaw: async (_auth, id) => ({ id, threadId: 't', raw: raw('bare@mail.gmail.com') }),
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(page.messages).toHaveLength(0)
  })

  it('decides on the fetched message labels, not the labels the history entry carried', async () => {
    fakeApi({
      history: [{ id: '1', messagesAdded: [{ message: { id: 'moved', threadId: 't', labelIds: ['Label_1'] } }] }],
      messages: {},
    })
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({
      ...api,
      getMessageRaw: async (_auth, id) => ({ id, threadId: 't', raw: raw('moved@mail.gmail.com') }),
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(page.messages).toHaveLength(0)
  })

  it('reports a deleted label and keeps reading the remaining ones', async () => {
    fakeApi({
      history: [{ id: '1', messagesAdded: [{ message: { id: 'offer', threadId: 't', labelIds: ['Label_1'] } }] }],
      messages: { offer: { labelIds: ['Label_1'] } },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1', 'Label_gone'],
    })
    expect(page.sourceIssues).toEqual([{ source: 'Label_gone', code: 'not_found' }])
    expect(page.messages).toHaveLength(1)
  })

  it('keeps the configured labels when labels.list fails', async () => {
    fakeApi({ labelsError: true, history: [], messages: {} })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: ['Label_1'],
    })
    expect(page.sourceIssues).toBeUndefined()
  })

  it('walks the selected labels one by one in the expired-history fallback', async () => {
    const { listCalls } = fakeApi({
      historyError: new GmailApiError('expired', 404, 'expired'),
      labels: [
        { id: 'INBOX', name: 'INBOX', type: 'system' },
        { id: 'Label_1', name: 'Offers', type: 'user' },
        { id: 'Label_2', name: 'Invoices', type: 'user' },
      ],
      lists: {
        'Label_1|': [{ messages: [{ id: 'o1', threadId: 't' }], nextPageToken: 'p1' }, { messages: [{ id: 'o2', threadId: 't' }] }],
        'Label_2|': [{ messages: [{ id: 'i1', threadId: 't' }] }],
      },
      messages: { o1: { labelIds: ['Label_1'] }, o2: { labelIds: ['Label_1'] }, i1: { labelIds: ['Label_2'] } },
    })
    const adapter = getGmailChannelAdapter()
    const sources = ['Label_1', 'Label_2']
    const first = await adapter.fetchHistory({ conversationId: 'c', credentials, scope, channelState: { historyId: '100' }, inboundSources: sources })
    expect(state(first.nextCursor)).toEqual({ pendingMessagesPageToken: 'p1', pendingMessagesHistoryIdSnapshot: '900', pendingMessagesLabelIndex: 0 })
    const second = await adapter.fetchHistory({ conversationId: 'c', credentials, scope, channelState: state(first.nextCursor), inboundSources: sources })
    expect(state(second.nextCursor)).toEqual({ pendingMessagesHistoryIdSnapshot: '900', pendingMessagesLabelIndex: 1 })
    expect(second.hasMore).toBe(true)
    const third = await adapter.fetchHistory({ conversationId: 'c', credentials, scope, channelState: state(second.nextCursor), inboundSources: sources })
    expect(state(third.nextCursor)).toEqual({ historyId: '900' })
    expect(third.hasMore).toBe(false)
    expect([first, second, third].flatMap((page) => page.messages.map((message) => message.channelMetadata.gmailMessageId))).toEqual(['o1', 'o2', 'i1'])
    expect(listCalls.map((call) => call.labelIds)).toEqual([['Label_1'], ['Label_1'], ['Label_2']])
  })

  it('keeps walking the configured order when a label is deleted mid-drain, dropping its page token', async () => {
    const { listCalls } = fakeApi({
      labels: [
        { id: 'INBOX', name: 'INBOX', type: 'system' },
        { id: 'Label_1', name: 'Offers', type: 'user' },
        { id: 'Label_3', name: 'Invoices', type: 'user' },
      ],
      lists: { 'Label_3|': [{ messages: [{ id: 'i1', threadId: 't' }] }] },
      messages: { i1: { labelIds: ['Label_3'] } },
    })
    const page = await getGmailChannelAdapter().fetchHistory({
      conversationId: 'c', credentials, scope,
      channelState: { pendingMessagesPageToken: 'p7', pendingMessagesHistoryIdSnapshot: '900', pendingMessagesLabelIndex: 1 },
      inboundSources: ['Label_1', 'Label_2', 'Label_3'],
    })
    expect(listCalls).toEqual([{ labelIds: ['Label_3'], maxResults: 50 }])
    expect(page.sourceIssues).toEqual([{ source: 'Label_2', code: 'not_found' }])
    expect(state(page.nextCursor)).toEqual({ historyId: '900' })
  })

  it('watches only the selected labels that still exist, and fails when none does', async () => {
    const { watchCalls } = fakeApi({})
    await getGmailChannelAdapter().registerPush({
      channelId: 'c', credentials, scope, notificationUrl: '', providerConfig: { pubsubTopic: 'projects/p/topics/t' },
      inboundSources: ['Label_1', 'Label_gone'],
    })
    expect(watchCalls).toEqual([{ topicName: 'projects/p/topics/t', labelIds: ['Label_1'], labelFilterBehavior: 'include' }])
    const failed = await getGmailChannelAdapter().registerPush({
      channelId: 'c', credentials, scope, notificationUrl: '', providerConfig: { pubsubTopic: 'projects/p/topics/t' },
      inboundSources: ['Label_gone'],
    })
    expect(failed.status).toBe('failed')
    expect(failed.error?.code).toBe('no_inbound_labels')
    expect(watchCalls).toHaveLength(1)
  })

  it('watches the selected labels with labelFilterBehavior', async () => {
    const { watchCalls } = fakeApi({})
    const registration = await getGmailChannelAdapter().registerPush({
      channelId: 'c', credentials, scope, notificationUrl: '', providerConfig: { pubsubTopic: 'projects/p/topics/t' },
      inboundSources: ['Label_1', 'INBOX'],
    })
    expect(watchCalls).toEqual([{ topicName: 'projects/p/topics/t', labelIds: ['Label_1', 'INBOX'], labelFilterBehavior: 'include' }])
    expect(registration.status).toBe('active')
  })

  it('applies the selected labels to push-triggered sync', async () => {
    const { historyCalls } = fakeApi({ history: [], messages: {} })
    await getGmailChannelAdapter().applyPushNotification({
      credentials, scope, channelState: { historyId: '100' }, notification: { historyId: '120' }, inboundSources: ['Label_1'],
    })
    expect(historyCalls[0]).toMatchObject({ labelId: null, historyTypes: ['messageAdded', 'labelAdded'] })
  })

  it('imports history per selected label and skips outbound copies', async () => {
    const { listCalls } = fakeApi({
      lists: {},
      messages: { a: { labelIds: ['Label_1'] }, s: { labelIds: ['SENT', 'Label_1'] }, b: { labelIds: ['INBOX'] } },
    })
    const listMessages = jest.fn(async (_auth: unknown, input: GmailMessagesListInput) => {
      listCalls.push(input)
      if (input.labelIds?.[0] === 'Label_1') return { messages: [{ id: 'a', threadId: 't' }, { id: 's', threadId: 't' }] }
      if (input.labelIds?.[0] === 'INBOX') return { messages: [{ id: 'b', threadId: 't' }, { id: 'a', threadId: 't' }] }
      return {}
    })
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({ ...api, listMessages })
    const page = await getGmailChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1', 'INBOX'] })
    expect(listMessages.mock.calls.map((call) => call[1].labelIds)).toEqual([['Label_1'], ['INBOX']])
    expect(page.messages.map((message) => message.channelMetadata.gmailMessageId).sort()).toEqual(['a', 'b'])
    expect(page.hasMore).toBe(false)
  })

  it('skips a label deleted during history import and keeps importing the next one', async () => {
    const labels = [
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'Label_1', name: 'Offers', type: 'user' },
      { id: 'Label_2', name: 'Invoices', type: 'user' },
    ]
    fakeApi({ labels, messages: { a: { labelIds: ['Label_1'] }, b: { labelIds: ['Label_2'] } } })
    const api = (await import('../gmail-client')).getGmailApiClient()
    const listMessages = jest.fn(async (_auth: unknown, input: GmailMessagesListInput) => {
      if (input.labelIds?.[0] === 'Label_1') {
        if (!input.pageToken) return { messages: [{ id: 'a', threadId: 't' }], nextPageToken: 'p1' }
        throw new GmailApiError('Invalid label: Label_1', 400, 'invalid_label')
      }
      if (input.labelIds?.[0] === 'Label_2') return { messages: [{ id: 'b', threadId: 't' }] }
      return {}
    })
    setGmailApiClient({ ...api, listMessages })
    const adapter = getGmailChannelAdapter()
    const previous = process.env.OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE
    process.env.OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE = '1'
    try {
      const first = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1', 'Label_2'] })
      expect(first.messages.map((message) => message.channelMetadata.gmailMessageId)).toEqual(['a'])
      expect(first.hasMore).toBe(true)
      labels.splice(1, 1)
      const second = await adapter.importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1', 'Label_2'], cursor: first.nextCursor })
      expect(second.messages.map((message) => message.channelMetadata.gmailMessageId)).toEqual(['b'])
      expect(second.hasMore).toBe(false)
      expect(second.sourceIssues).toEqual([{ source: 'Label_1', code: 'not_found' }])
      expect(listMessages.mock.calls.map((call) => [call[1].labelIds?.[0], call[1].pageToken])).toEqual([
        ['Label_1', undefined],
        ['Label_1', 'p1'],
        ['Label_2', undefined],
      ])
    } finally {
      if (previous === undefined) delete process.env.OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE
      else process.env.OM_CHANNEL_GMAIL_IMPORT_PAGE_SIZE = previous
    }
  })

  it('reports a selected label that no longer exists when the import starts', async () => {
    fakeApi({ messages: { a: { labelIds: ['Label_1'] } } })
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({ ...api, listMessages: async () => ({ messages: [{ id: 'a', threadId: 't' }] }) })
    const page = await getGmailChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1', 'Label_gone'] })
    expect(page.messages.map((message) => message.channelMetadata.gmailMessageId)).toEqual(['a'])
    expect(page.sourceIssues).toEqual([{ source: 'Label_gone', code: 'not_found' }])
  })

  it('reports the selection as unreadable when none of the selected labels exists', async () => {
    fakeApi({ messages: {} })
    const page = await getGmailChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_gone'] })
    expect(page).toEqual({ messages: [], hasMore: false, sourceIssues: [{ source: 'Label_gone', code: 'not_found' }] })
  })

  it('fails the import page and reports it when the deleted-label check cannot list labels', async () => {
    fakeApi({ messages: {} })
    const api = (await import('../gmail-client')).getGmailApiClient()
    let labelCalls = 0
    setGmailApiClient({
      ...api,
      listLabels: async () => {
        labelCalls += 1
        if (labelCalls > 1) throw new Error('labels down')
        return { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'Label_1', name: 'Offers', type: 'user' }] as never }
      },
      listMessages: async () => {
        throw new GmailApiError('Invalid label: Label_1', 400, 'invalid_label')
      },
    })
    await expect(
      getGmailChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1'] }),
    ).rejects.toThrow('Invalid label: Label_1')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'channel_gmail', code: 'channel_gmail.labels_list_failed' })
  })

  it('fails the import page when a label that still exists cannot be read', async () => {
    fakeApi({ messages: {} })
    const api = (await import('../gmail-client')).getGmailApiClient()
    setGmailApiClient({
      ...api,
      listMessages: async () => {
        throw new GmailApiError('Invalid request', 400, 'bad_request')
      },
    })
    await expect(
      getGmailChannelAdapter().importHistory({ credentials, scope, sinceDays: 30, inboundSources: ['Label_1'] }),
    ).rejects.toThrow('Invalid request')
  })
})

describe('Gmail source helpers', () => {
  it('offers INBOX and user labels, rejecting outbound and state labels', () => {
    const options = buildGmailInboundSourceOptions([
      { id: 'SENT', name: 'SENT', type: 'system' },
      { id: 'Label_1', name: 'Offers', type: 'user' },
      { id: 'INBOX', name: 'INBOX', type: 'system' },
      { id: 'STARRED', name: 'STARRED', type: 'system' },
      { id: 'CATEGORY_UPDATES', name: 'CATEGORY_UPDATES', type: 'system' },
      { id: 'SPAM', name: 'SPAM', type: 'system' },
    ])
    expect(options[0]).toEqual({ id: 'INBOX', name: 'INBOX', selectable: true })
    expect(options[1]).toEqual({ id: 'Label_1', name: 'Offers', selectable: true })
    const byId = Object.fromEntries(options.map((option) => [option.id, option]))
    expect(byId.SENT.unselectableReason).toBe('not_inbound')
    expect(byId.SPAM.unselectableReason).toBe('not_inbound')
    expect(byId.STARRED.unselectableReason).toBe('unsupported')
    expect(byId.CATEGORY_UPDATES.unselectableReason).toBe('unsupported')
  })

  it('accepts a message to self only when INBOX is selected', () => {
    expect(acceptsGmailMessage(['SENT', 'INBOX', 'Label_1'], ['Label_1'])).toBe(false)
    expect(acceptsGmailMessage(['SENT', 'INBOX', 'Label_1'], ['Label_1', 'INBOX'])).toBe(true)
    expect(acceptsGmailMessage(['INBOX'], ['Label_1'])).toBe(false)
    expect(configuredGmailSources(['inbox'])).toBeNull()
  })

  it('rejects spam and trash even when they carry a selected label', () => {
    expect(acceptsGmailMessage(['SPAM', 'Label_1'], ['Label_1'])).toBe(false)
    expect(acceptsGmailMessage(['TRASH', 'Label_1'], ['Label_1'])).toBe(false)
    expect(acceptsGmailMessage(['TRASH', 'INBOX'], ['INBOX', 'Label_1'])).toBe(false)
    expect(acceptsGmailMessage(['Label_1', 'UNREAD'], ['Label_1'])).toBe(true)
  })

  it('drops page tokens and the label index when the set changes, keeping historyId and the snapshot', () => {
    expect(
      getGmailChannelAdapter().applyInboundSourcesChange({
        channelState: {
          historyId: '100',
          pendingHistoryPageToken: 'h',
          pendingMessagesPageToken: 'm',
          pendingMessagesHistoryIdSnapshot: '90',
          pendingMessagesLabelIndex: 2,
          pendingPageProgress: { consumedIds: ['already-read'], maxResults: 50 },
          pushStatus: 'active',
        },
        previousSources: ['Label_1'],
        nextSources: ['Label_2'],
        plan: {},
      }),
    ).toEqual({ historyId: '100', pendingMessagesHistoryIdSnapshot: '90', pushStatus: 'active' })
  })
})
