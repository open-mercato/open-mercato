import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiToolDefinition } from '../types'
import { MockLanguageModelV4 } from 'ai/test'
import { simulateReadableStream } from 'ai'

let currentModel: MockLanguageModelV4

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    resolveFirstConfigured: () => ({
      id: 'test-provider',
      defaultModel: 'provider-default-model',
      resolveApiKey: () => 'test-api-key',
      createModel: () => currentModel,
      isConfigured: () => true,
    }),
    get: () => null,
  },
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: () => null })),
}))

jest.mock('../tool-executor', () => ({
  executeTool: jest.fn(async (name: string, args: unknown, context: unknown) => {
    const { toolRegistry: registry } = await import('../tool-registry')
    const registered = registry.getTool(name)
    if (!registered) return { success: false, error: `Tool "${name}" not found` }
    try {
      return { success: true, result: await registered.handler(args as never, context as never) }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }),
}))

import { z } from 'zod'
import { emitCitations } from '@open-mercato/shared/lib/ai/citations'
import { resetAgentRegistryForTests, seedAgentRegistryForTests } from '../agent-registry'
import { registerMcpTool, toolRegistry } from '../tool-registry'
import { runAiAgentText } from '../agent-runtime'
import { metaAiTools } from '../../ai-tools/meta-pack'
import { CITATION_RUNTIME_PROMPT_SECTION } from '../citation-prompt'

type ScriptedStep = { text?: string; toolCalls?: Array<{ toolName: string; input: Record<string, unknown> }> }

function usage() {
  return {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  }
}

function buildScriptedModel(steps: ScriptedStep[]): MockLanguageModelV4 {
  let callIndex = 0
  return new MockLanguageModelV4({
    provider: 'test-provider',
    modelId: 'provider-default-model',
    doStream: async () => {
      const step = steps[Math.min(callIndex, steps.length - 1)]
      const index = callIndex
      callIndex += 1
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }]
      if (step.text) {
        chunks.push(
          { type: 'text-start', id: `text-${index}` },
          { type: 'text-delta', id: `text-${index}`, delta: step.text },
          { type: 'text-end', id: `text-${index}` },
        )
      }
      for (const [callNumber, call] of (step.toolCalls ?? []).entries()) {
        chunks.push({
          type: 'tool-call',
          toolCallId: `call-${index}-${callNumber}`,
          toolName: call.toolName,
          input: JSON.stringify(call.input),
        })
      }
      chunks.push({
        type: 'finish',
        finishReason: step.toolCalls?.length
          ? { unified: 'tool-calls', raw: 'tool_use' }
          : { unified: 'stop', raw: 'stop' },
        usage: usage(),
      })
      return { stream: simulateReadableStream({ chunks: chunks as never[] }) }
    },
  })
}

const READ = ['a', 'b', 'c'].map((id) => ({
  kind: 'record',
  ref: `customers:customer_deal:${id}`,
  label: `Deal ${id.toUpperCase()}`,
  href: `/backend/customers/deals/${id}`,
}))

function citingTool(name: string, behavior: 'ok' | 'throw' = 'ok', tags: string[] = ['read', 'citations']): AiToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: z.object({}),
    tags,
    handler: async (_input, ctx) => {
      emitCitations(ctx, READ)
      if (behavior === 'throw') throw new Error('boom')
      return { items: READ.map((citation) => citation.ref) }
    },
  }
}

function makeAgent(overrides: Partial<AiAgentDefinition> = {}): AiAgentDefinition {
  return {
    id: 'customers.assistant',
    moduleId: 'customers',
    label: 'Assistant',
    description: 'Assistant description',
    systemPrompt: 'System prompt base.',
    mutationPolicy: 'read-only',
    readOnly: true,
    allowedTools: ['customers.read_deals', 'meta.cite_sources'],
    ...overrides,
  }
}

const baseAuth = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['*'],
  isSuperAdmin: true,
}

const baseMessages = [{ role: 'user' as const, id: 'msg-1', parts: [{ type: 'text' as const, text: 'Which deal?' }] }]

function parseChunks(body: string): Array<Record<string, unknown>> {
  const chunks: Array<Record<string, unknown>> = []
  for (const block of body.split('\n\n')) {
    const line = block.split('\n').find((entry) => entry.startsWith('data:'))
    if (!line) continue
    const data = line.replace(/^data:\s?/, '')
    if (data === '[DONE]') continue
    try {
      chunks.push(JSON.parse(data))
    } catch {
      continue
    }
  }
  return chunks
}

async function runTurn(
  steps: ScriptedStep[],
  agent: AiAgentDefinition = makeAgent(),
  tool = citingTool('customers.read_deals'),
  authContext: typeof baseAuth = baseAuth,
) {
  registerMcpTool(tool, { moduleId: 'customers' })
  for (const metaTool of metaAiTools) registerMcpTool(metaTool, { moduleId: 'ai_assistant' })
  seedAgentRegistryForTests([agent])
  currentModel = buildScriptedModel(steps)
  const response = await runAiAgentText({
    agentId: 'customers.assistant',
    messages: baseMessages as never,
    authContext,
  })
  const chunks = parseChunks(await response.text())
  return {
    chunks,
    citationChunks: chunks.filter((chunk) => chunk.type === 'data-ai-citations'),
    modelCalls: currentModel.doStreamCalls.length,
    systemPrompt: (currentModel.doStreamCalls[0] as unknown as { prompt: Array<{ role: string; content: unknown }> }).prompt.find(
      (message) => message.role === 'system',
    )?.content as string,
    toolNames: ((currentModel.doStreamCalls[0] as unknown as { tools?: Array<{ name?: string }> }).tools ?? []).map(
      (definition) => definition.name,
    ),
  }
}

