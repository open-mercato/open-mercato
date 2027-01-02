import { z } from 'zod'
import { executeTool, type ExecuteToolOptions } from '../tool-executor'
import { mapToolResultToAuditOutcome } from '../mcp-audit'
import type { AiToolDefinition, AiToolExternalScope, McpToolContext, McpToolDefinition } from '../types'

const mockRegisteredTools = new Map<string, McpToolDefinition>()
const mockCheckAgentToolRateLimit = jest.fn()
const mockPrepareRawToolMutation = jest.fn()

jest.mock('../tool-registry', () => ({
  getToolRegistry: () => ({
    getTool: (name: string) => mockRegisteredTools.get(name),
  }),
}))

jest.mock('../agent-tool-rate-limit', () => ({
  checkAgentToolRateLimit: (...args: unknown[]) => mockCheckAgentToolRateLimit(...args),
}))

jest.mock('../prepare-mutation', () => {
  const actual = jest.requireActual('../prepare-mutation')
  return {
    ...actual,
    prepareRawToolMutation: (...args: unknown[]) => mockPrepareRawToolMutation(...args),
  }
})

const SUBJECT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'

const SCOPE: AiToolExternalScope = {
  runId: 'run-1',
  runtimeKey: 'elevenlabs',
  subject: { entityType: 'customers:person', id: SUBJECT_ID },
}

const handler = jest.fn(async (input: unknown, context: McpToolContext) => ({ input, context }))

function registerTool(definition: Partial<AiToolDefinition> & { name: string }): void {
  mockRegisteredTools.set(definition.name, {
    description: `${definition.name} description`,
    inputSchema: z.object({ personId: z.string() }),
    requiredFeatures: ['customers.people.view'],
    handler,
    ...definition,
  } as McpToolDefinition)
}

function buildContext(overrides: Partial<McpToolContext> = {}): McpToolContext {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container: { resolve: () => ({}) } as unknown as McpToolContext['container'],
    userFeatures: ['customers.*'],
    isSuperAdmin: false,
    ...overrides,
  }
}

function externalOptions(overrides: Partial<ExecuteToolOptions> = {}): ExecuteToolOptions {
  return { channel: 'external-runtime', externalScope: SCOPE, ...overrides }
}

const READ_TOOL = 'customers.get_person_brief'
const FREE_TOOL = 'scheduling.list_free_slots'
const WRITE_TOOL = 'customers.add_call_note'

