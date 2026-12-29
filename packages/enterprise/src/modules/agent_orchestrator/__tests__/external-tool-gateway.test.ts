import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const resolveRunAsForAgentMock = jest.fn()
const loadPrincipalAclMock = jest.fn()

jest.mock('../lib/identity/resolveRunAsForAgent', () => ({
  resolveRunAsForAgent: (...args: unknown[]) => resolveRunAsForAgentMock(...args),
}))
jest.mock('../lib/identity/resolveEffectiveToolAcl', () => ({
  loadPrincipalAcl: (...args: unknown[]) => loadPrincipalAclMock(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  findWithDecryption: (em: { find: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.find(entity, where),
}))
import type { McpToolCallAuditEntry } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/mcp-audit'
import type {
  McpToolContext,
  McpToolDefinition,
  ToolExecutionResult,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import type { ExecuteToolOptions } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/tool-executor'
import {
  buildExternalToolRateLimitKey,
  claimExternalToolCall,
  consumeExternalToolRunRateLimit,
  EXTERNAL_TOOL_CLAIM_STALE_GRACE_MS,
  createAgentExternalToolGateway,
  externalToolSpanId,
  resolveExternalToolPrincipal,
  resolveExternalToolRateLimitPerMinute,
  hashExternalToolIdempotencyKey,
  writeExternalToolCallRecord,
  type AgentExternalToolGatewayDeps,
  type AgentExternalToolRequest,
  type ExternalToolCallClaim,
  type ExternalToolCallRecord,
  type ExternalToolPrincipal,
  type ExternalToolProgressEvent,
  type StoredExternalToolCall,
} from '../lib/runtime/externalToolGateway'
import { AGENT_RUN_WAITING_EXTERNAL_STATUS } from '../data/entities'
import {
  externalToolRuntimeKey,
  isExternalToolRunCallable,
  loadExternalToolRun,
  type ExternalToolRun,
  type ExternalToolRunScope,
} from '../lib/runtime/externalToolRunAccess'
import { getAgentActorScope, isRuntimeAuditWriteActive } from '../lib/identity/agentWriteScope'
import { buildExternalRunState } from '../lib/runtime/externalRunState'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'
const SUBJECT_ID = '55555555-5555-4555-8555-555555555555'

const RUN: ExternalToolRun = {
  id: RUN_ID,
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  agentId: 'elevenlabs.voice_conversation',
  status: AGENT_RUN_WAITING_EXTERNAL_STATUS,
  runtime: 'external',
  externalRunner: 'elevenlabs',
  externalExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  workflowInstanceId: null,
  parentRunId: null,
}

const PRINCIPAL: ExternalToolPrincipal = {
  userId: 'agent-user-1',
  onBehalfOfUserId: null,
  features: ['customers.people.view'],
  isSuperAdmin: false,
}

function makeTool(overrides: Partial<McpToolDefinition> & Record<string, unknown> = {}): McpToolDefinition {
  return {
    name: 'bookings.find_slots',
    description: 'Find slots',
    inputSchema: {} as McpToolDefinition['inputSchema'],
    handler: async () => ({}),
    external: { expose: true, subjectFree: true },
    ...overrides,
  } as McpToolDefinition
}

function makeRequest(overrides: Partial<AgentExternalToolRequest> = {}): AgentExternalToolRequest {
  return {
    runId: RUN_ID,
    toolName: 'bookings.find_slots',
    args: { date: '2026-12-15' },
    allowedTools: ['bookings.find_slots'],
    idempotencyKey: 'key-1',
    scope: { tenantId: TENANT_ID, organizationId: ORG_ID, subject: { entityType: 'customers:person', id: SUBJECT_ID } },
    ...overrides,
  }
}

/** Mirrors the unique span index: the first claim of a deterministic span id wins, atomically. */
function claimInStore(stored: Map<string, StoredExternalToolCall>, claim: ExternalToolCallClaim): 'claimed' | 'taken' {
  if (stored.has(claim.externalSpanId)) return 'taken'
  stored.set(claim.externalSpanId, { replayable: false, result: null, pendingSince: claim.startedAt })
  return 'claimed'
}

function finishInStore(stored: Map<string, StoredExternalToolCall>, record: ExternalToolCallRecord): void {
  if (record.claimedExternalSpanId) stored.delete(record.claimedExternalSpanId)
  if (record.status === 'ok') stored.set(record.externalSpanId, { replayable: record.replayable, result: record.result })
}

type Harness = {
  deps: AgentExternalToolGatewayDeps
  executeTool: jest.Mock<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>
  records: ExternalToolCallRecord[]
  audits: McpToolCallAuditEntry[]
  progress: ExternalToolProgressEvent[]
  stored: Map<string, StoredExternalToolCall>
}

function makeHarness(options: {
  run?: ExternalToolRun | null
  principal?: ExternalToolPrincipal | null
  tool?: McpToolDefinition | undefined
  result?: ToolExecutionResult
  env?: Record<string, string | undefined>
  executeTool?: Harness['executeTool']
  stored?: Map<string, StoredExternalToolCall>
  inFlightCalls?: AgentExternalToolGatewayDeps['inFlightCalls']
} = {}): Harness {
  const records: ExternalToolCallRecord[] = []
  const audits: McpToolCallAuditEntry[] = []
  const progress: ExternalToolProgressEvent[] = []
  const stored = options.stored ?? new Map<string, StoredExternalToolCall>()
  const executeTool =
    options.executeTool ??
    jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>(
      async () => options.result ?? { success: true, result: { slots: ['10:00'] } },
    )
  let idCounter = 0
  const deps: AgentExternalToolGatewayDeps = {
    loadRun: async (runId: string, scope: ExternalToolRunScope) => {
      const run = options.run === undefined ? RUN : options.run
      if (!run) return null
      if (run.id !== runId || run.tenantId !== scope.tenantId || run.organizationId !== scope.organizationId) return null
      return run
    },
    resolvePrincipal: async () => (options.principal === undefined ? PRINCIPAL : options.principal),
    executeTool,
    loadTools: async () => undefined,
    getTool: () => ('tool' in options ? options.tool : makeTool()),
    findStoredCall: async (_run, externalSpanId) => stored.get(externalSpanId) ?? null,
    claimCall: async (claim) => claimInStore(stored, claim),
    recordCall: async (record) => {
      records.push(record)
      finishInStore(stored, record)
      return 'written'
    },
    inFlightCalls: options.inFlightCalls ?? new Map(),
    recordAudit: async (entry) => {
      audits.push(entry)
    },
    emitProgress: async (event) => {
      progress.push(event)
    },
    env: options.env ?? { OM_MCP_MUTATION_MODE: 'direct' },
    generateId: () => `id-${++idCounter}`,
  }
  return { deps, executeTool, records, audits, progress, stored }
}

function makeGateway(harness: Harness) {
  return createAgentExternalToolGateway({
    resolve: jest.fn((name: string) => name === 'em' ? { find: async () => [] } : undefined),
  } as never, harness.deps)
}

describe('agentExternalToolGateway', () => {
  it('runs an allow-listed tool on the external-runtime channel in the run scope as the agent principal', async () => {
    const harness = makeHarness()
    const result = await makeGateway(harness).execute(makeRequest())
    expect(result).toEqual({ ok: true, result: { slots: ['10:00'] } })
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
    const [toolName, args, context, options] = harness.executeTool.mock.calls[0]
    expect(toolName).toBe('bookings.find_slots')
    expect(args).toEqual({ date: '2026-12-15' })
    expect(context).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: 'agent-user-1',
      userFeatures: ['customers.people.view'],
      isSuperAdmin: false,
    })
    expect(options).toMatchObject({
      channel: 'external-runtime',
      mutationMode: 'direct',
      explicitDirectMode: true,
      externalScope: { runId: RUN_ID, runtimeKey: 'elevenlabs', subject: { entityType: 'customers:person', id: SUBJECT_ID } },
    })
  })

  it('records the call as a tool span, an audit row and run progress', async () => {
    const harness = makeHarness()
    await makeGateway(harness).execute(makeRequest())
    const keyHash = hashExternalToolIdempotencyKey('bookings.find_slots', 'key-1')
    expect(harness.records).toHaveLength(1)
    expect(harness.records[0]).toMatchObject({
      externalSpanId: externalToolSpanId(keyHash),
      toolName: 'bookings.find_slots',
      status: 'ok',
      replayable: true,
      errorCode: null,
      result: { slots: ['10:00'] },
    })
    expect(harness.audits).toHaveLength(1)
    expect(harness.audits[0]).toMatchObject({
      channel: 'external-runtime',
      principal: 'external_runtime',
      outcome: 'ok',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: RUN.agentId,
      agentRunId: RUN_ID,
      sessionUserId: 'agent-user-1',
    })
    expect(harness.progress.map((event) => event.phase)).toEqual(['started', 'finished'])
  })

  it('refuses a tool missing from the allow-list without executing it', async () => {
    const harness = makeHarness()
    const result = await makeGateway(harness).execute(makeRequest({ allowedTools: ['bookings.other'] }))
    expect(result).toEqual({ ok: false, error: 'tool_not_allowed' })
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(harness.records[0]).toMatchObject({ status: 'error', errorCode: 'tool_not_allowed', replayable: false })
    expect(harness.audits[0]).toMatchObject({ outcome: 'denied', errorCode: 'tool_not_allowed' })
  })

  it('treats a run of another tenant as not found', async () => {
    const harness = makeHarness()
    const result = await makeGateway(harness).execute(
      makeRequest({ scope: { tenantId: OTHER_TENANT_ID, organizationId: ORG_ID } }),
    )
    expect(result).toEqual({ ok: false, error: 'run_not_found' })
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(harness.records).toHaveLength(0)
    expect(harness.audits[0]).toMatchObject({ tenantId: OTHER_TENANT_ID, agentRunId: null, errorCode: 'run_not_found' })
  })

  it('refuses an unknown run id', async () => {
    const harness = makeHarness({ run: null })
    expect(await makeGateway(harness).execute(makeRequest())).toEqual({ ok: false, error: 'run_not_found' })
  })

  it.each(['running', 'ok', 'error', 'cancelled'] as const)('refuses a run in status %s', async (status) => {
    const harness = makeHarness({ run: { ...RUN, status } })
    expect(await makeGateway(harness).execute(makeRequest())).toEqual({ ok: false, error: 'run_not_active' })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('refuses a waiting run whose external_expires_at has passed', async () => {
    const harness = makeHarness({ run: { ...RUN, externalExpiresAt: new Date(Date.now() - 1_000) } })
    expect(await makeGateway(harness).execute(makeRequest())).toEqual({ ok: false, error: 'run_not_active' })
    expect(harness.executeTool).not.toHaveBeenCalled()
    expect(harness.audits[0]).toMatchObject({ errorCode: 'run_not_active' })
  })

  it('refuses a malformed request', async () => {
    const harness = makeHarness()
    expect(await makeGateway(harness).execute(makeRequest({ runId: 'not-a-uuid' }))).toEqual({
      ok: false,
      error: 'invalid_request',
    })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('refuses when the agent has no enabled principal', async () => {
    const harness = makeHarness({ principal: null })
    expect(await makeGateway(harness).execute(makeRequest())).toEqual({ ok: false, error: 'agent_principal_missing' })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('passes the mutation mode through and returns the executor refusal code only', async () => {
    const harness = makeHarness({
      env: { OM_MCP_MUTATION_MODE: 'approval' },
      tool: makeTool({ isMutation: true, external: { expose: true, subjectFree: true, allowMutation: true } }),
      result: {
        success: false,
        error: 'Tool "bookings.book" is a mutation and cannot run directly on this channel',
        errorCode: 'MUTATION_REQUIRES_APPROVAL',
      },
    })
    const result = await makeGateway(harness).execute(makeRequest())
    expect(result).toEqual({ ok: false, error: 'MUTATION_REQUIRES_APPROVAL' })
    expect(harness.executeTool.mock.calls[0][3]).toMatchObject({ mutationMode: 'approval', explicitDirectMode: false })
    expect(harness.audits[0]).toMatchObject({ outcome: 'mutation_denied', isMutation: true })
    expect(harness.records[0]).toMatchObject({ status: 'error', errorCode: 'MUTATION_REQUIRES_APPROVAL' })
  })

  it('passes a subject mismatch refusal through', async () => {
    const harness = makeHarness({
      result: { success: false, error: 'argument does not match', errorCode: 'SUBJECT_MISMATCH' },
    })
    const result = await makeGateway(harness).execute(makeRequest({ args: { personId: 'someone-else' } }))
    expect(result).toEqual({ ok: false, error: 'SUBJECT_MISMATCH' })
  })

  it('replays a repeated idempotency key without executing the tool again', async () => {
    const harness = makeHarness()
    const gateway = makeGateway(harness)
    const first = await gateway.execute(makeRequest())
    const second = await gateway.execute(makeRequest({ args: { date: '2026-12-15' } }))
    expect(first).toEqual({ ok: true, result: { slots: ['10:00'] } })
    expect(second).toEqual({ ok: true, result: { slots: ['10:00'] }, replayed: true })
    expect(harness.executeTool).toHaveBeenCalledTimes(1)
  })

  it('shares one in-flight execution between concurrent duplicates', async () => {
    let release: (value: ToolExecutionResult) => void = () => undefined
    const executeTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>(
      () => new Promise<ToolExecutionResult>((resolve) => {
        release = resolve
      }),
    )
    const harness = makeHarness({ executeTool })
    const gateway = makeGateway(harness)
    const first = gateway.execute(makeRequest({ idempotencyKey: 'concurrent' }))
    const second = gateway.execute(makeRequest({ idempotencyKey: 'concurrent' }))
    await new Promise((resolve) => setImmediate(resolve))
    release({ success: true, result: { booked: true } })
    expect(await first).toEqual({ ok: true, result: { booked: true } })
    expect(await second).toEqual({ ok: true, result: { booked: true } })
    expect(executeTool).toHaveBeenCalledTimes(1)
  })

  it('re-executes after a failed attempt with the same key', async () => {
    const harness = makeHarness({ result: { success: false, error: 'boom', errorCode: 'EXECUTION_ERROR' } })
    const gateway = makeGateway(harness)
    await gateway.execute(makeRequest({ idempotencyKey: 'retry-after-failure' }))
    await gateway.execute(makeRequest({ idempotencyKey: 'retry-after-failure' }))
    expect(harness.executeTool).toHaveBeenCalledTimes(2)
    expect(new Set(harness.records.map((record) => record.externalSpanId)).size).toBe(2)
  })

  it('refuses a duplicate whose stored result was too large to replay', async () => {
    const harness = makeHarness()
    const keyHash = hashExternalToolIdempotencyKey('bookings.find_slots', 'large')
    harness.stored.set(externalToolSpanId(keyHash), { replayable: false, result: { _truncated: true } })
    expect(await makeGateway(harness).execute(makeRequest({ idempotencyKey: 'large' }))).toEqual({
      ok: false,
      error: 'duplicate_call',
    })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('answers unavailable when the tool exceeds its time budget, and still records the late result', async () => {
    jest.useFakeTimers()
    try {
      let release: (value: ToolExecutionResult) => void = () => undefined
      const executeTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>(
        () => new Promise<ToolExecutionResult>((resolve) => {
          release = resolve
        }),
      )
      const harness = makeHarness({
        executeTool,
        tool: makeTool({ external: { expose: true, subjectFree: true, timeoutMs: 50 } }),
      })
      const pending = makeGateway(harness).execute(makeRequest({ idempotencyKey: 'slow' }))
      await jest.advanceTimersByTimeAsync(60)
      expect(await pending).toEqual({ ok: false, error: 'unavailable' })
      release({ success: true, result: { late: true } })
      await jest.advanceTimersByTimeAsync(0)
      expect(harness.records[0]).toMatchObject({ status: 'ok', result: { late: true } })
    } finally {
      jest.useRealTimers()
    }
  })

  it('runs read-only tools under the agent actor scope and writes outside it', async () => {
    const seen: Array<string | undefined> = []
    const executeTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>(
      async () => {
        seen.push(getAgentActorScope()?.agentUserId)
        return { success: true, result: null }
      },
    )
    const readHarness = makeHarness({ executeTool })
    await makeGateway(readHarness).execute(makeRequest({ idempotencyKey: 'read' }))
    const writeHarness = makeHarness({
      executeTool,
      tool: makeTool({ isMutation: true, external: { expose: true, subjectFree: true, allowMutation: true } }),
    })
    await makeGateway(writeHarness).execute(makeRequest({ idempotencyKey: 'write' }))
    expect(seen).toEqual(['agent-user-1', undefined])
  })

  it('executes one idempotency key once across independent gateways (replicas) sharing the durable store', async () => {
    let release: (value: ToolExecutionResult) => void = () => undefined
    const executeTool = jest.fn<Promise<ToolExecutionResult>, [string, unknown, McpToolContext, ExecuteToolOptions?]>(
      () => new Promise<ToolExecutionResult>((resolve) => {
        release = resolve
      }),
    )
    const stored = new Map<string, StoredExternalToolCall>()
    const replicaA = makeHarness({ executeTool, stored, inFlightCalls: new Map() })
    const replicaB = makeHarness({ executeTool, stored, inFlightCalls: new Map() })
    const mutation = makeTool({ isMutation: true, external: { expose: true, subjectFree: true, allowMutation: true } })
    replicaA.deps.getTool = () => mutation
    replicaB.deps.getTool = () => mutation
    const first = makeGateway(replicaA).execute(makeRequest({ idempotencyKey: 'replicas' }))
    const second = makeGateway(replicaB).execute(makeRequest({ idempotencyKey: 'replicas' }))
    await new Promise((resolve) => setImmediate(resolve))
    release({ success: true, result: { booked: true } })
    const results = await Promise.all([first, second])
    expect(executeTool).toHaveBeenCalledTimes(1)
    expect(results).toEqual(
      expect.arrayContaining([{ ok: true, result: { booked: true } }, { ok: false, error: 'call_in_progress' }]),
    )
    expect(await makeGateway(replicaB).execute(makeRequest({ idempotencyKey: 'replicas' }))).toEqual({
      ok: true,
      result: { booked: true },
      replayed: true,
    })
    expect(executeTool).toHaveBeenCalledTimes(1)
  })

  it('never executes while another process holds the claim, and refuses a stale claim as a duplicate', async () => {
    const harness = makeHarness({ tool: makeTool({ external: { expose: true, subjectFree: true, timeoutMs: 1_000 } }) })
    const gateway = makeGateway(harness)
    const freshKey = externalToolSpanId(hashExternalToolIdempotencyKey('bookings.find_slots', 'held'))
    harness.stored.set(freshKey, { replayable: false, result: null, pendingSince: new Date(Date.now() - 500) })
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'held' }))).toEqual({ ok: false, error: 'call_in_progress' })
    const staleKey = externalToolSpanId(hashExternalToolIdempotencyKey('bookings.find_slots', 'stale'))
    harness.stored.set(staleKey, {
      replayable: false,
      result: null,
      pendingSince: new Date(Date.now() - 1_000 - EXTERNAL_TOOL_CLAIM_STALE_GRACE_MS - 1),
    })
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'stale' }))).toEqual({ ok: false, error: 'duplicate_call' })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('does not execute when the durable claim cannot be written', async () => {
    const harness = makeHarness()
    harness.deps.claimCall = async () => {
      throw new Error('db down')
    }
    expect(await makeGateway(harness).execute(makeRequest({ idempotencyKey: 'claim-down' }))).toEqual({
      ok: false,
      error: 'unavailable',
    })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })
})

function makeRateLimiter(options: { degraded?: boolean } = {}) {
  const consumed = new Map<string, number>()
  const service = {
    consume: jest.fn(async (key: string, config: { points: number; keyPrefix?: string }) => {
      const bucket = `${config.keyPrefix}:${key}`
      const used = (consumed.get(bucket) ?? 0) + 1
      consumed.set(bucket, used)
      return {
        allowed: used <= config.points,
        remainingPoints: Math.max(0, config.points - used),
        msBeforeNext: 60000,
        consumedPoints: used,
        ...(options.degraded ? { degraded: true } : {}),
      }
    }),
  }
  const container = {
    hasRegistration: (name: string) => name === 'rateLimiterService',
    resolve: (name: string) => (name === 'rateLimiterService' ? service : undefined),
  }
  return { service, container }
}

describe('agentExternalToolGateway run rate limit', () => {
  function gatewayWithLimiter(harness: Harness, container: object) {
    return createAgentExternalToolGateway(container as never, harness.deps)
  }

  it('refuses calls over the per-run budget with RATE_LIMITED without executing them', async () => {
    const harness = makeHarness({ env: { OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: '2' } })
    const { container, service } = makeRateLimiter()
    const gateway = gatewayWithLimiter(harness, container)
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'rl-1' }))).toMatchObject({ ok: true })
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'rl-2' }))).toMatchObject({ ok: true })
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'rl-3' }))).toEqual({ ok: false, error: 'RATE_LIMITED' })
    expect(harness.executeTool).toHaveBeenCalledTimes(2)
    expect(service.consume).toHaveBeenLastCalledWith(buildExternalToolRateLimitKey(RUN), {
      points: 2,
      duration: 60,
      keyPrefix: 'agent_external_tool',
    })
    expect(harness.records.at(-1)).toMatchObject({ status: 'error', errorCode: 'RATE_LIMITED' })
    expect(harness.audits.at(-1)).toMatchObject({ outcome: 'denied', errorCode: 'RATE_LIMITED' })
  })

  it('does not count replays of an idempotent key', async () => {
    const harness = makeHarness({ env: { OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: '2' } })
    const { container, service } = makeRateLimiter()
    const gateway = gatewayWithLimiter(harness, container)
    await gateway.execute(makeRequest({ idempotencyKey: 'replay-1' }))
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'replay-1' }))).toMatchObject({ replayed: true })
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'replay-2' }))).toMatchObject({ ok: true })
    expect(service.consume).toHaveBeenCalledTimes(2)
  })

  it('checks the allow-list before consuming the budget', async () => {
    const harness = makeHarness({ env: { OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: '1' } })
    const { container, service } = makeRateLimiter()
    const gateway = gatewayWithLimiter(harness, container)
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'deny', allowedTools: [] }))).toEqual({
      ok: false,
      error: 'tool_not_allowed',
    })
    expect(service.consume).not.toHaveBeenCalled()
    expect(await gateway.execute(makeRequest({ idempotencyKey: 'allow' }))).toMatchObject({ ok: true })
  })

  it('fails closed with RATE_LIMIT_UNAVAILABLE when the limiter degrades', async () => {
    const harness = makeHarness()
    const { container } = makeRateLimiter({ degraded: true })
    expect(await gatewayWithLimiter(harness, container).execute(makeRequest({ idempotencyKey: 'degraded' }))).toEqual({
      ok: false,
      error: 'RATE_LIMIT_UNAVAILABLE',
    })
    expect(harness.executeTool).not.toHaveBeenCalled()
  })

  it('allows calls when no rate limiter is registered', async () => {
    const decision = await consumeExternalToolRunRateLimit(
      { hasRegistration: () => false, resolve: jest.fn() },
      RUN,
      {},
    )
    expect(decision).toEqual({ allowed: true })
  })

  it('reads the per-minute budget from the environment with a default of 30', () => {
    expect(resolveExternalToolRateLimitPerMinute({})).toBe(30)
    expect(resolveExternalToolRateLimitPerMinute({ OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: '45' })).toBe(45)
    expect(resolveExternalToolRateLimitPerMinute({ OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: '0' })).toBe(30)
    expect(resolveExternalToolRateLimitPerMinute({ OM_AGENT_EXTERNAL_TOOL_RATE_LIMIT_PER_MINUTE: 'abc' })).toBe(30)
  })
})

