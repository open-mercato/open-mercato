/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

const registeredEntries = new Map<string, AgentRegistryEntry>()
const existingRuns: Array<Record<string, unknown>> = []

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
  getAgentEntry: (id: string) => registeredEntries.get(id),
  listAgentEntries: () => [...registeredEntries.values()],
}))
jest.mock('../lib/identity/resolveRunAsForAgent', () => ({
  resolveRunAsForAgent: jest.fn(async () => null),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))

import { AgentWorkflowBridgeService } from '../lib/runtime/invokeAgentForWorkflow'
import { ExternalRuntimeNotDeferrableError } from '../lib/runtime/errors'
import { buildExternalRunState } from '../lib/runtime/externalRunState'
import { AgentExternalRunServiceImpl } from '../lib/runtime/agentExternalRunService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INSTANCE = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '33333333-3333-4333-8333-333333333333'

const em = {
  fork: () => em,
  findOne: async (_entity: unknown, where: Record<string, unknown>) =>
    existingRuns.find((row) => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null,
}

const agentRuntime = { run: jest.fn() }
const dispositionService = { dispose: jest.fn() }

function bridge() {
  return new AgentWorkflowBridgeService({
    container: { resolve: (name: string) => (name === 'em' ? em : undefined) } as unknown as AwilixContainer,
    agentRuntime: agentRuntime as never,
    dispositionService: dispositionService as never,
  })
}

function args(deferrable?: boolean) {
  return {
    agentId: 'test.voice',
    input: { subject: 'x' },
    onResult: { alwaysAsk: true as const },
    ctx: {
      tenantId: TENANT,
      organizationId: ORG,
      userId: 'user-1',
      workflowInstanceId: INSTANCE,
      stepId: 'call_customer',
      invocationId: 'attempt-1',
      ...(deferrable === undefined ? {} : { deferrable }),
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  existingRuns.length = 0
  registeredEntries.clear()
  registeredEntries.set('test.voice', {
    id: 'test.voice',
    moduleId: 'test',
    resultKind: 'research',
    schema: z.unknown(),
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Voice',
    description: '',
    instructions: '',
    runtime: 'external',
    externalRunner: 'fake',
  })
})

describe('INVOKE_AGENT bridge — external runtime', () => {
  it('refuses a non-deferrable call before any run starts', async () => {
    await expect(bridge().invokeAgentForWorkflow(args())).rejects.toBeInstanceOf(ExternalRuntimeNotDeferrableError)
    await expect(bridge().invokeAgentForWorkflow(args(false))).rejects.toMatchObject({ code: 'external_runtime_not_deferrable' })
    expect(agentRuntime.run).not.toHaveBeenCalled()
  })

  it('returns pending for a deferrable call and stores the workflow linkage + disposition on the run ctx', async () => {
    agentRuntime.run.mockResolvedValue({ kind: 'pending', runId: RUN_ID, externalRunId: 'conv-1', expiresAt: '2026-12-14T12:00:00.000Z' })

    const outcome = await bridge().invokeAgentForWorkflow(args(true))

    expect(outcome).toEqual({ kind: 'pending', runId: RUN_ID, expiresAt: '2026-12-14T12:00:00.000Z' })
    expect(agentRuntime.run).toHaveBeenCalledWith(
      'test.voice',
      { subject: 'x' },
      expect.objectContaining({
        workflowInstanceId: INSTANCE,
        stepId: 'call_customer',
        invocationId: 'attempt-1',
        deferrable: true,
        deferredDisposition: { onResult: { alwaysAsk: true } },
      }),
    )
    expect(dispositionService.dispose).not.toHaveBeenCalled()
  })

  it('returns the existing run for a retried invocation instead of starting a second one', async () => {
    existingRuns.push({
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'test.voice',
      workflowInstanceId: INSTANCE,
      stepId: 'call_customer',
      invocationId: 'attempt-1',
      status: 'waiting_external',
      externalRunId: 'conv-1',
      externalRunner: 'fake',
      externalExpiresAt: new Date('2026-12-14T12:00:00.000Z'),
      output: buildExternalRunState({ userId: 'user-1' }),
    })

    const outcome = await bridge().invokeAgentForWorkflow(args(true))

    expect(outcome).toEqual({ kind: 'pending', runId: RUN_ID, expiresAt: '2026-12-14T12:00:00.000Z' })
    expect(agentRuntime.run).not.toHaveBeenCalled()
  })

  it('answers a retried invocation of a settled run with its stored outcome', async () => {
    existingRuns.push({
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'test.voice',
      workflowInstanceId: INSTANCE,
      stepId: 'call_customer',
      invocationId: 'attempt-1',
      status: 'ok',
      output: { kind: 'research', data: { outcome: 'booked' } },
    })
    await expect(bridge().invokeAgentForWorkflow(args(true))).resolves.toEqual({ kind: 'research', data: { outcome: 'booked' } })

    existingRuns[0].status = 'error'
    existingRuns[0].errorMessage = 'external_timeout'
    await expect(bridge().invokeAgentForWorkflow(args(true))).rejects.toMatchObject({ code: 'external_timeout' })
    expect(agentRuntime.run).not.toHaveBeenCalled()
  })

  it('fails a run stuck running before it was parked instead of answering pending forever', async () => {
    const stuck = {
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'test.voice',
      workflowInstanceId: INSTANCE,
      stepId: 'call_customer',
      invocationId: 'attempt-1',
      status: 'running',
      externalRunner: 'fake',
      externalClaimedAt: null,
      externalExpiresAt: new Date(Date.now() + 30 * 60_000),
      createdAt: new Date(Date.now() - 30 * 60_000),
      errorMessage: null as string | null,
    }
    existingRuns.push(stuck)
    const failStart = jest
      .spyOn(AgentExternalRunServiceImpl.prototype, 'failInterruptedStart')
      .mockImplementation(async (runId) => {
        expect(runId).toBe(RUN_ID)
        stuck.status = 'error'
        stuck.errorMessage = 'external_start_interrupted'
        return true
      })

    await expect(bridge().invokeAgentForWorkflow(args(true))).rejects.toMatchObject({ code: 'external_start_interrupted' })
    expect(failStart).toHaveBeenCalledTimes(1)
    expect(agentRuntime.run).not.toHaveBeenCalled()

    stuck.status = 'running'
    stuck.createdAt = new Date(Date.now() - 60_000)
    failStart.mockClear()
    await expect(bridge().invokeAgentForWorkflow(args(true))).resolves.toMatchObject({ kind: 'pending', runId: RUN_ID })
    expect(failStart).not.toHaveBeenCalled()
    failStart.mockRestore()
  })
})
