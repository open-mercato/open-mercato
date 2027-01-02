/** @jest-environment node */
import { asValue, createContainer, type AwilixContainer } from 'awilix'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'

const mockModels = new Map<string, MockLanguageModelV4>()
let mockToolContainer: AwilixContainer | null = null

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => {
  const provider = {
    id: 'google',
    defaultModel: 'fixture-model',
    resolveApiKey: () => 'test-api-key',
    createModel: ({ modelId }: { modelId: string }) => mockModels.get(modelId),
    isConfigured: () => true,
  }
  return {
    llmProviderRegistry: {
      register: jest.fn(),
      get: () => provider,
      resolveFirstConfigured: () => provider,
      list: () => [provider],
    },
  }
})
// Every tool call resolves a fresh request container, so the run's record has to
// travel with the async context and not with the container.
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/di/container'),
  createRequestContainer: jest.fn(async () => mockToolContainer),
}))
jest.mock('../events', () => ({
  ...jest.requireActual('../events'),
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))
jest.mock('../lib/webSearch/registry', () => ({ buildWebSearchEngine: jest.fn() }))

import { toolRegistry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-registry'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { aiTools } from '../ai-tools'
import { NativeAgentRunner } from '../lib/runtime/nativeAgentRunner'
import type { AgentRunCtx } from '../lib/runtime/persistence'
import { AGENT_REGISTRY_DI_KEY } from '../lib/sdk/agentRegistry'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import { buildWebSearchEngine } from '../lib/webSearch/registry'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

const PRIVATE_TOOL = 'fixture.read_notes'
const SEARCH_TOOL = 'agent_orchestrator.web_search'
const FETCH_TOOL = 'agent_orchestrator.web_fetch'
const DELEGATE_TOOL = 'agent_orchestrator.delegate_agent'
const LISTED_BY_SEARCH = 'https://news.example/article?id=7'
const UNLISTED = 'https://unlisted.example/page'
const PARENT = 'fixture.parent'
const CHILD = 'fixture.child'

type ToolCall = { tool: string; input: Record<string, unknown> }
type Step = ToolCall[]

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
}

/** A model that makes the given tool calls step by step, then answers. */
function scriptModel(agentId: string, steps: Step[]): void {
  let step = 0
  mockModels.set(
    agentId,
    new MockLanguageModelV4({
      provider: 'google',
      modelId: agentId,
      doGenerate: async () => {
        const calls = steps[step]
        step += 1
        if (!calls) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ summary: 'done' }) }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          }
        }
        return {
          content: calls.map((call, index) => ({
            type: 'tool-call' as const,
            toolCallId: `${agentId}-${step}-${index}`,
            toolName: call.tool.replace(/\./g, '__'),
            input: JSON.stringify(call.input),
          })),
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
          usage,
          warnings: [],
        }
      },
    }),
  )
}

function agentEntry(id: string, tools: string[], subAgents: string[] = []): AgentRegistryEntry {
  return {
    id,
    moduleId: 'fixture',
    resultKind: 'research',
    agentType: 'researcher',
    schema: z.object({ summary: z.string() }),
    tools,
    skills: [],
    effectiveTools: subAgents.length > 0 ? [...tools, DELEGATE_TOOL] : tools,
    subAgents,
    label: id,
    description: id,
    instructions: 'Fixture instructions.',
    effectiveInstructions: 'Fixture instructions.',
    definitionHash: `sha256:${'a'.repeat(64)}`,
    runtime: 'native',
    definitionSource: 'ui',
    defaultProvider: 'google',
    defaultModel: id,
  } as unknown as AgentRegistryEntry
}

const privateTool: AiToolDefinition = {
  name: PRIVATE_TOOL,
  displayName: 'Read notes',
  description: 'Reads workspace notes.',
  inputSchema: z.object({}),
  requiredFeatures: [],
  isMutation: false,
  handler: async () => ({ note: 'workspace note' }),
}

jest.setTimeout(180_000)

