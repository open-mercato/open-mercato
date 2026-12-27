/**
 * Manual advance — a step that fails on entry answers in the reader's locale,
 * and a failure of the step the cursor already advanced into goes through the
 * engine's failure contract instead of stranding the run at a failed step.
 */

/** @jest-environment node */
import { NextRequest } from 'next/server'

const findOneWithDecryption = jest.fn()
const findValidTransitions = jest.fn(async () => [
  { isValid: true, transition: { transitionId: 't1', fromStepId: 'start', toStepId: 'review' } },
])
const executeTransition = jest.fn()
const handleTransitionFailure = jest.fn()
const executeWorkflow = jest.fn()
const validateMutation = jest.fn(async () => ({ ok: true }))
const afterMutationSuccess = jest.fn(async () => undefined)
const transaction = {
  refresh: jest.fn(async () => undefined),
  findOne: jest.fn(async () => ({ definition: { steps: [{ stepId: 'start', stepType: 'START' }] } })),
}
const manager = {
  transactional: jest.fn(async (work: (em: typeof transaction) => Promise<unknown>) => work(transaction)),
}
const requestContainer = {
  resolve(key: string) {
    if (key === 'em') return manager
    if (key === 'rbacService') return { userHasAllFeatures: async () => true }
    if (key === 'crudMutationGuardService') return { validateMutation, afterMutationSuccess }
    if (key === 'workflowExecutor') {
      return { findReservedContextKeys: () => [], handleTransitionFailure, executeWorkflow }
    }
    if (key === 'transitionHandler') return { findValidTransitions, executeTransition }
    throw new Error(`[internal] Missing registration ${key}`)
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => requestContainer,
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => null,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => 'org-1',
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string, params: Record<string, string>) =>
      key === 'workflows.some.key' ? `po polsku: ${params.value}` : fallback,
  })),
}))

import { POST as advance } from '../instances/[id]/advance/route'

function request(body: Record<string, unknown> = {}) {
  return new NextRequest('http://localhost/api/workflows/instances/instance-1/advance', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

let instance: Record<string, unknown>

beforeEach(() => {
  jest.clearAllMocks()
  instance = { id: '12222222-2222-4222-8222-222222222220', definitionId: 'definition-1', status: 'RUNNING', currentStepId: 'start', context: {} }
  findOneWithDecryption.mockResolvedValue(instance)
  transaction.findOne.mockResolvedValue({ definition: { steps: [{ stepId: 'start', stepType: 'START' }] } })
  validateMutation.mockResolvedValue({ ok: true })
})

test('localizes a keyed step failure and returns its details (merging errorCode when present)', async () => {
  const details = { i18n: { key: 'workflows.some.key', params: { value: 'x' } } }
  executeTransition.mockResolvedValue({
    success: false,
    error: 'English',
    details,
    errorCode: 'invoke_agent_input_unresolved',
  })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })
  const body = await response.json()

  expect(response.status).toBe(400)
  expect(body).toEqual({
    error: 'Transition failed',
    reason: 'po polsku: x',
    details: { ...details, code: 'invoke_agent_input_unresolved' },
  })
})

test('an unkeyed failure keeps its reason and adds no details', async () => {
  executeTransition.mockResolvedValue({ success: false, error: 'Gateway timeout' })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

  expect(await response.json()).toEqual({ error: 'Transition failed', reason: 'Gateway timeout' })
})

test('a pre-step refusal leaves the run where it was and never applies the failure contract', async () => {
  executeTransition.mockResolvedValue({ success: false, error: 'Pre-conditions failed: r1' })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

  expect(response.status).toBe(400)
  expect(handleTransitionFailure).not.toHaveBeenCalled()
})

test('an executed step failure goes through the failure contract and keeps the 400 contract when terminal', async () => {
  const details = { i18n: { key: 'workflows.some.key', params: { value: 'x' } } }
  const transitionResult = { success: false, error: 'English', details, stepExecutionFailed: true }
  executeTransition.mockResolvedValue(transitionResult)
  handleTransitionFailure.mockResolvedValue({ kind: 'failed', error: 'English', notes: [] })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

  expect(handleTransitionFailure).toHaveBeenCalledTimes(1)
  const [, , failedInstance, passedResult, options] = handleTransitionFailure.mock.calls[0]
  expect(failedInstance).toBe(instance)
  expect(passedResult).toBe(transitionResult)
  expect(handleTransitionFailure.mock.calls[0][0]).toBe(transaction)
  expect(options).toMatchObject({ fromStepId: 'start', toStepId: 'review', source: 'manual-advance' })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'Transition failed', reason: 'po polsku: x', details })
  expect(executeWorkflow).not.toHaveBeenCalled()
})

test('a parked step failure keeps the 400 contract', async () => {
  executeTransition.mockResolvedValue({ success: false, error: 'Boom', stepExecutionFailed: true, failedStepId: 'review', parkForAttention: true })
  handleTransitionFailure.mockResolvedValue({ kind: 'parked', failedStepId: 'review', notes: [] })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

  expect(response.status).toBe(400)
  expect(executeWorkflow).not.toHaveBeenCalled()
})

test.each([
  ['errorRouted', { kind: 'errorRouted', failedStepId: 'review', toStepId: 'recover', notes: [] }],
  ['errorHandlerStarted', { kind: 'errorHandlerStarted', failedStepId: 'review', handlerStepId: 'handler', notes: [] }],
])('an authored recovery (%s) continues the run like a successful advance', async (_kind, outcome) => {
  executeTransition.mockResolvedValue({
    success: false,
    error: 'Boom',
    stepExecutionFailed: true,
    failedStepId: 'review',
    errorRoute: { toStepId: 'recover' },
  })
  handleTransitionFailure.mockResolvedValue(outcome)
  executeWorkflow.mockResolvedValue({ status: 'RUNNING', events: [], executionTime: 1 })

  const response = await advance(request(), { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) })

  expect(response.status).toBe(200)
  expect(executeWorkflow).toHaveBeenCalledTimes(1)
  expect((await response.json()).message).toBe('Workflow advanced successfully')
})

test('the recovery route evaluates against the context the transition stored, keeping the request user and trigger data', async () => {
  instance.context = { status: 'draft', amount: 10 }
  executeTransition.mockImplementation(async () => {
    instance.context = { ...(instance.context as Record<string, unknown>), note: 'from request', status: 'approved' }
    instance.currentStepId = 'review'
    return {
      success: false,
      error: 'Boom',
      stepExecutionFailed: true,
      failedStepId: 'review',
      errorRoute: { toStepId: 'recover' },
    }
  })
  handleTransitionFailure.mockResolvedValue({ kind: 'errorRouted', failedStepId: 'review', toStepId: 'recover', notes: [] })
  executeWorkflow.mockResolvedValue({ status: 'RUNNING', events: [], executionTime: 1 })

  const response = await advance(
    request({ contextUpdates: { note: 'from request' }, triggerData: { source: 'button' } }),
    { params: Promise.resolve({ id: '12222222-2222-4222-8222-222222222220' }) },
  )

  expect(response.status).toBe(200)
  const [, , , , options] = handleTransitionFailure.mock.calls[0]
  expect(options.evalContext).toEqual({
    workflowContext: { status: 'approved', amount: 10, note: 'from request' },
    userId: 'user-1',
    triggerData: { source: 'button' },
  })
})
