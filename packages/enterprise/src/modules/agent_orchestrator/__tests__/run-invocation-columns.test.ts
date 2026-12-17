/** @jest-environment node */
import { buildRunInvocationStamp, completeRun, createRun, failRun, type AgentRunCtx } from '../lib/runtime/persistence'
import { completeAgentRunCommand, createAgentRunCommand, failAgentRunCommand } from '../commands/runs'
import { integrityOutcomeFromChecks } from '../lib/guardrails/integrity/summary'
import { INTEGRITY_RULE_CHECK_KIND } from '../data/validators'

jest.mock('../events', () => ({ emitAgentOrchestratorEvent: jest.fn(async () => undefined) }))
jest.mock('../lib/crudCache', () => ({ invalidateAgentRunCache: jest.fn(async () => undefined) }))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const OTHER_USER = '44444444-4444-4444-8444-444444444444'
const PRINCIPAL = '55555555-5555-4555-8555-555555555555'

const baseCtx: AgentRunCtx = { tenantId: TENANT, organizationId: ORG, userId: USER }

describe('buildRunInvocationStamp', () => {
  it('defaults to the interactive user invoker and leaves the door columns empty', () => {
    expect(buildRunInvocationStamp(baseCtx)).toEqual({
      invokerKind: 'user',
      invokerUserId: USER,
      invokerApiKeyId: null,
      invokerOwnerUserId: null,
      principalId: null,
      principalUserId: null,
      onBehalfOfUserId: null,
      entryPoint: null,
      channel: null,
      correlationId: null,
    })
  })

  it('maps workflow and agent-token invokers and the principal the run executes under', () => {
    expect(
      buildRunInvocationStamp({
        ...baseCtx,
        invoker: { kind: 'workflow', actingUserId: OTHER_USER },
        runAs: { agentPrincipalId: PRINCIPAL, agentUserId: USER, onBehalfOfUserId: OTHER_USER },
        entryPoint: 'workflow',
      }),
    ).toMatchObject({
      invokerKind: 'workflow',
      invokerUserId: OTHER_USER,
      principalId: PRINCIPAL,
      principalUserId: USER,
      onBehalfOfUserId: OTHER_USER,
      entryPoint: 'workflow',
    })
    expect(
      buildRunInvocationStamp({
        ...baseCtx,
        invoker: { kind: 'agent_token', agentUserId: USER, onBehalfOfUserId: OTHER_USER, grantId: 'grant-1' },
      }),
    ).toMatchObject({ invokerKind: 'agent_token', invokerUserId: USER, invokerOwnerUserId: OTHER_USER })
  })

  it('keeps the channel only for ai-assistant doors and never stamps non-uuid ids or oversized correlation ids', () => {
    expect(buildRunInvocationStamp({ ...baseCtx, entryPoint: 'run_api', channel: 'chat' }).channel).toBeNull()
    expect(buildRunInvocationStamp({ ...baseCtx, entryPoint: 'tool', channel: 'mcp' }).channel).toBe('mcp')
    expect(buildRunInvocationStamp({ ...baseCtx, userId: 'system' }).invokerUserId).toBeNull()
    expect(buildRunInvocationStamp({ ...baseCtx, correlationId: 'x'.repeat(129) }).correlationId).toBeNull()
    expect(buildRunInvocationStamp({ ...baseCtx, correlationId: 'corr-1' }).correlationId).toBe('corr-1')
  })
})

describe('createRun', () => {
  it('forwards the invocation stamp, definition hash and capture level to runs.create', async () => {
    const execute = jest.fn(async () => ({ result: { runId: 'run-1' } }))
    await createRun({ execute } as never, {} as never, {
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'agent.one',
      input: {},
      definitionHash: `sha256:${'a'.repeat(64)}`,
      invocation: buildRunInvocationStamp({ ...baseCtx, entryPoint: 'run_api', correlationId: 'corr-1' }),
      captureLevel: 'metadata',
    })
    const [commandId, payload] = execute.mock.calls[0] as unknown as [string, { input: Record<string, unknown> }]
    expect(commandId).toBe('agent_orchestrator.runs.create')
    expect(payload.input).toMatchObject({
      definitionHash: `sha256:${'a'.repeat(64)}`,
      agentVersion: `sha256:${'a'.repeat(16)}`,
      captureLevel: 'metadata',
      invokerKind: 'user',
      invokerUserId: USER,
      entryPoint: 'run_api',
      correlationId: 'corr-1',
    })
    expect(payload.input).not.toHaveProperty('invocation')
  })
})

