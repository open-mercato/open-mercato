/** @jest-environment node */
import { NextRequest } from 'next/server'
import { LockMode } from '@mikro-orm/postgresql'
import { WorkflowInstance } from '../../data/entities'
import { findReservedContextKeys } from '../../lib/workflow-executor'
import { POST } from '../instances/[id]/advance/route'

const tenantId = 'tenant'
const organizationId = 'organization'
const instanceId = '12222222-2222-4222-8222-222222222220'
const transaction = { refresh: jest.fn(async () => undefined), findOne: jest.fn() }
const transactional = jest.fn(async (work: (em: typeof transaction) => Promise<unknown>) => work(transaction))
const manager = { transactional }
const findOneWithDecryption = jest.fn()
const userHasAllFeatures = jest.fn()
const validateMutation = jest.fn()
const afterMutationSuccess = jest.fn()
const findValidTransitions = jest.fn()
const executeTransition = jest.fn()
const executeWorkflow = jest.fn()
const instance = {
  id: instanceId,
  workflowId: 'workflow',
  definitionId: 'definition',
  tenantId,
  organizationId,
  status: 'RUNNING',
  currentStepId: 'start',
  context: { previousValue: true },
}
const requestContainer = {
  resolve(key: string) {
    if (key === 'em') return manager
    if (key === 'rbacService') return { userHasAllFeatures }
    if (key === 'crudMutationGuardService') return { validateMutation, afterMutationSuccess }
    if (key === 'workflowExecutor') return { findReservedContextKeys, executeWorkflow }
    if (key === 'transitionHandler') return { findValidTransitions, executeTransition }
    throw new Error(`[internal] Missing registration ${key}`)
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => requestContainer,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user', tenantId, orgId: organizationId }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => organizationId,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

function advance(contextUpdates: Record<string, unknown>) {
  const request = new NextRequest('https://app.example/api/workflows/instances/instance/advance', {
    method: 'POST',
    body: JSON.stringify({ contextUpdates }),
  })
  return POST(request, { params: Promise.resolve({ id: instanceId }) })
}

beforeEach(() => {
  jest.clearAllMocks()
  findOneWithDecryption.mockResolvedValue(instance)
  userHasAllFeatures.mockResolvedValue(true)
  validateMutation.mockResolvedValue({ ok: true })
  transaction.findOne.mockResolvedValue({ definition: { steps: [{ stepId: 'start', stepType: 'START' }] } })
})

it('rejects engine-owned context without acquiring the instance write lock', async () => {
  const response = await advance({ __result: 'invalid' })

  expect(response.status).toBe(400)
  expect(transactional).not.toHaveBeenCalled()
  expect(executeTransition).not.toHaveBeenCalled()
})

it('evaluates caller context without modifying the stored context on an unavailable transition', async () => {
  findValidTransitions.mockResolvedValue([])

  const response = await advance({ proposed: true })

  expect(response.status).toBe(400)
  expect(findOneWithDecryption).toHaveBeenCalledWith(transaction, WorkflowInstance, {
    id: instanceId,
    tenantId,
    organizationId,
    deletedAt: null,
  }, { lockMode: LockMode.PESSIMISTIC_WRITE }, { tenantId, organizationId })
  expect(findValidTransitions).toHaveBeenCalledWith(transaction, instance, 'start', expect.objectContaining({
    container: requestContainer,
    workflowContext: { previousValue: true, proposed: true },
  }))
  expect(instance.context).toEqual({ previousValue: true })
  expect(executeTransition).not.toHaveBeenCalled()
})

it('passes caller context into the locked transition and advances after the transaction finishes', async () => {
  findValidTransitions.mockResolvedValue([{ isValid: true, transition: { fromStepId: 'start', toStepId: 'end' } }])
  executeTransition.mockResolvedValue({ success: true })
  executeWorkflow.mockResolvedValue({ status: 'COMPLETED' })

  const response = await advance({ approved: true })

  expect(response.status).toBe(200)
  expect(executeTransition).toHaveBeenCalledWith(transaction, expect.anything(), instance, 'start', 'end', expect.objectContaining({
    workflowContext: { previousValue: true, approved: true },
  }))
  expect(executeWorkflow).toHaveBeenCalledWith(manager, expect.anything(), instanceId, { userId: 'user' })
})

it('requires the advance feature independently of permission to start new runs', async () => {
  userHasAllFeatures.mockResolvedValue(false)
  const response = await advance({})
  expect(response.status).toBe(403)
  expect(userHasAllFeatures).toHaveBeenCalledWith('user', ['workflows.instances.advance'], { tenantId, organizationId })
  expect(transactional).not.toHaveBeenCalled()
})

it('requires context-write permission for a manual transition with context changes', async () => {
  userHasAllFeatures.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  const response = await advance({ note: 'reviewed' })
  expect(response.status).toBe(403)
  expect(userHasAllFeatures).toHaveBeenLastCalledWith('user', ['workflows.instances.update_context'], { tenantId, organizationId })
  expect(transactional).not.toHaveBeenCalled()
})

it('respects the scoped workflow-instance mutation guard before evaluating a transition', async () => {
  validateMutation.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'Record is locked' } })
  const response = await advance({ note: 'reviewed' })
  expect(response.status).toBe(423)
  expect(validateMutation).toHaveBeenCalledWith(expect.objectContaining({
    tenantId, organizationId, resourceId: instanceId, resourceKind: 'workflows.instance',
    mutationPayload: { context: { note: 'reviewed' } },
  }))
  expect(findValidTransitions).not.toHaveBeenCalled()
  expect(afterMutationSuccess).not.toHaveBeenCalled()
})

