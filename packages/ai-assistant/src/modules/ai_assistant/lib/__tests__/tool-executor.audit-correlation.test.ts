import { z } from 'zod'
import { createContainer, InjectionMode, asValue } from 'awilix'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { registerCommand } from '@open-mercato/shared/lib/commands/registry'
import { getAmbientAuditCorrelation } from '@open-mercato/shared/lib/commands/auditCorrelationScope'
import { executeTool } from '../tool-executor'
import type { AiToolDefinition, McpToolContext, McpToolDefinition } from '../types'

const mockRegisteredTools = new Map<string, McpToolDefinition>()

jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTool: (name: string) => mockRegisteredTools.get(name),
  }),
}))

function registerTool(definition: Partial<AiToolDefinition> & { name: string }): void {
  mockRegisteredTools.set(definition.name, {
    description: `${definition.name} description`,
    inputSchema: z.object({ id: z.string() }),
    handler: async () => ({ ok: true }),
    ...definition,
  } as McpToolDefinition)
}

function buildContext(extraContainer: Record<string, unknown> = {}): McpToolContext {
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    rbacService: asValue({}),
    ...Object.fromEntries(Object.entries(extraContainer).map(([k, v]) => [k, asValue(v)])),
  })
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: container as unknown as McpToolContext['container'],
    userFeatures: ['customers.*'],
    isSuperAdmin: false,
  }
}

