/** @jest-environment node */
import { z } from 'zod'
import {
  clearWorkflowAgentOutcomeContractsForTests,
  createServerOutputContractResolver,
  loadWorkflowAgentOutcomeContracts,
} from '../server-output-contract'
import { computeDefinitionContextLedger } from '../definition-context-schema'
import type { WorkflowDefinitionData } from '../../data/entities'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

function makeWorkflowWithInvokeAgent(agentId: string): WorkflowDefinitionData {
  return {
    steps: [
      { stepId: 'start', stepName: 'Start', stepType: 'START' },
      {
        stepId: 'run_agent',
        stepName: 'Run Agent',
        stepType: 'AUTOMATED',
        activities: [
          {
            activityId: 'act_1',
            activityName: 'Invoke',
            activityType: 'INVOKE_AGENT',
            config: {
              agentId,
              input: {},
              onResult: { mode: 'user_task' },
              outputMapping: {
                mappedValue: 'data.orgField',
              },
            },
          },
        ],
      },
      { stepId: 'end', stepName: 'End', stepType: 'END' },
    ],
    transitions: [
      { transitionId: 't1', fromStepId: 'start', toStepId: 'run_agent', trigger: 'auto' },
      { transitionId: 't2', fromStepId: 'run_agent', toStepId: 'end', trigger: 'auto' },
    ],
  } as unknown as WorkflowDefinitionData
}

describe('scoped workflow agent outcome contracts (per-request isolation)', () => {
  beforeEach(() => {
    clearWorkflowAgentOutcomeContractsForTests()
  })

  it('isolates org-scoped custom.* contracts across concurrent requests without mutating process-global state', async () => {
    const listAgentOutcomeContracts = jest.fn(async (scope?: { tenantId?: string | null; organizationId?: string | null } | null) => {
      if (!scope?.organizationId) {
        return [
          {
            agentId: 'static.agent',
            resultKind: 'research' as const,
            schema: z.object({ staticField: z.string() }),
          },
        ]
      }
      if (scope.organizationId === ORG_A) {
        return [
          {
            agentId: 'custom.pricing',
            resultKind: 'research' as const,
            schema: z.object({ orgField: z.number() }),
          },
        ]
      }
      return [
        {
          agentId: 'custom.pricing',
          resultKind: 'research' as const,
          schema: z.object({ orgField: z.boolean() }),
        },
      ]
    })

    const container = {
      resolve: (name: string) =>
        name === 'agentWorkflowBridge' ? { listAgentOutcomeContracts } : undefined,
    } as { resolve: <T>(name: string) => T }

    const [contractsA, contractsB, contractsUnscoped] = await Promise.all([
      loadWorkflowAgentOutcomeContracts(container, { tenantId: TENANT_ID, organizationId: ORG_A }),
      loadWorkflowAgentOutcomeContracts(container, { tenantId: TENANT_ID, organizationId: ORG_B }),
      loadWorkflowAgentOutcomeContracts(container, { tenantId: TENANT_ID, organizationId: null }),
    ])

    expect(contractsA.has('custom.pricing')).toBe(true)
    expect(contractsB.has('custom.pricing')).toBe(true)
    expect(contractsUnscoped.has('custom.pricing')).toBe(false)
    expect(contractsUnscoped.has('static.agent')).toBe(true)

    const def = makeWorkflowWithInvokeAgent('custom.pricing')
    const ledgerA = computeDefinitionContextLedger(def, { agentOutcomeContracts: contractsA })
    const ledgerB = computeDefinitionContextLedger(def, { agentOutcomeContracts: contractsB })
    const ledgerUnscoped = computeDefinitionContextLedger(def, { agentOutcomeContracts: contractsUnscoped })

    const entryA = ledgerA.steps.end?.entries.find((e) => e.path === 'mappedValue')
    const entryB = ledgerB.steps.end?.entries.find((e) => e.path === 'mappedValue')
    const entryUnscoped = ledgerUnscoped.steps.end?.entries.find((e) => e.path === 'mappedValue')

    expect(entryA?.type).toBe('number')
    expect(entryB?.type).toBe('boolean')
    expect(entryUnscoped?.type).toBe('unknown')

    // Resolver isolates per-map calls synchronously.
    const resolverA = createServerOutputContractResolver(contractsA)
    const resolverB = createServerOutputContractResolver(contractsB)
    expect(resolverA('INVOKE_AGENT', { agentId: 'custom.pricing' })).not.toEqual(
      resolverB('INVOKE_AGENT', { agentId: 'custom.pricing' }),
    )
  })
})
