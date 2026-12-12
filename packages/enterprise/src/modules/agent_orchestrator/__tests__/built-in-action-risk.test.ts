import { describe, test, expect, jest, beforeAll, afterAll } from '@jest/globals'
import { DispositionServiceImpl } from '../lib/disposition/dispositionService'
import { resolveServerActionRisk } from '../lib/runtime/actionVocabulary'
import { clearWorkflowSafeCommandsForTests } from '@open-mercato/shared/modules/workflows/safe-commands'
import type { AgentProposal } from '../data/entities'

/**
 * The platform's own workflow-safe commands declare a server-side risk tier, so a
 * proposal acting through them still auto-approves under the default `medium`
 * ceiling once #10605 stopped trusting the agent's self-reported risk.
 */

jest.mock('@open-mercato/core/modules/workflows/lib/agent-disposition-task', () => ({
  createAgentDispositionTask: async () => ({ userTaskId: 'task-1' }),
}))

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const ORG_ID = '11111111-2222-4333-8444-bbbbbbbbbbbb'
const ctx = { tenantId: TENANT_ID, organizationId: ORG_ID, workflowInstanceId: 'instance-1', stepId: 'agent_step' }

const BUILT_IN_COMMANDS = [
  'catalog.products.update',
  'customers.deals.update',
  'customers.people.update',
  'customers.companies.update',
  'sales.orders.update',
]

function makeService() {
  const execute = jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue({ result: null })
  const container = {
    resolve: (token: string) => {
      if (token === 'commandBus') return { execute }
      if (token === 'em') {
        return {
          fork: () => ({
            nativeUpdate: async () => 1,
            count: async (entity: { name?: string }) => (entity?.name === 'AgentGuardrailCheck' ? 0 : 1),
            find: async () => [],
          }),
        }
      }
      if (token === 'moduleConfigService') return { getRecord: async () => null }
      throw new Error(`Unexpected DI token in test: ${token}`)
    },
  }
  return { service: new DispositionServiceImpl(container as never), execute }
}

function makeProposal(actionType: string): AgentProposal {
  return {
    id: 'proposal-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    agentId: 'deal_enricher',
    runId: 'run-1',
    payload: { options: [{ id: 'a', label: 'a', confidence: 0.95, actions: [{ type: actionType, payload: {} }] }] },
    confidence: 0.95,
    disposition: 'pending',
  } as AgentProposal
}

describe('built-in workflow-safe commands carry a server risk tier (#10605)', () => {
  beforeAll(async () => {
    await import('@open-mercato/core/modules/catalog/workflows')
    await import('@open-mercato/core/modules/customers/workflows')
    await import('@open-mercato/core/modules/sales/workflows')
  })

  afterAll(() => {
    clearWorkflowSafeCommandsForTests()
  })

  test.each(BUILT_IN_COMMANDS)('%s declares a tier the default ceiling admits', (commandId) => {
    expect(resolveServerActionRisk(commandId)).toBe('medium')
  })

  test('a proposal acting through a built-in command auto-approves under the default ceiling', async () => {
    const { service, execute } = makeService()

    const outcome = await service.dispose(makeProposal('customers.deals.update'), { autoApproveThreshold: 0.8 }, ctx)

    expect(outcome).toEqual({ kind: 'auto_approved', proposalId: 'proposal-1', selectedOptionId: 'a' })
    expect(execute).toHaveBeenCalledWith('agent_orchestrator.proposals.dispose', expect.anything())
  })

  test('a mapped action type is tiered by the command the effector will run', async () => {
    const { service } = makeService()
    const mapped = { ...ctx, actionCommandMap: { set_deal_stage: 'customers.deals.update' } }

    expect(resolveServerActionRisk('set_deal_stage', mapped.actionCommandMap)).toBe('medium')
    const outcome = await service.dispose(makeProposal('set_deal_stage'), { autoApproveThreshold: 0.8 }, mapped)

    expect(outcome.kind).toBe('auto_approved')
  })

  test('an action type mapped to an undeclared command is still held for a person', async () => {
    const { service } = makeService()
    const mapped = { ...ctx, actionCommandMap: { customers_deal_update: 'customers.deals.delete' } }

    const outcome = await service.dispose(makeProposal('customers_deal_update'), { autoApproveThreshold: 0.8 }, mapped)

    expect(outcome.kind).toBe('user_task')
  })
})
