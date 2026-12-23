import { decodeCursor } from '@open-mercato/core/modules/communication_channels/lib/email-mime'
import { getGmailChannelAdapter } from '../adapter'
import {
  GmailApiError,
  GmailInboundSizeError,
  getGmailApiClient,
  setGmailApiClient,
  type GmailApiAuth,
  type GmailApiClient,
  type GmailMessagesListInput,
} from '../gmail-client'

jest.mock('../inbound-limits', () => ({
  ...jest.requireActual('../inbound-limits'),
  GMAIL_MAX_INBOUND_MIME_BYTES: 2049,
  GMAIL_MAX_RAW_CHARS: 2732,
  GMAIL_MAX_RAW_RESPONSE_BYTES: 3072,
  GMAIL_INBOUND_PAGE_BYTES: 6200,
}))

const credentials = { accessToken: 'mock-gmail-token', email: 'account@example.test' }
const auth = { accessToken: credentials.accessToken }
const scope = { tenantId: 'tenant', organizationId: 'organization' }
const historyInput = { conversationId: 'INBOX', credentials, scope }
const importInput = { credentials, scope, sinceDays: 30, maxMessages: 5 }
const selectedSources = ['Label_1', 'Label_2']

function ref(id: string) {
  return { id, threadId: 'thread' }
}

function rawMessage(id: string, labelIds = ['INBOX']) {
  const mime = [
    'From: sender@example.test',
    'To: account@example.test',
    `Message-ID: <${id}@example.test>`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hello '.repeat(130),
  ].join('\r\n')
  return { ...ref(id), labelIds, raw: Buffer.from(mime).toString('base64url') }
}

function mockApi(overrides: Partial<GmailApiClient>) {
  setGmailApiClient({
    listHistory: jest.fn().mockResolvedValue({ historyId: '200' }),
    listMessages: jest.fn().mockResolvedValue({}),
    getMessageRaw: jest.fn(async (_auth, id) => rawMessage(id)),
    sendRawMessage: jest.fn(),
    getProfile: jest.fn().mockResolvedValue({ historyId: '300' }),
    trashMessage: jest.fn(),
    watchInbox: jest.fn(),
    stopWatch: jest.fn(),
    ...overrides,
  })
}

function messageIds(page: { messages: { externalMessageId: string }[] }) {
  return page.messages.map((message) => message.externalMessageId.split('@')[0])
}

function historyPage(ids: string[], nextPageToken?: string) {
  return {
    historyId: '200',
    history: [{ id: '110', messagesAdded: ids.map((id) => ({ message: ref(id) })) }],
    nextPageToken,
  }
}

function state(cursor: string | undefined) {
  return decodeCursor(cursor) as Record<string, unknown>
}

afterEach(() => {
  setGmailApiClient(null)
  jest.restoreAllMocks()
})

it('cancels a bounded raw response when its streamed bytes exceed the limit', async () => {
  const cancel = jest.fn()
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(2048))
      controller.enqueue(new Uint8Array(1025))
    },
    cancel,
  }))
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(response)
  await expect(getGmailApiClient().getMessageRaw(auth, 'first')).rejects.toBeInstanceOf(GmailInboundSizeError)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('accepts a bounded raw response and preserves an HTTP auth error', async () => {
  const message = rawMessage('first')
  jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify(message)))
    .mockResolvedValueOnce(new Response('{"error":{"message":"expired"}}', { status: 401 }))
  await expect(getGmailApiClient().getMessageRaw(auth, 'first')).resolves.toEqual(message)
  await expect(getGmailApiClient().getMessageRaw(auth, 'first')).rejects.toMatchObject({ status: 401 })
})

it('skips an over-limit raw field at the adapter and advances past it', async () => {
  mockApi({
    listHistory: jest.fn().mockResolvedValue(historyPage(['oversize', 'ok'])),
    getMessageRaw: jest.fn(async (_auth, id) => id === 'oversize'
      ? { ...ref(id), raw: 'A'.repeat(2733) }
      : rawMessage(id)),
  })
  const page = await getGmailChannelAdapter().fetchHistory({ ...historyInput, channelState: { historyId: '100' } })
  expect(messageIds(page)).toEqual(['ok'])
  expect(state(page.nextCursor).historyId).toBe('200')
  expect(page.hasMore).toBe(false)
})

