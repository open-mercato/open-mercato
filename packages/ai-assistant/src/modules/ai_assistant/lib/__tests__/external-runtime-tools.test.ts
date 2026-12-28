import { z } from 'zod'
import type { AiToolDefinition, McpToolDefinition } from '../types'

const mockLoadAllModuleTools = jest.fn(async () => undefined)
const mockWarn = jest.fn()

jest.mock('../tool-loader', () => ({
  loadAllModuleTools: () => mockLoadAllModuleTools(),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const logger = {
    warn: (...args: unknown[]) => mockWarn(...args),
    info: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
    child: () => logger,
  }
  return { createLogger: () => logger }
})

import { listExternalRuntimeTools } from '../external-runtime-tools'
import { registerMcpTool, toolRegistry } from '../tool-registry'
import {
  EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS,
  EXTERNAL_RUNTIME_MAX_TIMEOUT_MS,
  resolveExternalRuntimeTimeoutMs,
} from '../external-runtime-exposure'

function register(definition: Partial<AiToolDefinition> & { name: string }): void {
  registerMcpTool(
    {
      description: `${definition.name} description`,
      inputSchema: z.object({ personId: z.string(), note: z.string().optional() }),
      handler: async () => ({}),
      ...definition,
    } as McpToolDefinition,
    { moduleId: 'test' },
  )
}

describe('listExternalRuntimeTools', () => {
  beforeEach(() => {
    toolRegistry.clear()
    mockLoadAllModuleTools.mockClear()
    mockWarn.mockClear()
    register({
      name: 'customers.get_person_brief',
      displayName: 'Person brief',
      requiredFeatures: ['customers.people.view'],
      external: { expose: true, subjectArg: 'personId', description: 'Read the caller profile', timeoutMs: 5000 },
    })
    register({
      name: 'customers.add_call_note',
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
      external: { expose: true, allowMutation: true, subjectArg: 'personId' },
    })
    register({
      name: 'customers.update_status',
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
      external: { expose: true, subjectArg: 'personId' },
    })
    register({
      name: 'scheduling.list_free_slots',
      inputSchema: z.object({ day: z.string() }),
      requiredFeatures: ['scheduling.view'],
      external: { expose: true, subjectFree: true, timeoutMs: 999999 },
    })
    register({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    register({ name: 'customers.no_subject', external: { expose: true } })
    register({
      name: 'customers.agent.run',
      external: { expose: true, subjectFree: true },
      agentRef: { agentId: 'customers.agent', engine: 'ai-assistant' },
    })
  })

  it('awaits tool loading and lists only exposed tools, sorted by name', async () => {
    const tools = await listExternalRuntimeTools()
    expect(mockLoadAllModuleTools).toHaveBeenCalledTimes(1)
    expect(tools.map((tool) => tool.name)).toEqual([
      'customers.add_call_note',
      'customers.get_person_brief',
      'customers.update_status',
      'scheduling.list_free_slots',
    ])
  })

  it('builds descriptors with the external description, timeout and stripped subject argument', async () => {
    const tools = await listExternalRuntimeTools()
    const brief = tools.find((tool) => tool.name === 'customers.get_person_brief')
    expect(brief).toMatchObject({
      displayName: 'Person brief',
      description: 'Read the caller profile',
      isMutation: false,
      mutationAllowed: false,
      requiredFeatures: ['customers.people.view'],
      timeoutMs: 5000,
      subjectArg: 'personId',
    })
    const properties = brief?.inputJsonSchema.properties as Record<string, unknown>
    expect(Object.keys(properties)).toEqual(['note'])
    expect(brief?.inputJsonSchema.required ?? []).not.toContain('personId')
  })

  it('reports mutation opt-in and subject-free tools', async () => {
    const tools = await listExternalRuntimeTools()
    expect(tools.find((tool) => tool.name === 'customers.add_call_note')).toMatchObject({
      isMutation: true,
      mutationAllowed: true,
      description: 'customers.add_call_note description',
      timeoutMs: EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS,
    })
    expect(tools.find((tool) => tool.name === 'customers.update_status')).toMatchObject({
      isMutation: true,
      mutationAllowed: false,
    })
    const slots = tools.find((tool) => tool.name === 'scheduling.list_free_slots')
    expect(slots).toMatchObject({ subjectArg: null, timeoutMs: EXTERNAL_RUNTIME_MAX_TIMEOUT_MS })
    expect(slots?.inputJsonSchema.required).toEqual(['day'])
  })

  it('filters by wildcard-aware features', async () => {
    const tools = await listExternalRuntimeTools({ userFeatures: ['customers.people.*'] })
    expect(tools.map((tool) => tool.name)).toEqual([
      'customers.add_call_note',
      'customers.get_person_brief',
      'customers.update_status',
    ])
  })

  it('filters out every gated tool for a principal without features', async () => {
    expect(await listExternalRuntimeTools({ userFeatures: [] })).toEqual([])
  })

  it('keeps every exposed tool for a super admin', async () => {
    const tools = await listExternalRuntimeTools({ userFeatures: [], isSuperAdmin: true })
    expect(tools).toHaveLength(4)
  })

  it('warns at registration for opted-in tools that stay hidden', () => {
    const reasons = mockWarn.mock.calls.map(([, meta]) => meta)
    expect(reasons).toEqual(
      expect.arrayContaining([
        { toolName: 'customers.no_subject', reason: 'missing_subject_declaration' },
        { toolName: 'customers.agent.run', reason: 'agent_tool' },
      ]),
    )
    expect(reasons.some((meta) => meta.toolName === 'customers.list_people')).toBe(false)
    expect(reasons.some((meta) => meta.toolName === 'customers.get_person_brief')).toBe(false)
  })
})

describe('resolveExternalRuntimeTimeoutMs', () => {
  it.each<[number | undefined, number]>([
    [undefined, EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS],
    [0, EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS],
    [-5, EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS],
    [Number.NaN, EXTERNAL_RUNTIME_DEFAULT_TIMEOUT_MS],
    [1500, 1500],
    [60000, EXTERNAL_RUNTIME_MAX_TIMEOUT_MS],
  ])('maps %s to %s', (timeoutMs, expected) => {
    const tool = {
      name: 'x',
      description: 'x',
      inputSchema: z.object({}),
      handler: async () => ({}),
      external: { expose: true, subjectFree: true, timeoutMs },
    } as AiToolDefinition
    expect(resolveExternalRuntimeTimeoutMs(tool as McpToolDefinition)).toBe(expected)
  })
})