describe('isExternalToolRunCallable', () => {
  const NOW = Date.parse('2026-12-14T12:00:00.000Z')

  it('accepts only waiting_external before the deadline', () => {
    expect(isExternalToolRunCallable({ status: 'waiting_external', externalExpiresAt: new Date(NOW + 1_000) }, NOW)).toBe(true)
    expect(isExternalToolRunCallable({ status: 'waiting_external', externalExpiresAt: null }, NOW)).toBe(true)
    expect(isExternalToolRunCallable({ status: 'waiting_external', externalExpiresAt: new Date(NOW) }, NOW)).toBe(false)
    expect(isExternalToolRunCallable({ status: 'running', externalExpiresAt: new Date(NOW + 1_000) }, NOW)).toBe(false)
  })
})

describe('externalToolRuntimeKey', () => {
  it('prefers the registered runner over the runtime label', () => {
    expect(externalToolRuntimeKey({ externalRunner: 'elevenlabs', runtime: 'external' })).toBe('elevenlabs')
    expect(externalToolRuntimeKey({ externalRunner: null, runtime: 'external' })).toBe('external')
    expect(externalToolRuntimeKey({ externalRunner: null, runtime: null })).toBe('external')
  })
})

describe('writeExternalToolCallRecord', () => {
  function makeEm(existing = 0) {
    const created: Array<{ entity: string; data: Record<string, unknown> }> = []
    const flushScopes: boolean[] = []
    const em = {
      count: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => ('externalSpanId' in where ? existing : 3)),
      create: jest.fn((entity: { name: string }, data: Record<string, unknown>) => {
        created.push({ entity: entity.name, data })
        return data
      }),
      persist: jest.fn(),
      flush: jest.fn(async () => {
        flushScopes.push(isRuntimeAuditWriteActive())
      }),
    }
    return { em: em as unknown as EntityManager, created, flushScopes }
  }

  const record: ExternalToolCallRecord = {
    run: RUN,
    externalSpanId: 'external-tool:abc',
    toolName: 'bookings.find_slots',
    args: { date: '2026-12-15', apiKey: 'secret' },
    result: { slots: ['10:00'] },
    replayable: true,
    status: 'ok',
    errorCode: null,
    startedAt: new Date('2026-12-14T10:00:00.000Z'),
    endedAt: new Date('2026-12-14T10:00:00.250Z'),
    idempotencyKeyHash: 'abc',
  }

  it('appends a tool span and its tool call under the runtime-audit write scope', async () => {
    const { em, created, flushScopes } = makeEm()
    expect(await writeExternalToolCallRecord(em, record)).toBe('written')
    const span = created.find((entry) => entry.entity === 'AgentSpan')
    const toolCall = created.find((entry) => entry.entity === 'AgentToolCall')
    expect(span?.data).toMatchObject({
      agentRunId: RUN_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      kind: 'tool',
      sequence: 3,
      status: 'ok',
      durationMs: 250,
      externalSpanId: 'external-tool:abc',
    })
    expect(toolCall?.data).toMatchObject({
      spanId: span?.data.id,
      agentRunId: RUN_ID,
      toolName: 'bookings.find_slots',
      responseSummary: { slots: ['10:00'] },
      status: 'ok',
      latencyMs: 250,
    })
    expect(toolCall?.data.requestSummary).toEqual({ date: '2026-12-15', apiKey: '[redacted]' })
    expect(flushScopes).toEqual([true])
  })

  it('reports duplicate when the span id already exists', async () => {
    const { em, created } = makeEm(1)
    expect(await writeExternalToolCallRecord(em, record)).toBe('duplicate')
    expect(created).toHaveLength(0)
  })

  it('claims the deterministic span as an unfinished tool span before execution', async () => {
    const { em, created, flushScopes } = makeEm()
    const claim = {
      run: RUN,
      externalSpanId: 'external-tool:abc',
      toolName: 'bookings.find_slots',
      startedAt: record.startedAt,
      idempotencyKeyHash: 'abc',
    }
    expect(await claimExternalToolCall(em, claim)).toBe('claimed')
    expect(created).toHaveLength(1)
    expect(created[0].data).toMatchObject({ externalSpanId: 'external-tool:abc', endedAt: null, kind: 'tool' })
    expect(flushScopes).toEqual([true])
  })

  it('reports a claim lost to a concurrent insert on the unique span index as taken', async () => {
    const { em } = makeEm()
    ;(em as unknown as { flush: jest.Mock }).flush.mockRejectedValueOnce(
      new UniqueConstraintViolationException(new Error('duplicate key value violates unique constraint')),
    )
    const claim = {
      run: RUN,
      externalSpanId: 'external-tool:abc',
      toolName: 'bookings.find_slots',
      startedAt: record.startedAt,
      idempotencyKeyHash: 'abc',
    }
    expect(await claimExternalToolCall(em, claim)).toBe('taken')
  })

  it('finishes the claimed span in place; a failed call moves it off the deterministic id', async () => {
    const span: Record<string, unknown> = { id: 'span-claimed', externalSpanId: 'external-tool:abc', endedAt: null }
    const { em, created } = makeEm()
    ;(em as unknown as { findOne: jest.Mock }).findOne = jest.fn(async () => span)
    expect(
      await writeExternalToolCallRecord(em, {
        ...record,
        externalSpanId: 'external-tool:abc:retry-1',
        status: 'error',
        errorCode: 'EXECUTION_ERROR',
        replayable: false,
        claimedExternalSpanId: 'external-tool:abc',
      }),
    ).toBe('written')
    expect(span).toMatchObject({ externalSpanId: 'external-tool:abc:retry-1', status: 'error', durationMs: 250 })
    expect(created.map((entry) => entry.entity)).toEqual(['AgentToolCall'])
    expect(created[0].data.spanId).toBe('span-claimed')
  })
})