it('resumes history by message ID after a reordered slice and retries the failed message', async () => {
  const listHistory = jest.fn()
    .mockResolvedValueOnce(historyPage(['first', 'second', 'third'], 'next'))
    .mockResolvedValueOnce(historyPage(['third', 'first', 'second'], 'next'))
    .mockResolvedValueOnce(historyPage(['third', 'second', 'first'], 'next'))
    .mockResolvedValueOnce(historyPage(['fourth']))
  let thirdAttempts = 0
  const getMessageRaw = jest.fn(async (_auth, id: string) => {
    if (id === 'third' && ++thirdAttempts === 2) throw new GmailApiError('temporarily unavailable', 503, 'unavailable')
    return rawMessage(id)
  })
  mockApi({ listHistory, getMessageRaw })
  const adapter = getGmailChannelAdapter()
  const first = await adapter.fetchHistory({ ...historyInput, channelState: { historyId: '100' } })
  expect(messageIds(first)).toEqual(['first', 'second'])
  expect(state(first.nextCursor)).toMatchObject({
    historyId: '100',
    pendingPageProgress: { consumedIds: ['first', 'second'] },
  })

  const retry = await adapter.applyPushNotification({
    credentials,
    scope,
    channelState: state(first.nextCursor),
    notification: { emailAddress: credentials.email, historyId: '200' },
  })
  expect(messageIds(retry)).toEqual([])
  expect(retry.hasMore).toBe(true)
  expect(state(retry.nextCursor).historyId).toBe('100')

  const last = await adapter.fetchHistory({ ...historyInput, channelState: state(retry.nextCursor) })
  expect(messageIds(last)).toEqual(['third', 'fourth'])
  expect(last.hasMore).toBe(false)
  expect(state(last.nextCursor)).toEqual({ historyId: '200', lastSyncedAt: expect.any(String) })
  expect(listHistory.mock.calls.map((call) => call[1].pageToken)).toEqual([undefined, undefined, undefined, 'next'])
  expect(getMessageRaw.mock.calls.map((call) => call[1])).toEqual(['first', 'second', 'third', 'third', 'third', 'fourth'])
})

it.each([[undefined], [selectedSources]])('resumes the expired-history list fallback for scope %j', async (inboundSources) => {
  const label = inboundSources?.[0] ?? 'INBOX'
  const listMessages = jest.fn(async (_auth: GmailApiAuth, input: GmailMessagesListInput) => ({
    messages: input.labelIds?.[0] === label ? ['first', 'second', 'third'].map(ref) : [],
  }))
  mockApi({
    listHistory: jest.fn().mockRejectedValue(new GmailApiError('expired', 404, 'expired')),
    listMessages,
    getMessageRaw: jest.fn(async (_auth, id) => rawMessage(id, [label])),
  })
  const adapter = getGmailChannelAdapter()
  const first = await adapter.fetchHistory({ ...historyInput, limit: 3, inboundSources, channelState: { historyId: '100' } })
  expect(messageIds(first)).toEqual(['first', 'second'])
  expect(state(first.nextCursor)).toMatchObject({
    pendingMessagesHistoryIdSnapshot: '300',
    pendingPageProgress: { maxResults: 3, consumedIds: ['first', 'second'] },
  })

  const resumed = await adapter.fetchHistory({ ...historyInput, limit: 9, inboundSources, channelState: state(first.nextCursor) })
  expect(messageIds(resumed)).toEqual(['third'])
  expect(listMessages.mock.calls[1][1].maxResults).toBe(3)
  const last = resumed.hasMore
    ? await adapter.fetchHistory({ ...historyInput, inboundSources, channelState: state(resumed.nextCursor) })
    : resumed
  expect(last.hasMore).toBe(false)
  expect(state(last.nextCursor)).toEqual({ historyId: '300', lastSyncedAt: expect.any(String) })
})

it('keeps the import query, page token, message cap and selected-label dedup across byte slices', async () => {
  const listMessages = jest.fn(async (_auth: GmailApiAuth, input: GmailMessagesListInput) => {
    if (input.labelIds?.[0] === 'Label_1') {
      return input.pageToken
        ? { messages: ['second', 'third', 'fourth'].map(ref) }
        : { messages: [ref('first')], nextPageToken: 'next' }
    }
    return input.pageToken
      ? { messages: [ref('fifth')], nextPageToken: 'more' }
      : { messages: [ref('third')], nextPageToken: 'label-next' }
  })
  let active = 0
  let peak = 0
  const getMessageRaw = jest.fn(async (_auth, id: string) => {
    active += 1
    peak = Math.max(peak, active)
    await Promise.resolve()
    active -= 1
    return rawMessage(id, selectedSources)
  })
  mockApi({ listMessages, getMessageRaw })
  const adapter = getGmailChannelAdapter()
  const input = { ...importInput, inboundSources: selectedSources, contactEmails: ['sender@example.test'] }
  const first = await adapter.importHistory(input)
  expect(messageIds(first)).toEqual(['first', 'second'])
  expect(state(first.nextCursor)).toMatchObject({
    collected: 2,
    labelIndex: 0,
    pageToken: 'next',
    pageProgress: { maxResults: 4, consumedIds: ['second'] },
  })

  const second = await adapter.importHistory({ ...input, cursor: first.nextCursor })
  expect(messageIds(second)).toEqual(['third', 'fourth'])
  expect(state(second.nextCursor)).toMatchObject({ collected: 4, labelIndex: 1 })

  const last = await adapter.importHistory({ ...input, cursor: second.nextCursor })
  expect(messageIds(last)).toEqual(['fifth'])
  expect(last.hasMore).toBe(false)
  expect(last.nextCursor).toBeUndefined()
  expect(peak).toBe(2)
  expect(listMessages.mock.calls[2][1].maxResults).toBe(4)
  expect(new Set(listMessages.mock.calls.map((call) => call[1].query)).size).toBe(1)
})