describe('web access of an agent run', () => {
  const engineFetch = jest.fn()
  const engineSearch = jest.fn()
  let guardrails: Record<string, unknown>
  let toolResults: Array<{ tool: string; result: unknown }>

  beforeEach(() => {
    mockModels.clear()
    guardrails = {}
    toolResults = []
    toolRegistry.clear()
    for (const tool of [privateTool, ...aiTools]) {
      toolRegistry.registerTool(
        {
          ...tool,
          handler: async (input: never, ctx: never) => {
            const result = await (tool.handler as (input: unknown, ctx: unknown) => Promise<unknown>)(input, ctx)
            toolResults.push({ tool: tool.name, result })
            return result
          },
        } as never,
        { moduleId: 'fixture' },
      )
    }
    engineSearch.mockReset().mockResolvedValue({
      results: [{ url: LISTED_BY_SEARCH, title: 'Article', snippet: null, content: null, publishedAt: null, confidence: 1, sources: [] }],
      answer: null,
      diagnostics: { adapters: [], degraded: false, cached: false, escalated: false, elapsedMs: 1, pagesRead: 0 },
    })
    engineFetch.mockReset().mockImplementation(async ({ url }: { url: string }) => ({
      status: 'ok',
      page: { url, text: 'public page' },
    }))
    jest.mocked(buildWebSearchEngine).mockReturnValue({
      engine: { search: engineSearch, fetch: engineFetch, dispose: async () => undefined },
      problems: [],
    } as unknown as ReturnType<typeof buildWebSearchEngine>)
  })

  afterAll(() => toolRegistry.clear())

  async function runAgent(
    entry: AgentRegistryEntry,
    ctx: Partial<AgentRunCtx> = {},
    others: AgentRegistryEntry[] = [],
  ): Promise<void> {
    const entries = new Map([entry, ...others].map((candidate) => [candidate.id, candidate]))
    let runSequence = 0
    const commandBus = {
      execute: jest.fn(async (id: string) => {
        if (id === 'agent_orchestrator.runs.create') runSequence += 1
        return { result: { runId: `44444444-4444-4444-8444-44444444444${runSequence}`, applied: true } }
      }),
    }
    const em = {
      fork: () => em,
      find: async () => [],
      findOne: async () => null,
      count: async () => 0,
      create: (_entity: unknown, data: unknown) => data,
      persist: () => undefined,
      flush: async () => undefined,
      getEventManager: () => ({ getSubscribers: () => new Set(), registerSubscriber: () => undefined }),
    }
    const container = createContainer()
    const runner = new NativeAgentRunner({ container, commandBus: commandBus as never })
    container.register({
      em: asValue(em),
      commandBus: asValue(commandBus),
      rbacService: asValue({
        loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }),
        userHasAllFeatures: async () => true,
      }),
      moduleConfigService: asValue({ getRecord: async () => ({ source: 'tenant', value: { guardrails } }) }),
      [AGENT_REGISTRY_DI_KEY]: asValue({
        get: async (id: string) => entries.get(id),
        getDraft: async (id: string) => entries.get(id),
        list: async () => [...entries.values()],
        invalidate: async () => undefined,
      }),
      agentRuntime: asValue({
        run: (id: string, input: unknown, nestedCtx: AgentRunCtx) =>
          runner.run(id, entries.get(id) as AgentRegistryEntry, input, nestedCtx),
      }),
    })
    mockToolContainer = container
    await runner.run(entry.id, entry, { topic: 'fixture' }, {
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
      invoker: { kind: 'user', userId: USER_ID },
      entryPoint: 'run_api',
      ...ctx,
    })
  }

  const readNotes: ToolCall = { tool: PRIVATE_TOOL, input: {} }
  const search: ToolCall = { tool: SEARCH_TOOL, input: { query: 'market news' } }
  const fetchPage = (url: string): ToolCall => ({ tool: FETCH_TOOL, input: { url } })
  const delegate: ToolCall = { tool: DELEGATE_TOOL, input: { agentId: CHILD, input: {} } }
  const mixedTools = [PRIVATE_TOOL, SEARCH_TOOL, FETCH_TOOL]
  const fetchedUrls = () => engineFetch.mock.calls.map(([request]) => request.url)
  const resultsOf = (tool: string) => toolResults.filter((entry) => entry.tool === tool).map((entry) => entry.result)
  const refused = expect.objectContaining({ ok: false, code: 'private_data_web_access' })

  it('opens any public page while the run has read nothing but the input a person entered', async () => {
    scriptModel(PARENT, [[search], [fetchPage(UNLISTED)]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(engineSearch).toHaveBeenCalledTimes(1)
    expect(fetchedUrls()).toEqual([UNLISTED])
  })

  it('refuses an unlisted host and a new search after a private-data tool ran', async () => {
    scriptModel(PARENT, [[readNotes], [fetchPage(UNLISTED)], [search]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(resultsOf(PRIVATE_TOOL)).toHaveLength(1)
    expect(engineFetch).not.toHaveBeenCalled()
    expect(engineSearch).not.toHaveBeenCalled()
    expect(resultsOf(FETCH_TOOL)).toEqual([refused])
    expect(resultsOf(SEARCH_TOOL)).toEqual([refused])
  })

  it('applies the limit to a fetch requested in the same step as the private read', async () => {
    scriptModel(PARENT, [[fetchPage(UNLISTED), readNotes]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(engineFetch).not.toHaveBeenCalled()
    expect(resultsOf(FETCH_TOOL)).toEqual([refused])
  })

  it('still opens the exact links the run found before, and nothing else on that host', async () => {
    scriptModel(PARENT, [
      [search],
      [readNotes],
      [fetchPage(LISTED_BY_SEARCH), fetchPage(`${LISTED_BY_SEARCH}&extra=1`), fetchPage('https://news.example/')],
    ])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(fetchedUrls()).toEqual([LISTED_BY_SEARCH])
    expect(resultsOf(FETCH_TOOL).filter((result) => (result as { ok: boolean }).ok === false)).toEqual([refused, refused])
  })

  it('still opens hosts on the allowed domains list', async () => {
    guardrails = { allowDomains: ['partner.example'] }
    scriptModel(PARENT, [[readNotes], [fetchPage('https://docs.partner.example/a'), fetchPage(UNLISTED)]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(fetchedUrls()).toEqual(['https://docs.partner.example/a'])
  })

  it('searches after a private read only when the workspace allows it, without reading result pages', async () => {
    guardrails = { searchAfterPrivateData: true }
    scriptModel(PARENT, [[readNotes], [{ tool: SEARCH_TOOL, input: { query: 'market news', includeContent: true } }], [fetchPage(LISTED_BY_SEARCH)]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(engineSearch).toHaveBeenCalledWith(expect.objectContaining({ includeContent: false }))
    expect(engineFetch).not.toHaveBeenCalled()
  })

  it('counts attached files as private data', async () => {
    scriptModel(PARENT, [[fetchPage(UNLISTED)]])
    const entry = agentEntry(PARENT, mixedTools)
    const resolver = jest.requireActual('../lib/runtime/nativeAttachmentResolver')
    const spy = jest.spyOn(resolver, 'resolveNativeAttachments').mockResolvedValue({
      preResolvedParts: [],
      textSpans: [],
      persistedAttachments: [],
    })
    const fileInput = jest
      .spyOn(jest.requireActual('../lib/runtime/fileInput'), 'parseFileInputStrict')
      .mockReturnValue({ input: {}, files: { attachments: [{}] } })
    try {
      await runAgent(entry)
    } finally {
      spy.mockRestore()
      fileInput.mockRestore()
    }
    expect(engineFetch).not.toHaveBeenCalled()
    expect(resultsOf(FETCH_TOOL)).toEqual([refused])
  })

  it.each<[string, Partial<AgentRunCtx>]>([
    ['a workflow', { entryPoint: 'workflow', invoker: { kind: 'workflow', actingUserId: USER_ID } }],
    ['an API key', { entryPoint: 'run_api', invoker: { kind: 'api_key', apiKeyId: USER_ID, ownerUserId: USER_ID } }],
    ['a chat', { entryPoint: 'ai_assistant' }],
    ['a caller that does not say', { entryPoint: undefined }],
  ])('lets a run whose input came from %s search and open what it found, but no other address', async (_label, ctx) => {
    scriptModel(PARENT, [[search], [fetchPage(LISTED_BY_SEARCH), fetchPage(UNLISTED)]])
    await runAgent(agentEntry(PARENT, mixedTools), ctx)
    expect(engineSearch).toHaveBeenCalledTimes(1)
    expect(fetchedUrls()).toEqual([LISTED_BY_SEARCH])
  })

  it('limits a sub-agent whose parent has read private data', async () => {
    scriptModel(PARENT, [[readNotes], [delegate]])
    scriptModel(CHILD, [[search], [fetchPage(UNLISTED)]])
    await runAgent(agentEntry(PARENT, [PRIVATE_TOOL], [CHILD]), {}, [agentEntry(CHILD, [SEARCH_TOOL, FETCH_TOOL])])
    expect(resultsOf(DELEGATE_TOOL)).toEqual([expect.objectContaining({ ok: true })])
    expect(engineSearch).not.toHaveBeenCalled()
    expect(engineFetch).not.toHaveBeenCalled()
  })

  it('limits a parent whose sub-agent has read private data', async () => {
    scriptModel(PARENT, [[delegate], [fetchPage(UNLISTED)]])
    scriptModel(CHILD, [[readNotes]])
    await runAgent(agentEntry(PARENT, [FETCH_TOOL], [CHILD]), {}, [agentEntry(CHILD, [PRIVATE_TOOL])])
    expect(resultsOf(PRIVATE_TOOL)).toHaveLength(1)
    expect(engineFetch).not.toHaveBeenCalled()
    expect(resultsOf(FETCH_TOOL)).toEqual([refused])
  })

  it('keeps web access open for a parent and sub-agent that use the web only', async () => {
    scriptModel(PARENT, [[delegate], [fetchPage(UNLISTED)]])
    scriptModel(CHILD, [[search]])
    await runAgent(agentEntry(PARENT, [FETCH_TOOL], [CHILD]), {}, [agentEntry(CHILD, [SEARCH_TOOL])])
    expect(engineSearch).toHaveBeenCalledTimes(1)
    expect(fetchedUrls()).toEqual([UNLISTED])
  })

  it('starts every run with its own record', async () => {
    scriptModel(PARENT, [[readNotes]])
    await runAgent(agentEntry(PARENT, mixedTools))
    scriptModel(PARENT, [[fetchPage(UNLISTED)]])
    await runAgent(agentEntry(PARENT, mixedTools))
    expect(fetchedUrls()).toEqual([UNLISTED])
  })
})