it.each(['USER_TASK', 'WAIT_FOR_SIGNAL', 'WAIT_FOR_TIMER', 'WAIT_FOR_CONDITION', 'SUB_WORKFLOW'])(
  'refuses a %s step before looking for valid transitions',
  async (stepType) => {
    transaction.findOne.mockResolvedValue({ definition: { steps: [{ stepId: 'start', stepType }] } })
    const response = await advance({})
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_STEP_NOT_MANUALLY_ADVANCEABLE' })
    expect(findValidTransitions).not.toHaveBeenCalled()
  },
)

it.each([undefined, { signalName: 'agent_orchestrator.proposal.ready' }])(
  'refuses a compiled invoke-agent step before looking for valid transitions (signal: %j)',
  async (signalConfig) => {
    transaction.findOne.mockResolvedValue({
      definition: { steps: [{
        stepId: 'start',
        stepType: 'AUTOMATED',
        activities: [{ activityId: 'invoke', activityType: 'INVOKE_AGENT' }],
        signalConfig,
      }] },
    })
    const response = await advance({})
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ code: 'WORKFLOW_STEP_NOT_MANUALLY_ADVANCEABLE' })
    expect(findValidTransitions).not.toHaveBeenCalled()
  },
)

it('continues evaluating transitions for ordinary automated steps', async () => {
  transaction.findOne.mockResolvedValue({
    definition: { steps: [{
      stepId: 'start',
      stepType: 'AUTOMATED',
      activities: [{ activityId: 'email', activityType: 'SEND_EMAIL' }],
    }] },
  })
  findValidTransitions.mockResolvedValue([])
  expect((await advance({})).status).toBe(400)
  expect(findValidTransitions).toHaveBeenCalled()
})

it.each(['PAUSED', 'WAITING_FOR_ACTIVITIES', 'FORKED', 'COMPENSATING'])(
  'leaves a %s run to its existing execution path',
  async (status) => {
    findOneWithDecryption.mockResolvedValue({ ...instance, status })
    expect((await advance({})).status).toBe(409)
    expect(executeTransition).not.toHaveBeenCalled()
  },
)
