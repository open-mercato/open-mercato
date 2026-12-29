/**
 * @jest-environment jsdom
 *
 * Step 5.15 — `<AiChat>` `conversationId` threading.
 *
 * Covers the Phase 3 WS-D contract:
 *  1. Same explicit `conversationId` prop across two mounts yields the same
 *     id (the component MUST forward caller-provided ids verbatim).
 *  2. Without the prop, two separate mounts mint two DIFFERENT ids — each
 *     mount gets a fresh conversation.
 *  3. The id is included in the `POST /api/ai_assistant/ai/chat` body so
 *     downstream `prepareMutation` sees it.
 */

// jsdom polyfills (same as AiChat.test.tsx).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeUtil = require('node:util') as typeof import('node:util')
if (typeof globalThis.TextEncoder === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).TextEncoder = nodeUtil.TextEncoder
}
if (typeof globalThis.TextDecoder === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).TextDecoder = nodeUtil.TextDecoder as unknown as typeof TextDecoder
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeStreamWeb = require('node:stream/web') as typeof import('node:stream/web')
if (typeof (globalThis as unknown as { ReadableStream?: unknown }).ReadableStream === 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).ReadableStream = nodeStreamWeb.ReadableStream
}

import * as React from 'react'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-transport', () => ({
  createAiAgentTransport: jest.fn(() => ({
    sendMessages: jest.fn(),
    reconnectToStream: jest.fn(),
  })),
}))

jest.mock('../../backend/utils/api', () => ({
  apiFetch: jest.fn(),
}))

jest.mock('../useAiAssistantAvailable', () => ({
  useAiAssistantAvailable: () => true,
}))

import { apiFetch } from '../../backend/utils/api'
import { AiChat } from '../AiChat'
import { AiChatSessionsProvider, useAiChatSessions } from '../AiChatSessions'

const dict = {
  'ai_assistant.chat.composerLabel': 'Message composer',
  'ai_assistant.chat.composerPlaceholder': 'Message the AI agent...',
  'ai_assistant.chat.readOnlyNotice': 'This is a shared conversation. You can read but not reply.',
  'ai_assistant.chat.regionLabel': 'AI chat',
  'ai_assistant.chat.send': 'Send message',
  'ai_assistant.chat.transcriptLabel': 'Chat transcript',
}

type ResponseLike = {
  ok: boolean
  status: number
  body: ReadableStream<Uint8Array> | null
  clone: () => ResponseLike
  json: () => Promise<unknown>
  text: () => Promise<string>
}

function createStreamingResponse(chunks: string[]): ResponseLike {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
  const raw = chunks.join('')
  const self: ResponseLike = {
    ok: true,
    status: 200,
    body: stream,
    clone: () => ({ ...self, body: null }),
    json: async () => ({}),
    text: async () => raw,
  }
  return self
}