describe('executeTool external-runtime channel gate', () => {
  beforeEach(() => {
    mockRegisteredTools.clear()
    handler.mockClear()
    mockCheckAgentToolRateLimit.mockReset().mockResolvedValue({ allowed: true })
    mockPrepareRawToolMutation.mockReset()
    registerTool({ name: READ_TOOL, external: { expose: true, subjectArg: 'personId' } })
    registerTool({
      name: FREE_TOOL,
      inputSchema: z.object({ day: z.string() }),
      requiredFeatures: ['scheduling.view'],
      external: { expose: true, subjectFree: true },
    })
    registerTool({
      name: WRITE_TOOL,
      inputSchema: z.object({ personId: z.string(), note: z.string() }),
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
      external: { expose: true, allowMutation: true, subjectArg: 'personId' },
    })
  })

  describe('lookup and exposure', () => {
    it('returns NOT_FOUND for an unknown tool', async () => {
      const result = await executeTool('missing.tool', {}, buildContext(), externalOptions())
      expect(result.errorCode).toBe('NOT_FOUND')
    })

    it.each<[string, Partial<AiToolDefinition>]>([
      ['no external block', {}],
      ['expose false', { external: { expose: false, subjectFree: true } }],
      ['no subject declaration', { external: { expose: true } }],
      ['both subject declarations', { external: { expose: true, subjectArg: 'personId', subjectFree: true } }],
      ['blank subjectArg', { external: { expose: true, subjectArg: '  ' } }],
      [
        'agent tool',
        {
          external: { expose: true, subjectFree: true },
          agentRef: { agentId: 'customers.account_assistant', engine: 'ai-assistant' },
        },
      ],
    ])('refuses a tool with %s as NOT_EXPOSED before the ACL check', async (_label, overrides) => {
      registerTool({ name: 'customers.hidden', requiredFeatures: ['other.feature'], ...overrides })
      const result = await executeTool('customers.hidden', { personId: SUBJECT_ID }, buildContext(), externalOptions())
      expect(result).toMatchObject({ success: false, errorCode: 'NOT_EXPOSED' })
      expect(handler).not.toHaveBeenCalled()
    })
  })

  it('returns UNAUTHORIZED when the principal lacks the required feature', async () => {
    const result = await executeTool(
      READ_TOOL,
      {},
      buildContext({ userFeatures: ['sales.*'] }),
      externalOptions(),
    )
    expect(result.errorCode).toBe('UNAUTHORIZED')
    expect(handler).not.toHaveBeenCalled()
  })

  describe('subject pin', () => {
    it('checks a declared entity type before passing the subject to the handler', async () => {
      registerTool({
        name: READ_TOOL,
        external: { expose: true, subjectArg: 'personId', subjectEntityType: 'customers:person' },
      })

      const result = await executeTool(READ_TOOL, {}, buildContext(), externalOptions({
        externalScope: { ...SCOPE, subject: { entityType: 'customers:company', id: SUBJECT_ID } },
      }))

      expect(result).toMatchObject({ success: false, errorCode: 'SUBJECT_MISMATCH' })
      expect(handler).not.toHaveBeenCalled()
      await expect(executeTool(READ_TOOL, {}, buildContext(), externalOptions())).resolves.toMatchObject({ success: true })
      expect(handler.mock.calls[0][0]).toEqual({ personId: SUBJECT_ID })
    })

    it('fills an absent subject argument from the scope', async () => {
      const result = await executeTool(READ_TOOL, {}, buildContext(), externalOptions())
      expect(result.success).toBe(true)
      expect(handler.mock.calls[0][0]).toEqual({ personId: SUBJECT_ID })
    })

    it('fills a missing argument object from the scope', async () => {
      const result = await executeTool(READ_TOOL, undefined, buildContext(), externalOptions())
      expect(result.success).toBe(true)
      expect(handler.mock.calls[0][0]).toEqual({ personId: SUBJECT_ID })
    })

    it('accepts an equal subject argument', async () => {
      const result = await executeTool(READ_TOOL, { personId: SUBJECT_ID }, buildContext(), externalOptions())
      expect(result.success).toBe(true)
    })

    it('refuses a different subject argument', async () => {
      const result = await executeTool(READ_TOOL, { personId: OTHER_ID }, buildContext(), externalOptions())
      expect(result).toMatchObject({ success: false, errorCode: 'SUBJECT_MISMATCH' })
      expect(handler).not.toHaveBeenCalled()
    })

    it('refuses when the scope has no subject', async () => {
      const result = await executeTool(
        READ_TOOL,
        { personId: SUBJECT_ID },
        buildContext(),
        externalOptions({ externalScope: { runId: 'run-1', runtimeKey: 'elevenlabs' } }),
      )
      expect(result.errorCode).toBe('SUBJECT_MISMATCH')
    })

    it('refuses when no scope is passed at all', async () => {
      const result = await executeTool(READ_TOOL, {}, buildContext(), { channel: 'external-runtime' })
      expect(result.errorCode).toBe('SUBJECT_MISMATCH')
    })

    it('refuses non-object arguments for a subject tool', async () => {
      const result = await executeTool(READ_TOOL, ['x'], buildContext(), externalOptions())
      expect(result.errorCode).toBe('SUBJECT_MISMATCH')
    })

    it('does not pin subject-free tools', async () => {
      const result = await executeTool(
        FREE_TOOL,
        { day: '2026-12-12' },
        buildContext({ userFeatures: ['scheduling.view'] }),
        externalOptions({ externalScope: { runId: 'run-1', runtimeKey: 'elevenlabs' } }),
      )
      expect(result.success).toBe(true)
      expect(handler.mock.calls[0][0]).toEqual({ day: '2026-12-12' })
    })
  })

  it('validates the pinned arguments', async () => {
    const result = await executeTool(FREE_TOOL, { day: 5 }, buildContext({ isSuperAdmin: true }), externalOptions())
    expect(result.errorCode).toBe('VALIDATION_ERROR')
    expect(handler).not.toHaveBeenCalled()
  })

  describe('writes', () => {
    const writeArgs = { note: 'Called back' }

    it('refuses a mutation tool without allowMutation', async () => {
      registerTool({
        name: WRITE_TOOL,
        inputSchema: z.object({ personId: z.string(), note: z.string() }),
        isMutation: true,
        external: { expose: true, subjectArg: 'personId' },
      })
      const result = await executeTool(
        WRITE_TOOL,
        writeArgs,
        buildContext(),
        externalOptions({ mutationMode: 'direct', explicitDirectMode: true }),
      )
      expect(result).toMatchObject({ success: false, errorCode: 'MUTATION_NOT_ALLOWED' })
      expect(handler).not.toHaveBeenCalled()
    })

    it.each<[string, AiToolDefinition['isDestructive']]>([
      ['static true', true],
      ['predicate returning true', () => true],
      [
        'throwing predicate',
        () => {
          throw new Error('boom')
        },
      ],
    ])('refuses a destructive tool (%s)', async (_label, isDestructive) => {
      registerTool({
        name: WRITE_TOOL,
        inputSchema: z.object({ personId: z.string(), note: z.string() }),
        isMutation: true,
        isDestructive,
        external: { expose: true, allowMutation: true, subjectArg: 'personId' },
      })
      const result = await executeTool(
        WRITE_TOOL,
        writeArgs,
        buildContext(),
        externalOptions({ mutationMode: 'direct', explicitDirectMode: true }),
      )
      expect(result.errorCode).toBe('MUTATION_NOT_ALLOWED')
      expect(handler).not.toHaveBeenCalled()
    })

    it('runs a write whose destructive predicate returns false', async () => {
      registerTool({
        name: WRITE_TOOL,
        inputSchema: z.object({ personId: z.string(), note: z.string() }),
        isMutation: true,
        isDestructive: () => false,
        external: { expose: true, allowMutation: true, subjectArg: 'personId' },
      })
      const result = await executeTool(
        WRITE_TOOL,
        writeArgs,
        buildContext(),
        externalOptions({ mutationMode: 'direct', explicitDirectMode: true }),
      )
      expect(result.success).toBe(true)
    })

    it.each<[string, Partial<ExecuteToolOptions>]>([
      ['absent mode', {}],
      ['absent mode with explicitDirectMode', { explicitDirectMode: true }],
      ['direct without explicitDirectMode', { mutationMode: 'direct' }],
      ['direct with explicitDirectMode false', { mutationMode: 'direct', explicitDirectMode: false }],
      ['deny', { mutationMode: 'deny', explicitDirectMode: true }],
      ['approval', { mutationMode: 'approval', explicitDirectMode: true }],
    ])('refuses an allowed write with %s and never queues', async (_label, overrides) => {
      const result = await executeTool(WRITE_TOOL, writeArgs, buildContext(), externalOptions(overrides))
      expect(result).toMatchObject({ success: false, errorCode: 'MUTATION_REQUIRES_APPROVAL' })
      expect(result.pendingApproval).toBeUndefined()
      expect(mockPrepareRawToolMutation).not.toHaveBeenCalled()
      expect(handler).not.toHaveBeenCalled()
    })

    it('runs an allowed write only with explicit direct mode', async () => {
      const result = await executeTool(
        WRITE_TOOL,
        writeArgs,
        buildContext(),
        externalOptions({ mutationMode: 'direct', explicitDirectMode: true }),
      )
      expect(result.success).toBe(true)
      expect(handler.mock.calls[0][0]).toEqual({ personId: SUBJECT_ID, note: 'Called back' })
    })
  })

  describe('rate limit', () => {
    beforeEach(() => {
      registerTool({
        name: 'search',
        inputSchema: z.object({ code: z.string() }),
        requiredFeatures: [],
        external: { expose: true, subjectFree: true },
      })
    })

    it('applies the expensive-tool limiter on the channel', async () => {
      mockCheckAgentToolRateLimit.mockResolvedValue({ allowed: false, reason: 'rate_limited', retryAfterSeconds: 7 })
      const result = await executeTool('search', { code: 'x' }, buildContext(), externalOptions())
      expect(result).toMatchObject({ success: false, errorCode: 'RATE_LIMITED', retryAfterSeconds: 7 })
      expect(mockCheckAgentToolRateLimit).toHaveBeenCalledTimes(1)
    })

    it('fails closed when the limiter is unavailable', async () => {
      mockCheckAgentToolRateLimit.mockResolvedValue({ allowed: false, reason: 'unavailable' })
      const result = await executeTool('search', { code: 'x' }, buildContext(), externalOptions())
      expect(result.errorCode).toBe('RATE_LIMIT_UNAVAILABLE')
    })

    it('does not consult the limiter for ordinary tools', async () => {
      await executeTool(READ_TOOL, {}, buildContext(), externalOptions())
      expect(mockCheckAgentToolRateLimit).not.toHaveBeenCalled()
    })
  })

  describe('handler context', () => {
    it('carries the server-built externalScope and channel to the handler', async () => {
      await executeTool(READ_TOOL, {}, buildContext(), externalOptions({ mutationMode: 'deny' }))
      const context = handler.mock.calls[0][1]
      expect(context.channel).toBe('external-runtime')
      expect(context.externalScope).toEqual(SCOPE)
      expect(context.mutationMode).toBe('deny')
    })

    it('drops a context-supplied externalScope when options carry none', async () => {
      const forged: AiToolExternalScope = { runId: 'forged', runtimeKey: 'x', subject: { entityType: 'e', id: OTHER_ID } }
      registerTool({ name: FREE_TOOL, inputSchema: z.object({}), requiredFeatures: [], external: { expose: true, subjectFree: true } })
      await executeTool(FREE_TOOL, {}, buildContext({ externalScope: forged }), { channel: 'external-runtime' })
      expect(handler.mock.calls[0][1]).not.toHaveProperty('externalScope')
    })
  })

  describe('audit outcome mapping', () => {
    it.each([
      ['NOT_EXPOSED', 'denied'],
      ['SUBJECT_MISMATCH', 'denied'],
      ['MUTATION_NOT_ALLOWED', 'mutation_denied'],
    ] as const)('maps %s to %s', (errorCode, outcome) => {
      expect(mapToolResultToAuditOutcome({ success: false, errorCode })).toBe(outcome)
    })
  })
})

