/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'

const registeredEntries = new Map<string, AgentRegistryEntry>()
const storedRows = new Map<unknown, Array<Record<string, unknown>>>()
const sendSignalMock = jest.fn<Promise<void>, [unknown, unknown, Record<string, unknown>]>(async () => undefined)

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
  getAgentEntry: (id: string) => registeredEntries.get(id),
  listAgentEntries: () => [...registeredEntries.values()],
}))
jest.mock('../lib/identity/resolveRunAsForAgent', () => ({
  resolveRunAsForAgent: jest.fn(async () => null),
}))
jest.mock('../events', () => ({
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))
jest.mock('@open-mercato/core/modules/workflows/lib/signal-handler', () => ({
  sendSignal: (...args: [unknown, unknown, Record<string, unknown>]) => sendSignalMock(...args),
}))
jest.mock('../lib/guardrails/guardrailService', () => ({
  GUARDRAIL_SET_VERSION: 'v1',
  GuardrailService: jest.fn().mockImplementation(() => ({
    checkOutput: jest.fn(async () => ({ result: 'pass', checks: [] })),
  })),
  persistVerdict: jest.fn(async () => []),
}))
jest.mock('../lib/eval/evalRuntimeService', () => ({
  evaluateRun: jest.fn(async () => undefined),
}))

import { AgentProposal, AgentRun } from '../data/entities'
import { AgentWorkflowBridgeService } from '../lib/runtime/invokeAgentForWorkflow'
import {
  AgentExternalRunServiceImpl,
  WORKFLOW_DEFERRED_AGENT_COMPLETION_DI_KEY,
} from '../lib/runtime/agentExternalRunService'
import { buildExternalRunState } from '../lib/runtime/externalRunState'
import { resumeWorkflowForProposal } from '../lib/disposition/resume'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INSTANCE = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '33333333-3333-4333-8333-333333333333'
const PROPOSAL_ID = '55555555-5555-4555-8555-555555555555'

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && '$in' in (value as Record<string, unknown>)) {
      return ((value as { $in: unknown[] }).$in).includes(row[key])
    }
    return row[key] === value
  })
}

const em = {
  fork: () => em,
  findOne: async (entity: unknown, where: Record<string, unknown>) =>
    (storedRows.get(entity) ?? []).find((row) => matches(row, where)) ?? null,
  nativeUpdate: async () => 1,
}

beforeEach(() => {
  jest.clearAllMocks()
  registeredEntries.clear()
  storedRows.clear()
  sendSignalMock.mockReset().mockResolvedValue(undefined)
})

