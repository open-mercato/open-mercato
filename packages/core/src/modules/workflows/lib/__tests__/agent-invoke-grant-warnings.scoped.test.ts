/** @jest-environment node */
import {
  AGENT_INVOKE_NOT_COVERED_WARNING,
  collectAgentInvokeGrantWarnings,
} from '../agent-invoke-grant-warnings'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const DEFINITION = {
  steps: [
    {
      stepId: 'step_agent',
      activities: [
        {
          activityType: 'INVOKE_AGENT',
          config: { agentId: 'custom.pricing' },
        },
      ],
    },
  ],
}

describe('scoped collectAgentInvokeGrantWarnings', () => {
  it('forwards { tenantId, organizationId } and isolates org-scoped custom.* requirements from other orgs and unscoped calls', async () => {
    const listAgentAccessRequirements = jest.fn(
      async (scope?: { tenantId?: string | null; organizationId?: string | null } | null) => {
        if (!scope?.organizationId) {
          return [{ agentId: 'static.agent', requiredFeatures: ['agent_orchestrator.agents.run'] }]
        }
        if (scope.organizationId === ORG_A) {
          return [{ agentId: 'custom.pricing', requiredFeatures: ['agent_orchestrator.agents.run'] }]
        }
        return []
      },
    )

    const container = {
      resolve: (name: string) =>
        name === 'agentWorkflowBridge' ? { listAgentAccessRequirements } : undefined,
    } as { resolve: <T>(name: string) => T }

    // Org A raises warning when grant lacks agent_orchestrator.agents.run.
    const warningsA = await collectAgentInvokeGrantWarnings(container, {
      definition: DEFINITION,
      grantedFeatures: ['customers.people.view'],
      scope: { tenantId: TENANT_ID, organizationId: ORG_A },
    })
    expect(warningsA).toEqual([
      {
        code: AGENT_INVOKE_NOT_COVERED_WARNING,
        stepId: 'step_agent',
        agentId: 'custom.pricing',
      },
    ])
    expect(listAgentAccessRequirements).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    // Org A has zero warnings once grant includes agent_orchestrator.agents.run.
    const coveredA = await collectAgentInvokeGrantWarnings(container, {
      definition: DEFINITION,
      grantedFeatures: ['agent_orchestrator.agents.run'],
      scope: { tenantId: TENANT_ID, organizationId: ORG_A },
    })
    expect(coveredA).toEqual([])

    // Org B does not see Org A's custom.pricing.
    const warningsB = await collectAgentInvokeGrantWarnings(container, {
      definition: DEFINITION,
      grantedFeatures: ['customers.people.view'],
      scope: { tenantId: TENANT_ID, organizationId: ORG_B },
    })
    expect(warningsB).toEqual([])

    // Unscoped / null organizationId stays static-only (does not leak Org A's custom.pricing).
    const warningsUnscoped = await collectAgentInvokeGrantWarnings(container, {
      definition: DEFINITION,
      grantedFeatures: ['customers.people.view'],
      scope: { tenantId: TENANT_ID, organizationId: null },
    })
    expect(warningsUnscoped).toEqual([])
  })
})
