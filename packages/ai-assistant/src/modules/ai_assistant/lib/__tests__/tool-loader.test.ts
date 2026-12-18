import { z } from 'zod'
import {
  applyAiToolOverrideEntries,
  loadAllModuleTools,
  loadModuleTools,
  registerGeneratedAiToolEntries,
  resetAllModuleToolsLoadForTests,
  type AiToolConfigEntry,
} from '../tool-loader'
import { toolRegistry } from '../tool-registry'
import type { AiToolDefinition } from '../types'
import { convertMcpToolsToAiSdk } from '../mcp-tool-adapter'
import type { InProcessMcpClient, ToolInfoWithSchema } from '../in-process-client'
import * as codeModeTools from '../codemode-tools'
import * as generatedRegistryLoader from '../generated-registry-loader'

function makeTool(name: string) {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: z.object({ q: z.string() }),
    requiredFeatures: [`${name}.view`],
    handler: async (input: { q: string }) => ({ echo: input.q, name }),
  }
}

describe('registerGeneratedAiToolEntries', () => {
  beforeEach(() => {
    toolRegistry.clear()
  })

  afterAll(() => {
    toolRegistry.clear()
  })

  it('registers tools from modules that populate ai-tools.ts', () => {
    const entries: AiToolConfigEntry[] = [
      { moduleId: 'search', tools: [makeTool('search_query'), makeTool('search_status')] },
    ]

    const registered = registerGeneratedAiToolEntries(entries)

    expect(registered).toBe(2)
    expect(toolRegistry.listToolsByModule('search')).toEqual([
      'search_query',
      'search_status',
    ])
    expect(toolRegistry.getTool('search_query')?.requiredFeatures).toEqual(['search_query.view'])
  })

  it('stays silent for modules without an ai-tools.ts (empty or missing tools)', () => {
    const entries: AiToolConfigEntry[] = [
      { moduleId: 'auth', tools: [] },
      { moduleId: 'catalog', tools: undefined as unknown as unknown[] },
    ]

    const registered = registerGeneratedAiToolEntries(entries)

    expect(registered).toBe(0)
    expect(toolRegistry.listToolNames()).toEqual([])
  })

  it('is idempotent — re-running does not duplicate registrations', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const entries: AiToolConfigEntry[] = [
      { moduleId: 'search', tools: [makeTool('search_query')] },
    ]

    registerGeneratedAiToolEntries(entries)
    registerGeneratedAiToolEntries(entries)

    expect(toolRegistry.listToolsByModule('search')).toEqual(['search_query'])
    expect(toolRegistry.listToolNames()).toEqual(['search_query'])
    warnSpy.mockRestore()
  })

  it('applies intentional overrides without reporting a duplicate registration', () => {
    const baseTool = makeTool('example.get_todo_summary')
    registerGeneratedAiToolEntries([{ moduleId: 'example', tools: [baseTool] }])
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    applyAiToolOverrideEntries([
      {
        moduleId: 'example',
        overrides: {
          [baseTool.name]: {
            ...baseTool,
            description: 'Tool replacement applied through the override layer',
          },
        },
      },
    ])

    expect(toolRegistry.getTool(baseTool.name)?.description).toBe(
      'Tool replacement applied through the override layer',
    )
    expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('Tool already registered')
    warnSpy.mockRestore()
  })

  it('skips malformed tool objects instead of throwing', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const entries: AiToolConfigEntry[] = [
      {
        moduleId: 'broken',
        tools: [
          { name: 'missing_handler', description: 'x', inputSchema: z.object({}) } as unknown,
          null as unknown,
          makeTool('ok_tool'),
        ],
      },
    ]

    const registered = registerGeneratedAiToolEntries(entries)

    expect(registered).toBe(1)
    expect(toolRegistry.getTool('ok_tool')).toBeDefined()
    expect(toolRegistry.getTool('missing_handler')).toBeUndefined()
    warnSpy.mockRestore()
  })

  it('isolates an entry that throws during registration so remaining modules still register', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const registerSpy = jest
      .spyOn(toolRegistry, 'registerTool')
      .mockImplementationOnce(() => {
        throw new Error('boom')
      })

    const entries: AiToolConfigEntry[] = [
      { moduleId: 'broken_mod', tools: [makeTool('broken_tool')] },
      { moduleId: 'healthy_mod', tools: [makeTool('healthy_tool')] },
    ]

    const registered = registerGeneratedAiToolEntries(entries)

    expect(registered).toBe(1)
    expect(toolRegistry.getTool('healthy_tool')).toBeDefined()
    registerSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('keeps tools resolvable through mcp-tool-adapter with identical shape', async () => {
    const entries: AiToolConfigEntry[] = [
      { moduleId: 'search', tools: [makeTool('search_query')] },
    ]
    registerGeneratedAiToolEntries(entries)

    const registered = toolRegistry.getTool('search_query')
    expect(registered).toBeDefined()
    if (!registered) return

    const mcpTools: ToolInfoWithSchema[] = [
      {
        name: registered.name,
        description: registered.description,
        inputSchema: registered.inputSchema,
      },
    ]

    const callToolMock = jest.fn(async () => ({ success: true, result: { ok: true } }))
    const fakeClient = { callTool: callToolMock } as unknown as InProcessMcpClient

    const aiSdkTools = convertMcpToolsToAiSdk(fakeClient, mcpTools)

    expect(Object.keys(aiSdkTools)).toEqual(['search_query'])
    const adapted = aiSdkTools.search_query as unknown as {
      description: string
      execute: (args: unknown) => Promise<string>
    }
    expect(adapted.description).toBe(registered.description)

    const out = await adapted.execute({ q: 'hello' })
    expect(callToolMock).toHaveBeenCalledWith('search_query', { q: 'hello' })
    expect(out).toContain('"ok": true')
  })
})