describe('<AiChat> conversationId threading (Step 5.15)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('forwards an explicit conversationId prop verbatim across remounts', () => {
    const explicitId = 'conv-explicit-abc123'

    const { unmount: unmountA } = renderWithProviders(
      <AiChat agent="customers.account_assistant" conversationId={explicitId} />,
      { dict },
    )
    const regionA = document.querySelector('[data-ai-chat-conversation-id]')
    expect(regionA?.getAttribute('data-ai-chat-conversation-id')).toBe(explicitId)
    unmountA()

    const { unmount: unmountB } = renderWithProviders(
      <AiChat agent="customers.account_assistant" conversationId={explicitId} />,
      { dict },
    )
    const regionB = document.querySelector('[data-ai-chat-conversation-id]')
    expect(regionB?.getAttribute('data-ai-chat-conversation-id')).toBe(explicitId)
    unmountB()
  })

  it('does not request a server transcript for a newly minted conversation', async () => {
    await act(async () => {
      renderWithProviders(<AiChat agent="catalog.assistant" />, { dict })
    })
    expect((apiFetch as jest.Mock).mock.calls.every(([url]) =>
      typeof url !== 'string' || !url.startsWith('/api/ai_assistant/ai/conversations/'),
    )).toBe(true)
  })

  it('mints a fresh conversationId on each mount when the prop is omitted', () => {
    const { unmount: unmountA } = renderWithProviders(
      <AiChat agent="customers.account_assistant" />,
      { dict },
    )
    const regionA = document.querySelector('[data-ai-chat-conversation-id]')
    const idA = regionA?.getAttribute('data-ai-chat-conversation-id') ?? ''
    expect(idA.length).toBeGreaterThan(0)
    unmountA()

    const { unmount: unmountB } = renderWithProviders(
      <AiChat agent="customers.account_assistant" />,
      { dict },
    )
    const regionB = document.querySelector('[data-ai-chat-conversation-id]')
    const idB = regionB?.getAttribute('data-ai-chat-conversation-id') ?? ''
    expect(idB.length).toBeGreaterThan(0)
    expect(idB).not.toBe(idA)
    unmountB()
  })

  it('includes conversationId in the POST body forwarded to the dispatcher', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    fetchMock.mockResolvedValueOnce(createStreamingResponse(['ok']))

    renderWithProviders(
      <AiChat agent="customers.account_assistant" conversationId="conv-body-xyz" />,
      { dict },
    )

    const textarea = screen.getByLabelText('Message composer') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'hi' } })
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    const parsedBody = JSON.parse(init.body as string)
    expect(parsedBody.conversationId).toBe('conv-body-xyz')
  })

  it('invokes onConversationNotFound and does not import local messages when server returns 404', async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = jest.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/ai_assistant/ai/conversations/conv-stale')) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: async () => ({ error: 'not found' }),
        } as unknown as Response)
      }
      // Any /import call would be a regression we must catch:
      if (url.includes('/import')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({}),
        } as unknown as Response)
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({}),
      } as unknown as Response)
    }) as unknown as typeof fetch
    globalThis.fetch = fetchMock

    const onConversationNotFound = jest.fn()

    try {
      renderWithProviders(
        <AiChat
          agent="customers.account_assistant"
          conversationId="conv-stale"
          onConversationNotFound={onConversationNotFound}
        />,
        { dict },
      )

      // hydrate effect is async — wait one tick for the 404 to land
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(onConversationNotFound).toHaveBeenCalledTimes(1)
      // No /import call must happen on 404 — cross-tenant data write guard.
      const importCalls = fetchMock.mock.calls.filter(([url]) => {
        const u = typeof url === 'string' ? url : (url as { toString(): string }).toString()
        return u.includes('/conversations/import')
      })
      expect(importCalls).toHaveLength(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('does NOT invoke onConversationNotFound on transient transport failure (503)', async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = jest.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/api/ai_assistant/ai/conversations/conv-503')) {
        return Promise.resolve({
          ok: false,
          status: 503,
          json: async () => ({ error: 'upstream' }),
        } as unknown as Response)
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({}),
      } as unknown as Response)
    }) as unknown as typeof fetch
    globalThis.fetch = fetchMock

    const onConversationNotFound = jest.fn()

    try {
      renderWithProviders(
        <AiChat
          agent="customers.account_assistant"
          conversationId="conv-503"
          onConversationNotFound={onConversationNotFound}
        />,
        { dict },
      )

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(onConversationNotFound).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('hydrates the transcript from server storage for an existing conversation', async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        conversation: {
          conversationId: 'conv-server-xyz',
          agentId: 'customers.account_assistant',
          title: null,
          status: 'open',
          visibility: 'private',
          pageContext: null,
          createdAt: '2026-05-18T10:00:00.000Z',
          updatedAt: '2026-05-18T10:00:00.000Z',
          lastMessageAt: '2026-05-18T10:00:00.000Z',
          importedFromLocalAt: null,
        },
        messages: [
          {
            id: 'server-msg-1',
            clientMessageId: 'client-msg-1',
            role: 'user',
            content: 'Server question',
            uiParts: [],
            attachmentIds: ['att-image-1'],
            files: [
              {
                name: 'IMG_5328.JPEG',
                mimeType: 'image/jpeg',
              },
            ],
            model: null,
            metadata: null,
            createdAt: '2026-05-18T10:00:00.000Z',
          },
          {
            id: 'server-msg-2',
            clientMessageId: 'client-msg-2',
            role: 'assistant',
            content: 'Server answer',
            uiParts: [],
            attachmentIds: [],
            files: [],
            model: null,
            metadata: null,
            createdAt: '2026-05-18T10:00:01.000Z',
          },
        ],
        nextCursor: null,
      }),
    })) as unknown as typeof fetch
    globalThis.fetch = fetchMock

    try {
      renderWithProviders(
        <AiChat agent="customers.account_assistant" conversationId="conv-server-xyz" />,
        { dict },
      )

      expect(await screen.findByText('Server question')).toBeInTheDocument()
      const image = await screen.findByRole('img', { name: 'IMG_5328.JPEG' })
      expect(image).toHaveAttribute(
        'src',
        '/api/attachments/image/att-image-1?width=320&height=320&cropType=contain',
      )
      const download = screen.getByLabelText('Download IMG_5328.JPEG')
      expect(download).toHaveAttribute(
        'href',
        '/api/attachments/file/att-image-1?download=1',
      )
      fireEvent.click(image)
      expect(await screen.findByRole('dialog')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'IMG_5328.JPEG' })).toBeInTheDocument()
      const images = screen.getAllByRole('img', { name: 'IMG_5328.JPEG' })
      expect(images[1]).toHaveAttribute('src', '/api/attachments/image/att-image-1')
      expect(await screen.findByText('Server answer')).toBeInTheDocument()
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/ai_assistant/ai/conversations/conv-server-xyz?limit=100',
        expect.objectContaining({ credentials: 'include' }),
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('<AiChat> read-only ownership guards (issue #7775)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it('never renders the composer on mount and rejects sends when the session has isOwner: false', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    const originalFetch = globalThis.fetch
    fetchMock.mockImplementation(async (input: string) => {
      if (input.includes('/api/ai_assistant/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ healthy: true }),
          text: async () => JSON.stringify({ healthy: true }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '{}',
      }
    })
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/ai_assistant/health')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ healthy: true }),
        } as unknown as Response
      }
      if (url.includes('/api/ai_assistant/ai/conversations?')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                conversationId: 'conv-shared-readonly',
                agentId: 'customers.account_assistant',
                title: 'Shared conversation',
                status: 'open',
                visibility: 'shared',
                pageContext: null,
                createdAt: '2026-05-18T10:00:00.000Z',
                updatedAt: '2026-05-18T10:00:00.000Z',
                lastMessageAt: '2026-05-18T10:00:00.000Z',
                importedFromLocalAt: null,
                isOwner: false,
              },
            ],
            nextCursor: null,
          }),
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          conversation: {
            conversationId: 'conv-shared-readonly',
            agentId: 'customers.account_assistant',
            title: 'Shared conversation',
            status: 'open',
            visibility: 'shared',
            pageContext: null,
            createdAt: '2026-05-18T10:00:00.000Z',
            updatedAt: '2026-05-18T10:00:00.000Z',
            lastMessageAt: '2026-05-18T10:00:00.000Z',
            importedFromLocalAt: null,
            isOwner: false,
          },
          messages: [],
          nextCursor: null,
        }),
      } as unknown as Response
    }) as unknown as typeof fetch

    function SessionTabHarness() {
      const { getOpenSessions } = useAiChatSessions()
      const sessions = getOpenSessions('customers.account_assistant')
      const [openedId, setOpenedId] = React.useState<string | null>(null)
      return (
        <div>
          {sessions.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setOpenedId(s.conversationId)}
            >
              Open {s.conversationId}
            </button>
          ))}
          {openedId ? (
            <AiChat
              key={openedId}
              agent="customers.account_assistant"
              conversationId={openedId}
              suggestions={[{ label: 'Try prompt', prompt: 'Try prompt' }]}
            />
          ) : null}
        </div>
      )
    }

    try {
      renderWithProviders(
        <AiChatSessionsProvider>
          <SessionTabHarness />
        </AiChatSessionsProvider>,
        { dict },
      )

      const tabBtn = await screen.findByRole('button', { name: 'Open conv-shared-readonly' })
      await act(async () => {
        tabBtn.click()
      })

      // Composer is withheld immediately on first render — no flash, no suggestions, read-only notice shown.
      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()
      expect(screen.queryByText('Try prompt')).not.toBeInTheDocument()
      expect(document.querySelector('[data-ai-chat-read-only-notice]')).toBeInTheDocument()

      // Even a programmatic send event is rejected (no POST to /api/ai_assistant/ai/chat).
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('om-ai-chat-fix-request', { detail: { message: 'Injected reply' } }),
        )
      })
      const chatCalls = fetchMock.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].includes('/api/ai_assistant/ai/chat'),
      )
      expect(chatCalls).toHaveLength(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('synchronously hides the composer when conversationId switches in place without remounting', async () => {
    const originalFetch = globalThis.fetch
    let resolveSecondTranscript: ((value: Response) => void) | null = null
    globalThis.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('conv-owned-1')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: {
              conversationId: 'conv-owned-1',
              agentId: 'customers.account_assistant',
              title: 'Owned',
              status: 'open',
              visibility: 'private',
              pageContext: null,
              createdAt: '2026-05-18T10:00:00.000Z',
              updatedAt: '2026-05-18T10:00:00.000Z',
              lastMessageAt: null,
              importedFromLocalAt: null,
              isOwner: true,
            },
            messages: [],
            nextCursor: null,
          }),
        } as unknown as Response)
      }
      return new Promise<Response>((resolve) => {
        resolveSecondTranscript = resolve
      })
    }) as unknown as typeof fetch

    try {
      const { rerender } = renderWithProviders(
        <AiChat
          agent="customers.account_assistant"
          conversationId="conv-owned-1"
        />,
        { dict },
      )

      await waitFor(() => {
        expect(screen.getByLabelText('Message composer')).toBeInTheDocument()
      })

      // Switch conversationId in place (no React key change): composer disappears immediately while hydrating.
      rerender(
        <AiChat
          agent="customers.account_assistant"
          conversationId="conv-shared-2"
        />,
      )
      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()

      await act(async () => {
        resolveSecondTranscript?.({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: {
              conversationId: 'conv-shared-2',
              agentId: 'customers.account_assistant',
              title: 'Shared 2',
              status: 'open',
              visibility: 'shared',
              pageContext: null,
              createdAt: '2026-05-18T10:00:00.000Z',
              updatedAt: '2026-05-18T10:00:00.000Z',
              lastMessageAt: null,
              importedFromLocalAt: null,
              isOwner: false,
            },
            messages: [],
            nextCursor: null,
          }),
        } as unknown as Response)
      })
      expect(document.querySelector('[data-ai-chat-read-only-notice]')).toBeInTheDocument()
      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('ignores a stale 403 conversation_read_only response after switching conversationId in place', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    const originalFetch = globalThis.fetch
    let resolveStaleChat!: (res: ResponseLike) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<ResponseLike>((resolve) => {
          resolveStaleChat = resolve
        }),
    )

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const convId = url.includes('conv-new-owned') ? 'conv-new-owned' : 'conv-old-shared'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          conversation: {
            conversationId: convId,
            agentId: 'customers.account_assistant',
            title: convId,
            status: 'open',
            visibility: 'private',
            pageContext: null,
            createdAt: '2026-05-18T10:00:00.000Z',
            updatedAt: '2026-05-18T10:00:00.000Z',
            lastMessageAt: null,
            importedFromLocalAt: null,
            isOwner: true,
          },
          messages: [],
          nextCursor: null,
        }),
      } as unknown as Response
    }) as unknown as typeof fetch

    try {
      const { rerender } = renderWithProviders(
        <AiChat agent="customers.account_assistant" conversationId="conv-old-shared" />,
        { dict },
      )

      const composer = await screen.findByLabelText('Message composer')
      fireEvent.change(composer, { target: { value: 'In-flight send' } })
      fireEvent.click(screen.getByRole('button', { name: 'Send message' }))
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

      // Switch in-place to an owned conversation before the previous request resolves.
      rerender(<AiChat agent="customers.account_assistant" conversationId="conv-new-owned" />)
      await waitFor(() => {
        expect(screen.getByLabelText('Message composer')).toBeInTheDocument()
      })

      // Late 403 from conv-old-shared must NOT lock conv-new-owned's composer.
      await act(async () => {
        resolveStaleChat({
          ok: false,
          status: 403,
          body: null,
          clone: function () { return this },
          json: async () => ({ error: 'Read-only conversation', code: 'conversation_read_only' }),
          text: async () => JSON.stringify({ error: 'Read-only conversation', code: 'conversation_read_only' }),
        })
      })

      expect(screen.getByLabelText('Message composer')).toBeInTheDocument()
      expect(document.querySelector('[data-ai-chat-read-only-notice]')).not.toBeInTheDocument()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('withholds the composer and blocks sends while ownership is hydrating until server resolves isOwner: false', async () => {
    const apiFetchMock = apiFetch as unknown as jest.Mock
    const originalFetch = globalThis.fetch
    let resolveTranscript: ((value: Response) => void) | null = null
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveTranscript = resolve
        }),
    ) as unknown as typeof fetch

    try {
      renderWithProviders(
        <AiChat
          agent="customers.account_assistant"
          conversationId="conv-deeplink-shared"
          suggestions={[{ label: 'Try prompt', prompt: 'Try prompt' }]}
        />,
        { dict },
      )

      // While transcript/ownership fetch is still pending, composer & suggestions must be withheld.
      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()
      expect(screen.queryByText('Try prompt')).not.toBeInTheDocument()

      // Sends during the pending hydration window must be blocked.
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('om-ai-chat-fix-request', { detail: { message: 'Race reply' } }),
        )
      })
      expect(apiFetchMock).not.toHaveBeenCalled()

      // Resolve transcript with isOwner: false — transitions directly to read-only without ever showing composer.
      await act(async () => {
        resolveTranscript?.({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: {
              conversationId: 'conv-deeplink-shared',
              agentId: 'customers.account_assistant',
              title: 'Other user chat',
              status: 'open',
              visibility: 'shared',
              pageContext: null,
              createdAt: '2026-05-18T10:00:00.000Z',
              updatedAt: '2026-05-18T10:00:00.000Z',
              lastMessageAt: '2026-05-18T10:00:00.000Z',
              importedFromLocalAt: null,
              isOwner: false,
            },
            messages: [
              {
                id: 'msg-1',
                clientMessageId: 'c-1',
                role: 'user',
                content: 'Owner question',
                uiParts: [],
                attachmentIds: [],
                files: [],
                model: null,
                metadata: null,
                createdAt: '2026-05-18T10:00:00.000Z',
                senderUserId: 'owner-1',
              },
            ],
            nextCursor: null,
          }),
        } as unknown as Response)
        await Promise.resolve()
      })

      expect(await screen.findByText('Owner question')).toBeInTheDocument()
      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()
      expect(document.querySelector('[data-ai-chat-read-only-notice]')).toBeInTheDocument()
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('reveals the composer once ownership hydration resolves isOwner: true', async () => {
    const apiFetchMock = apiFetch as unknown as jest.Mock
    apiFetchMock.mockResolvedValueOnce(createStreamingResponse(['ok']))
    const originalFetch = globalThis.fetch
    let resolveTranscript: ((value: Response) => void) | null = null
    globalThis.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveTranscript = resolve
        }),
    ) as unknown as typeof fetch

    try {
      renderWithProviders(
        <AiChat agent="customers.account_assistant" conversationId="conv-deeplink-owned" />,
        { dict },
      )

      expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()

      await act(async () => {
        resolveTranscript?.({
          ok: true,
          status: 200,
          json: async () => ({
            conversation: {
              conversationId: 'conv-deeplink-owned',
              agentId: 'customers.account_assistant',
              title: 'My chat',
              status: 'open',
              visibility: 'private',
              pageContext: null,
              createdAt: '2026-05-18T10:00:00.000Z',
              updatedAt: '2026-05-18T10:00:00.000Z',
              lastMessageAt: null,
              importedFromLocalAt: null,
              isOwner: true,
            },
            messages: [],
            nextCursor: null,
          }),
        } as unknown as Response)
        await Promise.resolve()
      })

      const textarea = (await screen.findByLabelText('Message composer')) as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'Hello owned chat' } })
      await act(async () => {
        fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
      })

      expect(apiFetchMock).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('flips to read-only and drops the optimistic user message on 403 conversation_read_only', async () => {
    const apiFetchMock = apiFetch as unknown as jest.Mock
    const forbiddenResponse: ResponseLike = {
      ok: false,
      status: 403,
      body: null,
      clone: () => forbiddenResponse,
      json: async () => ({
        error: 'Conversation is not accessible to the caller.',
        code: 'conversation_read_only',
      }),
      text: async () => 'Conversation is not accessible to the caller.',
    }
    apiFetchMock.mockResolvedValueOnce(forbiddenResponse)

    renderWithProviders(
      <AiChat agent="customers.account_assistant" conversationId="conv-stale-owner" />,
      { dict },
    )

    const textarea = screen.getByLabelText('Message composer') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Should be rolled back' } })
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    })

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByLabelText('Message composer')).not.toBeInTheDocument()
    expect(document.querySelector('[data-ai-chat-read-only-notice]')).toBeInTheDocument()
    expect(screen.queryByText('Should be rolled back')).not.toBeInTheDocument()

    // Subsequent send attempts must be rejected without hitting the network again.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('om-ai-chat-fix-request', { detail: { message: 'Second try' } }),
      )
    })
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })
})

// <AiChat> mounts useAgentModels (Phase 4b) which hits /api/ai_assistant/ai/agents/<id>/models
// on first render via apiCall. Stub apiCall with a no-providers response so this files
// chat-flow assertions remain scoped to the dispatcher mock above.
jest.mock('../../backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({
    ok: true,
    status: 200,
    result: {
      allowRuntimeModelOverride: false,
      defaultProviderId: 'openai',
      defaultModelId: 'gpt-5-mini',
      providers: [],
    },
  })),
}))