describe('executeTool other channels are unchanged by external options', () => {
  beforeEach(() => {
    mockRegisteredTools.clear()
    handler.mockClear()
    mockCheckAgentToolRateLimit.mockReset().mockResolvedValue({ allowed: true })
    registerTool({ name: 'customers.plain', requiredFeatures: ['customers.people.view'] })
    registerTool({
      name: 'customers.plain_write',
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
    })
  })

  it.each<ExecuteToolOptions['channel']>([undefined, 'agent', 'mcp', 'tools-api'])(
    'runs a tool without an external opt-in on the %s channel',
    async (channel) => {
      const result = await executeTool('customers.plain', { personId: OTHER_ID }, buildContext(), { channel })
      expect(result.success).toBe(true)
      expect(handler.mock.calls[0][0]).toEqual({ personId: OTHER_ID })
    },
  )

  it.each<ExecuteToolOptions['channel']>(['mcp', 'tools-api'])(
    'denies writes by default on the %s channel',
    async (channel) => {
      const result = await executeTool('customers.plain_write', { personId: OTHER_ID }, buildContext(), { channel })
      expect(result.success).toBe(false)
      expect(handler).not.toHaveBeenCalled()
    },
  )

  it('does not copy externalScope from options on the mcp channel', async () => {
    await executeTool('customers.plain', { personId: OTHER_ID }, buildContext(), {
      channel: 'mcp',
      externalScope: SCOPE,
    })
    expect(handler.mock.calls[0][1]).not.toHaveProperty('externalScope')
  })

  it('honors per-tool resolved direct mode on external-runtime even when global default is approval', async () => {
    registerTool({
      name: 'customers.external_write',
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
      external: { expose: true, allowMutation: true, subjectArg: 'personId' },
    })
    const allowed = await executeTool('customers.external_write', {}, buildContext(), {
      channel: 'external-runtime',
      mutationMode: 'direct',
      explicitDirectMode: true,
      externalScope: SCOPE,
    })
    expect(allowed.success).toBe(true)

    const revoked = await executeTool('customers.external_write', {}, buildContext(), {
      channel: 'external-runtime',
      mutationMode: 'approval',
      explicitDirectMode: false,
      externalScope: SCOPE,
    })
    expect(revoked).toMatchObject({ success: false, errorCode: 'MUTATION_REQUIRES_APPROVAL' })
  })
})