describe('agent_orchestrator.runs.create', () => {
  it('persists the promoted invocation columns on the run row', async () => {
    const created: Array<Record<string, unknown>> = []
    const em = {
      create: (_entity: unknown, data: Record<string, unknown>) => {
        const row = { id: 'run-1', ...data }
        created.push(row)
        return row
      },
      persist: () => undefined,
      flush: async () => undefined,
    }
    const container = { resolve: (name: string) => (name === 'em' ? { fork: () => em } : undefined) }
    await createAgentRunCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        agentId: 'agent.one',
        input: {},
        invokerKind: 'api_key',
        invokerApiKeyId: USER,
        invokerOwnerUserId: OTHER_USER,
        principalId: PRINCIPAL,
        entryPoint: 'run_api',
        correlationId: 'corr-1',
        definitionHash: `sha256:${'b'.repeat(64)}`,
        captureLevel: 'off',
      },
      { container } as never,
    )
    expect(created[0]).toMatchObject({
      invokerKind: 'api_key',
      invokerUserId: null,
      invokerApiKeyId: USER,
      invokerOwnerUserId: OTHER_USER,
      principalId: PRINCIPAL,
      principalUserId: null,
      entryPoint: 'run_api',
      channel: null,
      correlationId: 'corr-1',
      definitionHash: `sha256:${'b'.repeat(64)}`,
      captureLevel: 'off',
    })
  })
})

describe('integrity stamps at the terminal transition', () => {
  const RUN = '66666666-6666-4666-8666-666666666666'

  function runCommandEnv(row: Record<string, unknown>) {
    const em = { findOne: async () => row, flush: async () => undefined }
    return {
      container: { resolve: (name: string) => (name === 'em' ? { fork: () => em } : undefined) },
      auth: { tenantId: TENANT },
      selectedOrganizationId: ORG,
    }
  }

  it('derives the run-level integrity outcome from in-memory output checks', () => {
    const kind = Object.values(INTEGRITY_RULE_CHECK_KIND)[0]
    expect(integrityOutcomeFromChecks([])).toBeNull()
    expect(integrityOutcomeFromChecks([{ kind: 'schema', result: 'pass', evidence: null }])).toBeNull()
    expect(
      integrityOutcomeFromChecks([{ kind, result: 'warn', evidence: { ruleId: 'r1', outcome: 'needs_review' } }]),
    ).toBe('needs_review')
    expect(integrityOutcomeFromChecks([{ kind, result: 'pass', evidence: { ruleId: 'r1' } }])).toBe('clean')
  })

  it('forwards integrityOutcome and rawOutputKey through completeRun and failRun only when supplied', async () => {
    const execute = jest.fn(async () => ({ result: { runId: RUN } }))
    await completeRun({ execute } as never, {} as never, {
      runId: RUN,
      output: { kind: 'research', research: {} } as never,
      resultKind: 'research',
      integrityOutcome: 'repaired',
      rawOutputKey: 'raw/key-1',
    })
    await failRun({ execute } as never, {} as never, { runId: RUN, errorMessage: 'boom' })
    const calls = execute.mock.calls as unknown as Array<[string, { input: Record<string, unknown> }]>
    expect(calls[0][1].input).toMatchObject({ integrityOutcome: 'repaired', rawOutputKey: 'raw/key-1' })
    expect(calls[1][1].input).not.toHaveProperty('integrityOutcome')
    expect(calls[1][1].input).not.toHaveProperty('rawOutputKey')
  })

  it('runs.complete stamps the columns and runs.fail leaves them untouched when absent', async () => {
    const completed: Record<string, unknown> = { id: RUN, tenantId: TENANT, organizationId: ORG, agentId: 'agent.one' }
    await completeAgentRunCommand.execute(
      { runId: RUN, status: 'ok', output: {}, integrityOutcome: 'flagged', rawOutputKey: 'raw/key-2' },
      runCommandEnv(completed) as never,
    )
    expect(completed).toMatchObject({ integrityOutcome: 'flagged', rawOutputKey: 'raw/key-2' })

    const failed: Record<string, unknown> = {
      id: RUN,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'agent.one',
      integrityOutcome: 'clean',
      rawOutputKey: null,
    }
    await failAgentRunCommand.execute({ runId: RUN, errorMessage: 'boom' }, runCommandEnv(failed) as never)
    expect(failed).toMatchObject({ status: 'error', integrityOutcome: 'clean', rawOutputKey: null })

    await failAgentRunCommand.execute(
      { runId: RUN, errorMessage: 'blocked', integrityOutcome: 'needs_review' },
      runCommandEnv(failed) as never,
    )
    expect(failed.integrityOutcome).toBe('needs_review')
  })

  it('rejects an unknown integrity outcome', async () => {
    await expect(
      completeAgentRunCommand.execute(
        { runId: RUN, status: 'ok', integrityOutcome: 'bogus' as never },
        runCommandEnv({ id: RUN }) as never,
      ),
    ).rejects.toThrow()
  })
})