describe('external tool principal — stored on-behalf-of identity', () => {
  const container = {} as AwilixContainer

  beforeEach(() => {
    resolveRunAsForAgentMock.mockReset()
    loadPrincipalAclMock.mockReset()
    loadPrincipalAclMock.mockResolvedValue({ features: new Set(['customers.people.view']), isSuperAdmin: false })
  })

  it('loads the stored execution identity of a parked run', async () => {
    const row = {
      ...RUN,
      output: buildExternalRunState({
        userId: 'human-1',
        runAs: { agentUserId: 'agent-user-1', onBehalfOfUserId: 'human-1' },
      }),
    }
    const em = { findOne: jest.fn(async () => row) } as unknown as EntityManager
    const loaded = await loadExternalToolRun(em, RUN_ID, { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(loaded).toMatchObject({ userId: 'human-1', runAs: { agentUserId: 'agent-user-1', onBehalfOfUserId: 'human-1' } })
  })

  it('runs tools as the stored agent principal on behalf of the stored user, without re-resolving', async () => {
    const principal = await resolveExternalToolPrincipal(container, {
      ...RUN,
      userId: 'human-1',
      runAs: { agentUserId: 'agent-user-1', onBehalfOfUserId: 'human-1' },
    })
    expect(principal).toEqual({
      userId: 'agent-user-1',
      onBehalfOfUserId: 'human-1',
      features: ['customers.people.view'],
      isSuperAdmin: false,
    })
    expect(resolveRunAsForAgentMock).not.toHaveBeenCalled()
    expect(loadPrincipalAclMock).toHaveBeenCalledWith(
      container,
      RUN.agentId,
      'agent-user-1',
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: ORG_ID }),
    )
  })

  it('falls back to resolving the principal for the stored invoking user when no identity was stored', async () => {
    resolveRunAsForAgentMock.mockResolvedValue({ agentUserId: 'agent-user-1', onBehalfOfUserId: 'human-1' })
    const principal = await resolveExternalToolPrincipal(container, { ...RUN, userId: 'human-1', runAs: null })
    expect(principal).toMatchObject({ userId: 'agent-user-1', onBehalfOfUserId: 'human-1' })
    expect(resolveRunAsForAgentMock).toHaveBeenCalledWith(container, {
      agentId: RUN.agentId,
      ctx: { tenantId: TENANT_ID, organizationId: ORG_ID, userId: 'human-1' },
    })
  })

  it('returns no principal when the agent has none', async () => {
    resolveRunAsForAgentMock.mockResolvedValue(null)
    await expect(resolveExternalToolPrincipal(container, RUN)).resolves.toBeNull()
  })
})