const readStep: ScriptedStep = { toolCalls: [{ toolName: 'customers__read_deals', input: {} }] }

describe('runAiAgentText grounded citations', () => {
  beforeEach(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('shows only the declared record that was read and rejects a fabricated ref', async () => {
    const result = await runTurn([
      readStep,
      {
        text: 'Deal B is the one.',
        toolCalls: [{ toolName: 'meta__cite_sources', input: { refs: ['customers:customer_deal:b', 'customers:customer_deal:x'] } }],
      },
    ])
    expect(result.citationChunks).toHaveLength(1)
    expect(result.citationChunks[0].data).toEqual({ citations: [READ[1]], read: READ, readTotal: 3 })
    const citeOutput = result.chunks.find(
      (chunk) => chunk.type === 'tool-output-available' && chunk.toolCallId === 'call-1-0',
    )
    expect(JSON.stringify(citeOutput?.output)).toContain('customers:customer_deal:x')
    const finishIndex = result.chunks.findIndex((chunk) => chunk.type === 'finish')
    const citationIndex = result.chunks.findIndex((chunk) => chunk.type === 'data-ai-citations')
    expect(citationIndex).toBeGreaterThan(-1)
    expect(citationIndex).toBeLessThan(finishIndex)
  })

  it('falls back to records read when the model declares nothing', async () => {
    const result = await runTurn([readStep, { text: 'Here are your deals.' }])
    expect(result.citationChunks).toHaveLength(1)
    expect(result.citationChunks[0].data).toEqual({ citations: [], read: READ, readTotal: 3 })
  })

  it('ends the loop when the declaration rides with the final text', async () => {
    const result = await runTurn([
      readStep,
      { text: 'Deal A.', toolCalls: [{ toolName: 'meta__cite_sources', input: { refs: ['a'] } }] },
      { text: 'Unexpected extra step.' },
    ])
    expect(result.modelCalls).toBe(2)
    expect(result.citationChunks[0].data).toMatchObject({ citations: [READ[0]] })
  })

  it('keeps looping after a declaration when stopAfterDeclaration is false', async () => {
    const result = await runTurn(
      [
        readStep,
        { text: 'Deal A.', toolCalls: [{ toolName: 'meta__cite_sources', input: { refs: ['a'] } }] },
        { text: 'Done.' },
      ],
      makeAgent({ citations: { stopAfterDeclaration: false } }),
    )
    expect(result.modelCalls).toBe(3)
  })

  it('exposes the declaration tool and prompt only when enabled', async () => {
    const enabled = await runTurn([{ text: 'Hi.' }])
    expect(enabled.toolNames).toContain('meta__cite_sources')
    expect(enabled.systemPrompt).toContain(CITATION_RUNTIME_PROMPT_SECTION)
    expect(enabled.citationChunks).toHaveLength(0)

    resetAgentRegistryForTests()
    toolRegistry.clear()
    const disabled = await runTurn([{ text: 'Hi.' }], makeAgent({ citations: { enabled: false } }))
    expect(disabled.toolNames).not.toContain('meta__cite_sources')
    expect(disabled.systemPrompt).not.toContain(CITATION_RUNTIME_PROMPT_SECTION)

    resetAgentRegistryForTests()
    toolRegistry.clear()
    const omitted = await runTurn([{ text: 'Hi.' }], makeAgent({ allowedTools: ['customers.read_deals'] }))
    expect(omitted.toolNames).not.toContain('meta__cite_sources')
    expect(omitted.systemPrompt).not.toContain(CITATION_RUNTIME_PROMPT_SECTION)

    resetAgentRegistryForTests()
    toolRegistry.clear()
    const noCitingTool = await runTurn(
      [{ text: 'Hi.' }],
      makeAgent(),
      citingTool('customers.read_deals', 'ok', ['read']),
    )
    expect(noCitingTool.toolNames).not.toContain('meta__cite_sources')
  })

  it('preserves legacy citations when the active-tool list excludes declarations', async () => {
    const result = await runTurn(
      [readStep, { text: 'Done.' }],
      makeAgent({ loop: { activeTools: ['customers.read_deals'] } }),
    )
    expect(result.toolNames).not.toContain('meta__cite_sources')
    expect(result.systemPrompt).not.toContain(CITATION_RUNTIME_PROMPT_SECTION)
    expect(result.citationChunks).toHaveLength(0)
    const readOutput = result.chunks.find((chunk) => chunk.type === 'tool-output-available')
    expect(JSON.stringify(readOutput?.output)).toContain('ai_assistant:citations')
  })

  it('does not expose the declaration tool when the caller lacks its feature', async () => {
    const denied = await runTurn([{ text: 'Hi.' }], makeAgent(), citingTool('customers.read_deals'), {
      ...baseAuth,
      features: ['customers.view'],
      isSuperAdmin: false,
    })
    expect(denied.toolNames).toContain('customers__read_deals')
    expect(denied.toolNames).not.toContain('meta__cite_sources')
    expect(denied.systemPrompt).not.toContain(CITATION_RUNTIME_PROMPT_SECTION)
  })

  it('keeps the legacy per-call citations part when the declaration tool is not exposed', async () => {
    const result = await runTurn([readStep, { text: 'Done.' }], makeAgent({ citations: { enabled: false } }))
    expect(result.citationChunks).toHaveLength(0)
    const readOutput = result.chunks.find((chunk) => chunk.type === 'tool-output-available' && chunk.toolCallId === 'call-0-0')
    expect(JSON.stringify(readOutput?.output)).toContain('ai_assistant:citations')
  })

  it('discards candidates of a failed tool call', async () => {
    const result = await runTurn([readStep, { text: 'Sorry.' }], makeAgent(), citingTool('customers.read_deals', 'throw'))
    expect(result.citationChunks).toHaveLength(0)
  })
})
