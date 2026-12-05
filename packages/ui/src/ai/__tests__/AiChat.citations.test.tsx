/**
 * @jest-environment jsdom
 */

/**
 * `useAiChat` handling of the end-of-turn `data-ai-citations` chunk
 * (spec `.ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md`).
 */

import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util'
import { ReadableStream as NodeReadableStream } from 'node:stream/web'

const polyfillTarget = globalThis as unknown as Record<string, unknown>
if (typeof polyfillTarget.TextEncoder === 'undefined') polyfillTarget.TextEncoder = NodeTextEncoder
if (typeof polyfillTarget.TextDecoder === 'undefined') polyfillTarget.TextDecoder = NodeTextDecoder
if (typeof polyfillTarget.ReadableStream === 'undefined') polyfillTarget.ReadableStream = NodeReadableStream

import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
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

jest.mock('../../backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({
    ok: true,
    status: 200,
    result: {
      agentId: 'customers.account_assistant',
      allowRuntimeModelOverride: false,
      defaultProviderId: 'openai',
      defaultModelId: 'gpt-5-mini',
      providers: [],
    },
  })),
}))

import { apiFetch } from '../../backend/utils/api'
import { AiChat } from '../AiChat'

const dict = {
  'ai_assistant.chat.assistantRoleLabel': 'Assistant',
  'ai_assistant.chat.cancel': 'Cancel streaming response',
  'ai_assistant.chat.composerLabel': 'Message composer',
  'ai_assistant.chat.composerPlaceholder': 'Message the AI agent...',
  'ai_assistant.chat.errorTitle': 'Agent dispatch failed',
  'ai_assistant.chat.agentTasksTitle': 'Tool calls',
  'ai_assistant.chat.regionLabel': 'AI chat',
  'ai_assistant.chat.send': 'Send message',
  'ai_assistant.chat.taskPlanTitle': 'Plan',
  'ai_assistant.chat.taskRunning': 'running…',
  'ai_assistant.chat.taskDone': 'done',
  'ai_assistant.chat.taskFailed': 'failed',
  'ai_assistant.chat.taskPending': 'pending',
  'ai_assistant.chat.taskSkipped': 'skipped',
  'ai_assistant.chat.thinking': 'Thinking...',
  'ai_assistant.chat.transcriptLabel': 'Chat transcript',
  'ai_assistant.chat.userRoleLabel': 'You',
  'ui.ai.citations.title': 'Sources',
  'ui.ai.citations.recordsRead': 'Records read ({count})',
  'ui.ai.citations.showMoreCount': 'Show more ({count})',
}

type ResponseLike = {
  ok: boolean
  status: number
  body: ReadableStream<Uint8Array> | null
  headers?: { get: (name: string) => string | null }
  clone: () => ResponseLike
  json: () => Promise<unknown>
  text: () => Promise<string>
}

function createUiMessageSseResponse(chunks: Array<Record<string, unknown>>): ResponseLike {
  const encoder = new TextEncoder()
  const raw = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${raw}data: [DONE]\n\n`))
      controller.close()
    },
  })
  const headers = {
    get: (name: string) => {
      const normalized = name.toLowerCase()
      if (normalized === 'content-type') return 'text/event-stream'
      if (normalized === 'x-vercel-ai-ui-message-stream') return 'v1'
      return null
    },
  }
  const self: ResponseLike = {
    ok: true,
    status: 200,
    body: stream,
    headers,
    clone: () => ({ ...self, body: null }),
    json: async () => ({}),
    text: async () => raw,
  }
  return self
}

const record = (ref: string, label: string) => ({ kind: 'record', ref, label })

describe('<AiChat> end-of-turn citations', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    window.localStorage.clear()
  })

  async function sendAndWait(): Promise<void> {
    const textarea = screen.getByLabelText('Message composer') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Which deal?' } })
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    })
    await waitFor(() => {
      expect((apiFetch as unknown as jest.Mock).mock.calls.length).toBeGreaterThan(0)
    })
  }

  it('renders the turn part after the answer and hides the meta.cite_sources tool row', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    fetchMock.mockResolvedValueOnce(
      createUiMessageSseResponse([
        { type: 'text-delta', id: 't', delta: 'The Acme deal is the largest.' },
        { type: 'tool-input-start', toolCallId: 'cite-1', toolName: 'meta__cite_sources' },
        {
          type: 'tool-input-available',
          toolCallId: 'cite-1',
          toolName: 'meta__cite_sources',
          input: { refs: ['customers:customer_deal:d1'] },
        },
        { type: 'tool-output-available', toolCallId: 'cite-1', output: { accepted: 1, rejected: [] } },
        {
          type: 'data-ai-citations',
          data: {
            citations: [record('customers:customer_deal:d1', 'Acme deal')],
            read: [
              record('customers:customer_deal:d1', 'Acme deal'),
              record('customers:customer_deal:d2', 'Globex deal'),
            ],
            readTotal: 2,
          },
        },
      ]),
    )

    renderWithProviders(<AiChat agent="customers.account_assistant" />, { dict })
    await sendAndWait()

    const region = await screen.findByRole('region', { name: 'Sources' })
    expect(within(region).getAllByRole('listitem')[0]).toHaveTextContent('Acme deal')
    expect(screen.getByRole('button', { name: 'Records read (2)' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('The Acme deal is the largest.')).toBeInTheDocument()
    expect(screen.queryByText(/cite_sources/)).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-ai-citations]')).toHaveLength(1)
  })

  it('replaces an earlier turn part and ignores malformed chunks', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    fetchMock.mockResolvedValueOnce(
      createUiMessageSseResponse([
        { type: 'text-delta', id: 't', delta: 'Done.' },
        { type: 'data-ai-citations', data: { citations: [record('a', 'First pass')], read: [] } },
        { type: 'data-ai-citations', data: 'not-an-object' },
        { type: 'data-ai-citations', data: { citations: [], read: [record('b', 'Second pass')] } },
      ]),
    )

    renderWithProviders(<AiChat agent="customers.account_assistant" />, { dict })
    await sendAndWait()

    await screen.findByRole('button', { name: 'Records read (1)' })
    expect(screen.queryByText('First pass')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Sources' })).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-ai-citations]')).toHaveLength(1)
  })

  it('moves legacy tool-emitted citations into Records read when a turn part arrives', async () => {
    const fetchMock = apiFetch as unknown as jest.Mock
    fetchMock.mockResolvedValueOnce(
      createUiMessageSseResponse([
        { type: 'tool-input-start', toolCallId: 'call-1', toolName: 'legacy__lookup' },
        {
          type: 'tool-output-available',
          toolCallId: 'call-1',
          output: {
            uiParts: [{ componentId: 'ai_assistant:citations', payload: { citations: [record('l1', 'Legacy doc')] } }],
          },
        },
        { type: 'text-delta', id: 't', delta: 'Answer.' },
        { type: 'data-ai-citations', data: { citations: [record('d1', 'Declared deal')], read: [record('d1', 'Declared deal')] } },
      ]),
    )

    renderWithProviders(<AiChat agent="customers.account_assistant" />, { dict })
    await sendAndWait()

    const region = await screen.findByRole('region', { name: 'Sources' })
    expect(within(region).getAllByRole('listitem')).toHaveLength(1)
    expect(within(region).getAllByRole('listitem')[0]).toHaveTextContent('Declared deal')
    expect(screen.getByRole('button', { name: 'Records read (2)' })).toBeInTheDocument()
  })
})