describe('loadModuleTools', () => {
  beforeEach(() => {
    toolRegistry.clear()
  })

  afterAll(() => {
    toolRegistry.clear()
  })

  it('keeps mcp and agentRef on loaded tools', () => {
    const outputSchema = z.object({ answer: z.string() })
    const agentTool: AiToolDefinition<{ q: string }> = {
      ...makeTool('agent_customers_account_assistant'),
      mcp: { expose: false, outputSchema },
      agentRef: { agentId: 'customers.account_assistant', engine: 'ai-assistant' },
    }

    loadModuleTools('customers', [agentTool])

    const loaded: AiToolDefinition | undefined = toolRegistry.getTool('agent_customers_account_assistant')
    expect(loaded?.mcp).toEqual({ expose: false, outputSchema })
    expect(loaded?.mcp?.outputSchema).toBe(outputSchema)
    expect(loaded?.agentRef).toEqual({ agentId: 'customers.account_assistant', engine: 'ai-assistant' })
  })
})

describe('loadAllModuleTools', () => {
  beforeEach(() => {
    toolRegistry.clear()
    resetAllModuleToolsLoadForTests()
    jest.restoreAllMocks()
  })

  afterEach(() => {
    toolRegistry.clear()
    resetAllModuleToolsLoadForTests()
    jest.restoreAllMocks()
  })

  it('shares one load across concurrent and sequential callers', async () => {
    const codeModeSpy = jest.spyOn(codeModeTools, 'loadCodeModeTools').mockResolvedValue(2)
    const routeManifestSpy = jest
      .spyOn(generatedRegistryLoader, 'ensureApiRouteManifestsRegistered')
      .mockResolvedValue(0)
    jest.spyOn(generatedRegistryLoader, 'findGeneratedFile').mockReturnValue(null)
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    const firstLoad = loadAllModuleTools()
    const concurrentLoad = loadAllModuleTools()

    expect(concurrentLoad).toBe(firstLoad)
    await Promise.all([firstLoad, concurrentLoad])
    expect(loadAllModuleTools()).toBe(firstLoad)
    await loadAllModuleTools()

    expect(codeModeSpy).toHaveBeenCalledTimes(1)
    expect(routeManifestSpy).toHaveBeenCalledTimes(1)
    expect(toolRegistry.listToolNames()).toEqual(['context_whoami'])
    expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('Tool already registered')
  })
})