describe('INVOKE_AGENT workflow handoff — selectedOptionId narrowing', () => {
  test('auto-approval narrows proposalPayload to the highest-confidence option even when it is not index 0', async () => {
    const rawPayload = {
      options: [
        { actions: [{ type: 'set_stage', payload: { stage: 'low_confidence_first' } }], confidence: 0.1 },
        { actions: [{ type: 'set_stage', payload: { stage: 'high_confidence_second' } }], confidence: 0.99 },
      ],
      rationale: 'Second option is strongly supported',
      customMetadata: 'kept',
    }
    storedRows.set(AgentProposal, [
      {
        id: PROPOSAL_ID,
        runId: RUN_ID,
        agentId: 'custom.multi_option',
        disposition: 'pending',
        tenantId: TENANT,
        organizationId: ORG,
        payload: rawPayload,
      },
    ])

    const agentRuntime = {
      run: jest.fn(async (_id: string, _input: unknown, ctx: { onRunPersisted?: (id: string) => void }) => {
        ctx.onRunPersisted?.(RUN_ID)
        return { kind: 'proposal', proposal: rawPayload }
      }),
    }
    const dispositionService = {
      dispose: jest.fn(async () => ({
        kind: 'auto_approved' as const,
        proposalId: PROPOSAL_ID,
        selectedOptionId: 'primary_2',
      })),
    }

    const bridge = new AgentWorkflowBridgeService({
      container: { resolve: (name: string) => (name === 'em' ? em : undefined) } as unknown as AwilixContainer,
      agentRuntime: agentRuntime as never,
      dispositionService: dispositionService as never,
    })

    const outcome = await bridge.invokeAgentForWorkflow({
      agentId: 'custom.multi_option',
      input: { dealId: 'deal-1' },
      onResult: { autoApproveThreshold: 0.8 },
      ctx: {
        tenantId: TENANT,
        organizationId: ORG,
        userId: 'user-1',
        workflowInstanceId: INSTANCE,
        stepId: 'assess',
      },
    })

    expect(outcome).toEqual({
      kind: 'auto_approved',
      proposalId: PROPOSAL_ID,
      selectedOptionId: 'primary_2',
      payload: {
        options: [
          {
            id: 'primary_2',
            label: 'custom.multi_option',
            actions: [{ type: 'set_stage', payload: { stage: 'high_confidence_second' } }],
            confidence: 0.99,
          },
        ],
        rationale: 'Second option is strongly supported',
        customMetadata: 'kept',
      },
    })
    // Database row keeps both options for audit.
    expect(rawPayload.options).toHaveLength(2)
  })

  test('external runtime settlement and stored redelivery both narrow auto-approved proposal payloads to selectedOptionId', async () => {
    const multiOptionPayload = {
      options: [
        { id: 'opt_1', label: 'Low', actions: [{ type: 'set_stage', payload: { stage: 'wrong' } }], confidence: 0.1 },
        { id: 'opt_2', label: 'High', actions: [{ type: 'set_stage', payload: { stage: 'chosen' } }], confidence: 0.99 },
      ],
      rationale: 'External model chose second option',
    }
    registeredEntries.set('external.multi', {
      id: 'external.multi',
      moduleId: 'test',
      resultKind: 'proposal',
      schema: z.object({ proposal: z.unknown() }),
      tools: [],
      skills: [],
      subAgents: [],
      label: 'External Multi',
      description: '',
      instructions: '',
      runtime: 'external',
      externalRunner: 'fake',
    })

    const runRow: Record<string, unknown> = {
      id: RUN_ID,
      tenantId: TENANT,
      organizationId: ORG,
      agentId: 'external.multi',
      workflowInstanceId: INSTANCE,
      stepId: 'assess',
      invocationId: 'attempt-1',
      status: 'waiting_external',
      source: 'runtime',
      externalRunner: 'fake',
      externalRunId: 'ext-1',
      externalClaimedAt: null,
      externalDeliveryPending: false,
      output: buildExternalRunState({
        userId: 'user-1',
        disposition: { onResult: { autoApproveThreshold: 0.8 } },
      }),
    }
    const proposalRow: Record<string, unknown> = {
      id: PROPOSAL_ID,
      runId: RUN_ID,
      agentId: 'external.multi',
      tenantId: TENANT,
      organizationId: ORG,
      disposition: 'pending',
      selectedOptionId: null,
      payload: multiOptionPayload,
    }
    storedRows.set(AgentRun, [runRow])
    storedRows.set(AgentProposal, [proposalRow])

    const completeDeferred = jest.fn(async () => ({ status: 'resumed' as const }))
    const dispositionService = {
      dispose: jest.fn(async () => {
        proposalRow.disposition = 'auto_approved'
        proposalRow.selectedOptionId = 'opt_2'
        return { kind: 'auto_approved' as const, proposalId: PROPOSAL_ID, selectedOptionId: 'opt_2' }
      }),
    }
    const commandBus = {
      execute: jest.fn(async (commandId: string, args: { input: Record<string, unknown> }) => {
        if (commandId === 'agent_orchestrator.runs.claim_external') {
          const claimToken = '2026-12-28T19:00:00.000Z'
          runRow.status = 'running'
          runRow.externalClaimedAt = new Date(claimToken)
          return { result: { claimed: true, claimToken } }
        }
        if (commandId === 'agent_orchestrator.runs.complete') {
          runRow.status = 'ok'
          runRow.output = args.input.output
          return { result: { completed: true } }
        }
        return { result: {} }
      }),
    }
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'commandBus') return commandBus
        if (name === 'dispositionService') return dispositionService
        if (name === WORKFLOW_DEFERRED_AGENT_COMPLETION_DI_KEY) return { complete: completeDeferred }
        return undefined
      },
    } as unknown as AwilixContainer

    const service = new AgentExternalRunServiceImpl(container)
    await service.complete(RUN_ID, { output: { proposal: multiOptionPayload } })

    expect(completeDeferred).toHaveBeenCalledTimes(1)
    expect(completeDeferred).toHaveBeenCalledWith(
      expect.objectContaining({
        result: {
          kind: 'auto_approved',
          proposalId: PROPOSAL_ID,
          selectedOptionId: 'opt_2',
          payload: {
            options: [
              { id: 'opt_2', label: 'High', actions: [{ type: 'set_stage', payload: { stage: 'chosen' } }], confidence: 0.99 },
            ],
            rationale: 'External model chose second option',
          },
        },
      }),
    )

    // Stored redelivery path (`describeWorkflowResult` -> `proposalOutcomeFromDisposition`) also narrows.
    const redelivered = await service.describeWorkflowResult(runRow as unknown as AgentRun)
    expect(redelivered).toEqual({
      kind: 'auto_approved',
      proposalId: PROPOSAL_ID,
      selectedOptionId: 'opt_2',
      payload: {
        options: [
          { id: 'opt_2', label: 'High', actions: [{ type: 'set_stage', payload: { stage: 'chosen' } }], confidence: 0.99 },
        ],
        rationale: 'External model chose second option',
      },
    })

    // Defense in depth: an auto_approved multi-option row missing selectedOptionId fails closed.
    proposalRow.selectedOptionId = null
    const ambiguousRedelivery = await service.describeWorkflowResult(runRow as unknown as AgentRun)
    expect(ambiguousRedelivery).toEqual({
      kind: 'auto_approved',
      proposalId: PROPOSAL_ID,
      payload: {
        options: [],
        rationale: 'External model chose second option',
      },
    })
  })

  test('resumeWorkflowForProposal includes selectedOptionId on approve/edit and omits it on reject', async () => {
    const container = {} as AwilixContainer
    const narrowedPayload = {
      options: [{ id: 'hold', label: 'Hold', actions: [{ type: 'notify', payload: {} }] }],
    }

    await resumeWorkflowForProposal(container, em as unknown as EntityManager, {
      proposalId: PROPOSAL_ID,
      workflowInstanceId: INSTANCE,
      stepId: 'assess',
      disposition: 'approved',
      selectedOptionId: 'hold',
      proposalPayload: narrowedPayload,
      tenantId: TENANT,
      organizationId: ORG,
      userId: 'user-1',
    })

    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    expect(sendSignalMock.mock.calls[0][2].payload).toEqual({
      proposalId: PROPOSAL_ID,
      stepId: 'assess',
      disposition: 'approved',
      selectedOptionId: 'hold',
      proposalPayload: narrowedPayload,
    })

    sendSignalMock.mockClear()
    await resumeWorkflowForProposal(container, em as unknown as EntityManager, {
      proposalId: PROPOSAL_ID,
      workflowInstanceId: INSTANCE,
      stepId: 'assess',
      disposition: 'rejected',
      selectedOptionId: null,
      proposalPayload: { options: [] },
      tenantId: TENANT,
      organizationId: ORG,
      userId: 'user-1',
    })

    expect(sendSignalMock).toHaveBeenCalledTimes(1)
    expect(sendSignalMock.mock.calls[0][2].payload).toEqual({
      proposalId: PROPOSAL_ID,
      stepId: 'assess',
      disposition: 'rejected',
      proposalPayload: { options: [] },
    })
    expect(sendSignalMock.mock.calls[0][2].payload).not.toHaveProperty('selectedOptionId')
  })
})