describe('executeTool audit correlation', () => {
  beforeEach(() => {
    mockRegisteredTools.clear()
  })

  it('propagates correlation fields into ambient scope without fabricating handlerContext.auditCorrelation', async () => {
    let observedAmbient: Record<string, string> | null = null
    let observedAuditCorrelation: McpToolContext['auditCorrelation']
    registerTool({
      name: 'customers.update_person',
      isMutation: true,
      handler: async (_input, ctx) => {
        observedAmbient = getAmbientAuditCorrelation()
        observedAuditCorrelation = ctx.auditCorrelation
        return { updated: true }
      },
    })

    const result = await executeTool(
      'customers.update_person',
      { id: 'p-1' },
      buildContext(),
      {
        channel: 'mcp',
        mutationMode: 'direct',
        correlationId: 'corr-mcp-1',
        requester: { userId: 'req-user-1', apiKeyId: 'api-key-1' },
      },
    )

    expect(result).toEqual({ success: true, result: { updated: true } })
    expect(observedAmbient).toEqual({
      correlationId: 'corr-mcp-1',
      apiKeyId: 'api-key-1',
      requestedByUserId: 'req-user-1',
      channel: 'mcp',
    })
    expect(observedAuditCorrelation).toBeUndefined()
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('omits null and whitespace-only correlation fields and falls back past whitespace options', async () => {
    let observedAmbient: Record<string, string> | null = null
    let observedAuditCorrelation: McpToolContext['auditCorrelation']
    registerTool({
      name: 'customers.list_people',
      handler: async (_input, ctx) => {
        observedAmbient = getAmbientAuditCorrelation()
        observedAuditCorrelation = ctx.auditCorrelation
        return { items: [] }
      },
    })

    const context: McpToolContext = {
      ...buildContext(),
      correlationId: 'ctx-corr-fallback',
    }
    const result = await executeTool(
      'customers.list_people',
      { id: 'p-1' },
      context,
      {
        channel: 'tools-api',
        correlationId: '   ',
        requester: { userId: 'req-user-2', apiKeyId: null },
      },
    )

    expect(result.success).toBe(true)
    expect(observedAmbient).toEqual({
      correlationId: 'ctx-corr-fallback',
      requestedByUserId: 'req-user-2',
      channel: 'tools-api',
    })
    expect(observedAuditCorrelation).toBeUndefined()
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('preserves existing context.auditCorrelation and uses it as fallback for ambient scope', async () => {
    let observedAmbient: Record<string, string> | null = null
    let observedAuditCorrelation: McpToolContext['auditCorrelation']
    registerTool({
      name: 'customers.update_person',
      isMutation: true,
      handler: async (_input, ctx) => {
        observedAmbient = getAmbientAuditCorrelation()
        observedAuditCorrelation = ctx.auditCorrelation
        return { updated: true }
      },
    })

    const existingAuditCorrelation = {
      correlationId: 'pa-corr-9',
      apiKeyId: 'pa-key-9',
      pendingActionId: 'pa-id-9',
      requestedByUserId: 'pa-user-9',
    }
    const result = await executeTool(
      'customers.update_person',
      { id: 'p-1' },
      { ...buildContext(), auditCorrelation: existingAuditCorrelation },
      { mutationMode: 'direct' },
    )

    expect(result.success).toBe(true)
    expect(observedAmbient).toEqual(existingAuditCorrelation)
    expect(observedAuditCorrelation).toBe(existingAuditCorrelation)
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('leaves ambient scope and auditCorrelation unset when no correlation options are provided', async () => {
    let observedAmbient: Record<string, string> | null = { unexpected: 'yes' }
    let observedAuditCorrelation: McpToolContext['auditCorrelation']
    registerTool({
      name: 'customers.list_people',
      handler: async (_input, ctx) => {
        observedAmbient = getAmbientAuditCorrelation()
        observedAuditCorrelation = ctx.auditCorrelation
        return { items: [] }
      },
    })

    const result = await executeTool('customers.list_people', { id: 'p-1' }, buildContext())

    expect(result.success).toBe(true)
    expect(observedAmbient).toBeNull()
    expect(observedAuditCorrelation).toBeUndefined()
  })

  it('cleans up ambient scope when the tool handler throws', async () => {
    registerTool({
      name: 'customers.update_person',
      isMutation: true,
      handler: async () => {
        expect(getAmbientAuditCorrelation()).not.toBeNull()
        throw new Error('boom')
      },
    })

    const result = await executeTool(
      'customers.update_person',
      { id: 'p-1' },
      buildContext(),
      {
        channel: 'mcp',
        mutationMode: 'direct',
        correlationId: 'corr-err-1',
      },
    )

    expect(result).toMatchObject({ success: false, errorCode: 'EXECUTION_ERROR', error: 'boom' })
    expect(getAmbientAuditCorrelation()).toBeNull()
  })

  it('persists ambient correlation into action_logs via CommandBus without overwriting explicit ctx.auditCorrelation', async () => {
    const logMock = jest.fn(async () => ({ id: 'action-log-2' }))
    const commandId = 'test.tool_executor.audit_correlation'
    registerCommand({
      id: commandId,
      execute: jest.fn(async () => ({ ok: true })),
      buildLog: jest.fn(() => ({ actionLabel: 'Update', resourceKind: 'customers.person', resourceId: 'p-1' })),
    })

    registerTool({
      name: 'customers.update_person',
      isMutation: true,
      handler: async (_input, ctx) => {
        await new CommandBus().execute(commandId, {
          input: {},
          ctx: {
            container: ctx.container,
            auth: { sub: ctx.userId ?? 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
            organizationScope: null,
            selectedOrganizationId: 'org-1',
            organizationIds: ['org-1'],
            auditCorrelation: { agentRunId: 'ao-run-1' },
          },
        })
        return { updated: true }
      },
    })

    const result = await executeTool(
      'customers.update_person',
      { id: 'p-1' },
      buildContext({ actionLogService: { log: logMock } }),
      {
        channel: 'mcp',
        mutationMode: 'direct',
        correlationId: 'corr-cmd-1',
        requester: { userId: 'req-1', apiKeyId: 'key-cmd-1' },
      },
    )

    expect(result.success).toBe(true)
    expect(logMock).toHaveBeenCalledTimes(1)
    const logged = (logMock.mock.calls[0] as unknown[])[0] as { context?: { correlation?: Record<string, string> } }
    expect(logged.context?.correlation).toEqual({
      agentRunId: 'ao-run-1',
      correlationId: 'corr-cmd-1',
      apiKeyId: 'key-cmd-1',
      requestedByUserId: 'req-1',
      channel: 'mcp',
    })
  })
})
