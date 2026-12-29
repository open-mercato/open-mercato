/**
 * @jest-environment jsdom
 */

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

import { act, renderHook } from '@testing-library/react'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-transport', () => ({
  createAiAgentTransport: jest.fn(() => ({
    sendMessages: jest.fn(),
    reconnectToStream: jest.fn(),
  })),
}))

jest.mock('../../backend/utils/api', () => ({
  apiFetch: jest.fn(),
}))

import { apiFetch } from '../../backend/utils/api'
import { useAiChat } from '../useAiChat'

type ResponseLike = {
  ok: boolean
  status: number
  body: ReadableStream<Uint8Array> | null
  headers?: { get: (name: string) => string | null }
  clone: () => ResponseLike
  json: () => Promise<unknown>
  text: () => Promise<string>
}

function createSseResponse(chunks: Array<Record<string, unknown>>): ResponseLike {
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

describe('useAiChat — budget-abort handling', () => {
  const fetchMock = apiFetch as unknown as jest.Mock

  beforeEach(() => {
    fetchMock.mockReset()
    window.localStorage.clear()
  })

  it.each([
    ['budget-tool-calls', 'budget_tool_calls'],
    ['budget-wall-clock', 'budget_wall_clock'],
    ['budget-tokens', 'budget_tokens'],
  ] as const)(
    'emits %s -> %s while preserving partial tool output on mid-turn abort',
    async (stopReason, expectedCode) => {
      fetchMock.mockResolvedValueOnce(
        createSseResponse([
          { type: 'tool-input-available', toolCallId: 'tc-1', toolName: 'author__inspect_catalog', input: {} },
          { type: 'tool-output-available', toolCallId: 'tc-1', output: '{"ok":true}' },
          {
            type: 'loop-finish',
            trace: {
              agentId: 'agent_orchestrator.author',
              turnId: 'turn-1',
              stopReason,
              totalDurationMs: 2500,
              totalUsage: { inputTokens: 1000, outputTokens: 200 },
              steps: [
                {
                  stepIndex: 0,
                  modelId: 'gpt-5-mini',
                  toolCalls: [{ toolName: 'author.inspect_catalog', args: {}, repairAttempted: false, durationMs: 50 }],
                  textDelta: '',
                  usage: { inputTokens: 1000, outputTokens: 200 },
                  finishReason: 'tool-calls',
                },
              ],
            },
          },
        ]),
      )

      const onError = jest.fn()
      const { result } = renderHook(() =>
        useAiChat({ agent: 'agent_orchestrator.author', onError }),
      )

      await act(async () => {
        await result.current.sendMessage('Draft an agent')
      })

      expect(result.current.error?.code).toBe(expectedCode)
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: expectedCode }))
      // Preserves the assistant message containing the partial tool call row.
      expect(result.current.messages).toHaveLength(2)
      expect(result.current.messages[1]?.toolCalls).toHaveLength(1)
    },
  )

  it('gives budget_wall_clock precedence over empty_response on 0-output wall-clock abort and removes empty placeholder', async () => {
    fetchMock.mockResolvedValueOnce(
      createSseResponse([
        {
          type: 'loop-finish',
          trace: {
            agentId: 'agent_orchestrator.author',
            turnId: 'turn-2',
            stopReason: 'budget-wall-clock',
            totalDurationMs: 60_000,
            totalUsage: { inputTokens: 0, outputTokens: 0 },
            steps: [],
          },
        },
      ]),
    )

    const onError = jest.fn()
    const { result } = renderHook(() =>
      useAiChat({ agent: 'agent_orchestrator.author', onError }),
    )

    await act(async () => {
      await result.current.sendMessage('Draft a complex agent')
    })

    expect(result.current.error?.code).toBe('budget_wall_clock')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'budget_wall_clock' }))
    // Empty placeholder assistant row removed; user message kept.
    expect(result.current.messages).toHaveLength(1)
    expect(result.current.messages[0]?.role).toBe('user')
  })

  it('suppresses the budget warning when the final step finished normally without tool calls and produced text', async () => {
    fetchMock.mockResolvedValueOnce(
      createSseResponse([
        { type: 'text-delta', delta: 'Here is your finalized agent draft.' },
        {
          type: 'loop-finish',
          trace: {
            agentId: 'agent_orchestrator.author',
            turnId: 'turn-3',
            stopReason: 'budget-tokens',
            totalDurationMs: 3000,
            totalUsage: { inputTokens: 200_000, outputTokens: 55_000 },
            steps: [
              {
                stepIndex: 0,
                modelId: 'gpt-5-mini',
                toolCalls: [],
                textDelta: 'Here is your finalized agent draft.',
                usage: { inputTokens: 200_000, outputTokens: 55_000 },
                finishReason: 'stop',
              },
            ],
          },
        },
      ]),
    )

    const onError = jest.fn()
    const { result } = renderHook(() =>
      useAiChat({ agent: 'agent_orchestrator.author', onError }),
    )

    await act(async () => {
      await result.current.sendMessage('Summarize the draft')
    })

    expect(result.current.error).toBeNull()
    expect(onError).not.toHaveBeenCalled()
    expect(result.current.messages).toHaveLength(2)
    expect(result.current.messages[1]?.content).toBe('Here is your finalized agent draft.')
  })

  it('suppresses the budget warning when the final step finished normally without tool calls and emitted uiParts', async () => {
    fetchMock.mockResolvedValueOnce(
      createSseResponse([
        {
          type: 'tool-input-available',
          toolCallId: 'tc-1',
          toolName: 'agent_orchestrator__author_propose_draft',
          input: {},
        },
        {
          type: 'tool-output-available',
          toolCallId: 'tc-1',
          output: JSON.stringify({
            ok: true,
            uiParts: [{ componentId: 'agent_orchestrator:draft-card', payload: { summary: 'Done' } }],
          }),
        },
        {
          type: 'loop-finish',
          trace: {
            agentId: 'agent_orchestrator.author',
            turnId: 'turn-4',
            stopReason: 'budget-tool-calls',
            totalDurationMs: 3500,
            totalUsage: { inputTokens: 5000, outputTokens: 800 },
            steps: [
              {
                stepIndex: 0,
                modelId: 'gpt-5-mini',
                toolCalls: [{ toolName: 'agent_orchestrator.author_propose_draft', args: {}, repairAttempted: false, durationMs: 40 }],
                textDelta: '',
                usage: { inputTokens: 3000, outputTokens: 500 },
                finishReason: 'tool-calls',
              },
              {
                stepIndex: 1,
                modelId: 'gpt-5-mini',
                toolCalls: [],
                textDelta: '',
                usage: { inputTokens: 2000, outputTokens: 300 },
                finishReason: 'stop',
              },
            ],
          },
        },
      ]),
    )

    const onError = jest.fn()
    const { result } = renderHook(() =>
      useAiChat({ agent: 'agent_orchestrator.author', onError }),
    )

    await act(async () => {
      await result.current.sendMessage('Propose a draft')
    })

    expect(result.current.error).toBeNull()
    expect(onError).not.toHaveBeenCalled()
    expect(result.current.messages[1]?.uiParts).toHaveLength(1)
  })
})
