/**
 * Rerun from step (spec §8.4) — route behaviour.
 *
 * The load-bearing assertion is the LAST one: the previous attempt's
 * `StepInstance` is never mutated. That is what keeps this feature inside the
 * documented step state machine ("never set status out of order") without
 * changing it.
 */

import { NextRequest } from 'next/server'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const findDefinitionForInstance = jest.fn()
jest.mock('../../lib/find-definition', () => ({
  findDefinitionForInstance: (...args: unknown[]) => findDefinitionForInstance(...(args as [])),
}))

const logWorkflowEvent = jest.fn(async () => ({}))
jest.mock('../../lib/event-logger', () => {
  const actual = jest.requireActual('../../lib/event-logger')
  return {
    ...(actual as Record<string, unknown>),
    logWorkflowEvent: (...args: unknown[]) => logWorkflowEvent(...(args as [])),
  }
})

const executeStep = jest.fn<Promise<Record<string, unknown>>, unknown[]>(async () => ({ status: 'COMPLETED' }))
jest.mock('../../lib/step-handler', () => ({
  executeStep: (...args: unknown[]) => executeStep(...(args as [])),
}))

class WorkflowExecutionError extends Error {}
const executeWorkflow = jest.fn(async () => ({ status: 'RUNNING' }))
const handleExecutedStepFailure = jest.fn()
jest.mock('../../lib/workflow-executor', () => ({
  executeWorkflow: (...args: unknown[]) => executeWorkflow(...(args as [])),
  handleExecutedStepFailure: (...args: unknown[]) => handleExecutedStepFailure(...(args as [])),
  WorkflowExecutionError,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

const findOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: typeof mockEm, entity: unknown, where: Record<string, unknown>, options: unknown) =>
    where.businessKey ? findOneWithDecryption(em, entity, where, options) : em.findOne(entity, where, options),
  findWithDecryption: (em: typeof mockEm, entity: unknown, where: unknown, options: unknown) =>
    em.find(entity, where, options),
}))

import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { POST as rerunStep } from '../instances/[id]/rerun-step/route'
import { WorkflowEventTypes } from '../../lib/event-logger'

const tenantId = 'tenant-1'
const orgId = 'org-1'
const userId = 'user-1'
const instanceId = '11111111-1111-4111-8111-111111111111'

type TerminalStepRow = {
  id: string
  stepId: string
  stepType: string
  status: string
  enteredAt: Date
  exitedAt: Date
  createdAt: Date
}

let terminalStep: TerminalStepRow
let instance: Record<string, unknown>
let mockEm: {
  findOne: jest.Mock
  find: jest.Mock
  flush: jest.Mock
  refresh: jest.Mock
  transactional: jest.Mock
  nativeUpdate: jest.Mock
}
let mockRbac: { userHasAllFeatures: jest.Mock }

function makeRequest(body: unknown) {
  return new NextRequest(`http://localhost/api/workflows/instances/${instanceId}/rerun-step`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

const routeContext = { params: Promise.resolve({ id: instanceId }) }

beforeEach(() => {
  jest.clearAllMocks()

  terminalStep = {
    id: 'si-1',
    stepId: 'charge',
    stepType: 'AUTOMATED',
    status: 'FAILED',
    enteredAt: new Date('2026-07-29T10:00:00.000Z'),
    exitedAt: new Date('2026-07-29T10:00:01.000Z'),
    createdAt: new Date('2026-07-29T10:00:00.000Z'),
  }

  instance = {
    id: instanceId,
    tenantId,
    organizationId: orgId,
    status: 'FAILED',
    currentStepId: 'charge',
    context: { amount: 100 },
    metadata: { attention: { reason: 'ERROR_DIRECTIVE' }, labels: { k: 'v' } },
    pendingTransition: { transitionId: 't_1' },
    retryCount: 0,
    waitVersion: 1,
    deletedAt: null,
    errorMessage: 'gateway down',
    errorDetails: { stack: 'x' },
    updatedAt: new Date(0),
  }

  mockEm = {
    findOne: jest.fn(async () => instance),
    find: jest.fn(async () => [terminalStep]),
    flush: jest.fn(async () => undefined),
    refresh: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async () => 1),
    transactional: jest.fn(),
  }
  mockEm.transactional.mockImplementation(async (work: (trx: unknown) => Promise<unknown>) => work(mockEm))
  mockRbac = { userHasAllFeatures: jest.fn().mockResolvedValue(true) }

  const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
  createRequestContainer.mockResolvedValue({
    resolve: (name: string) => (name === 'em' ? mockEm : name === 'rbacService' ? mockRbac : name === 'workflowExecutor' ? { executeWorkflow, handleExecutedStepFailure } : null),
  })

  const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
  getAuthFromRequest.mockResolvedValue({ sub: userId, tenantId, orgId })

  const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
  resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: orgId })

  findDefinitionForInstance.mockResolvedValue({
    definition: {
      steps: [
        { stepId: 'start', stepType: 'START' },
        { stepId: 'charge', stepType: 'AUTOMATED' },
      ],
    },
  })
})

describe('POST /api/workflows/instances/[id]/rerun-step', () => {
  test('is gated on its own ACL feature, not on plain retry', () => {
    const { metadata } = require('../instances/[id]/rerun-step/route')
    expect(metadata.requireFeatures).toEqual(['workflows.instances.rerun_step'])
  })

  test('replays the step and drives the run onward', async () => {
    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(response.status).toBe(200)
    expect(executeStep).toHaveBeenCalledWith(
      mockEm,
      instance,
      'charge',
      expect.objectContaining({ userId }),
      expect.anything()
    )
    expect(executeWorkflow).toHaveBeenCalled()
  })

  /**
   * The mitigation, asserted. `workflows/AGENTS.md`: steps go
   * `PENDING → ACTIVE → COMPLETED|FAILED|SKIPPED|CANCELLED` and are "never set
   * out of order". The previous attempt keeps its terminal row verbatim; the
   * replay's row is created by `enterStep` inside `executeStep`.
   */
  test('never mutates the terminal StepInstance of the previous attempt', async () => {
    const before = JSON.stringify(terminalStep)
    await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    expect(JSON.stringify(terminalStep)).toBe(before)
    expect(terminalStep.status).toBe('FAILED')
  })

  test('audits the rerun as STEP_RERUN with the edited context diff and the actor', async () => {
    await rerunStep(makeRequest({ stepId: 'charge', contextPatch: { amount: 250 } }), routeContext)

    expect(logWorkflowEvent).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        eventType: WorkflowEventTypes.STEP_RERUN,
        eventData: expect.objectContaining({
          stepId: 'charge',
          by: userId,
          supersededStepInstanceId: 'si-1',
          editedContextDiff: { amount: { from: 100, to: 250 } },
        }),
      })
    )
  })

  test('applies the context patch before the step runs', async () => {
    await rerunStep(makeRequest({ stepId: 'charge', contextPatch: { amount: 250 } }), routeContext)
    expect(instance.context).toEqual({ amount: 250 })
  })

  test('clears the attention marker, the pending transition and the error, and repoints the cursor', async () => {
    await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(instance.metadata).toEqual({ attention: null, labels: { k: 'v' } })
    expect(instance.pendingTransition).toBeNull()
    expect(instance.currentStepId).toBe('charge')
    expect(instance.status).toBe('RUNNING')
    expect(instance.retryCount).toBe(1)
    expect(instance.errorMessage).toBeNull()
  })

  describe('when the instance carries a business key', () => {
    const holderId = '22222222-2222-4222-8222-222222222222'

    beforeEach(() => {
      instance.businessKey = 'order:42'
      instance.workflowId = 'wf-1'
      findOneWithDecryption.mockReset()
      findOneWithDecryption.mockResolvedValue(null)
    })

    test('409s with the holder while a newer run holds the key open, and writes nothing', async () => {
      findOneWithDecryption.mockResolvedValue({ id: holderId })

      const response = await rerunStep(
        makeRequest({ stepId: 'charge', contextPatch: { amount: 200 } }),
        routeContext,
      )

      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: expect.stringContaining('business key'),
        code: 'WORKFLOW_BUSINESS_KEY_HELD',
        holderInstanceId: holderId,
      })
      expect(logWorkflowEvent).not.toHaveBeenCalled()
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(instance.status).toBe('FAILED')
      expect(instance.context).toEqual({ amount: 100 })
      expect(executeStep).not.toHaveBeenCalled()
      expect(executeWorkflow).not.toHaveBeenCalled()
    })

    test('a racing start caught by the unique index is the same 409, with no audit record', async () => {
      mockEm.flush.mockRejectedValueOnce(new UniqueConstraintViolationException(new Error('duplicate key')))
      findOneWithDecryption.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: holderId })

      const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

      expect(response.status).toBe(409)
      expect((await response.json()).holderInstanceId).toBe(holderId)
      expect(logWorkflowEvent).not.toHaveBeenCalled()
      expect(mockEm.refresh).toHaveBeenCalledWith(instance)
      expect(executeStep).not.toHaveBeenCalled()
    })

    test('writes the audit event after the reopen, inside the same transaction', async () => {
      const order: string[] = []
      mockEm.flush.mockImplementationOnce(async () => {
        order.push(`flush:${instance.status}`)
      })
      logWorkflowEvent.mockImplementationOnce(async () => {
        order.push('audit')
        return {}
      })

      const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

      expect(response.status).toBe(200)
      expect(order).toEqual(['flush:RUNNING', 'audit'])
      expect(mockEm.transactional).toHaveBeenCalledTimes(1)
    })
  })

  test('409s while the step is still parked, and executes nothing', async () => {
    terminalStep.status = 'ACTIVE'

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body.code).toBe('WORKFLOW_STEP_STILL_PARKED')
    expect(executeStep).not.toHaveBeenCalled()
    expect(logWorkflowEvent).not.toHaveBeenCalled()
  })

  test('409s when the step changed type since the run started', async () => {
    findDefinitionForInstance.mockResolvedValue({
      definition: { steps: [{ stepId: 'charge', stepType: 'USER_TASK' }] },
    })

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body.code).toBe('WORKFLOW_STEP_TYPE_CHANGED')
  })

  test('409s a RUNNING instance rather than racing the execution loop', async () => {
    instance.status = 'RUNNING'

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body.code).toBe('WORKFLOW_INSTANCE_NOT_RERUNNABLE')
  })

  test('404s an instance from another tenant instead of acting on it', async () => {
    mockEm.findOne.mockResolvedValue(null)

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(response.status).toBe(404)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: instanceId, tenantId, organizationId: orgId }), undefined
    )
  })

  test('403s a caller without the feature', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(response.status).toBe(403)
    expect(executeStep).not.toHaveBeenCalled()
  })

  test('400s a payload with no stepId', async () => {
    const response = await rerunStep(makeRequest({}), routeContext)
    expect(response.status).toBe(400)
  })

  test('401s an unauthenticated caller', async () => {
    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue(null)

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    expect(response.status).toBe(401)
  })

  test('scopes the step lookup to the caller tenant and organization', async () => {
    await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(mockEm.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workflowInstanceId: instanceId,
        stepId: 'charge',
        tenantId,
        organizationId: orgId,
      }), undefined
    )
  })

  test('a replayed step that succeeds never applies the failure contract', async () => {
    await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)
    expect(handleExecutedStepFailure).not.toHaveBeenCalled()
  })

  test('a replayed step that fails again goes through the failure contract instead of being skipped', async () => {
    const details = { stepId: 'charge', i18n: { key: 'workflows.some.key', params: {} } }
    executeStep.mockResolvedValueOnce({
      status: 'FAILED',
      error: 'still broken',
      details,
      errorCode: 'invoke_agent_trigger_grant_required',
    })
    handleExecutedStepFailure.mockResolvedValueOnce({ continueExecution: false })

    const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(response.status).toBe(200)
    expect(handleExecutedStepFailure).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      instance,
      expect.objectContaining({
        failedStepId: 'charge',
        error: 'still broken',
        details,
        errorCode: 'invoke_agent_trigger_grant_required',
        userId,
        source: 'rerunStep',
      })
    )
    expect(executeWorkflow).not.toHaveBeenCalled()
    expect((await response.json()).data.execution).toBeNull()
  })

  test('an authored recovery of the replayed step drives the run onward', async () => {
    executeStep.mockResolvedValueOnce({ status: 'FAILED', error: 'still broken' })
    handleExecutedStepFailure.mockResolvedValueOnce({ continueExecution: true })

    await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

    expect(executeWorkflow).toHaveBeenCalled()
  })

  describe('resuming a PAUSED run (#7186)', () => {
    let busEmit: jest.Mock
    let row: Record<string, unknown>

    const resumedCalls = () => busEmit.mock.calls.filter((call) => call[0] === 'workflows.instance.resumed')

    beforeEach(() => {
      busEmit = jest.fn(async () => {})
      setGlobalEventBus({ emit: busEmit as never })
      row = { ...instance, status: 'PAUSED', waitVersion: 2 }
      mockEm.findOne.mockImplementation(async () => ({ ...row, metadata: { ...(row.metadata as object) } }))
      mockEm.nativeUpdate.mockImplementation(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
        const matches = Object.entries(where).every(([key, value]) => row[key] === value)
        if (!matches) return 0
        row = { ...row, status: data.status, waitVersion: (row.waitVersion as number) + 1 }
        return 1
      })
      mockEm.transactional.mockImplementation(async (work: (trx: unknown) => Promise<unknown>) => {
        const previous = row
        try {
          return await work(mockEm)
        } catch (error) {
          row = previous
          throw error
        }
      })
    })

    afterAll(() => {
      setGlobalEventBus({ emit: async () => {} })
    })

    test('overlapping reruns: only the winning resume write replays and publishes resumed', async () => {
      const responses = await Promise.all([
        rerunStep(makeRequest({ stepId: 'charge' }), routeContext),
        rerunStep(makeRequest({ stepId: 'charge' }), routeContext),
      ])

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
      expect(resumedCalls()).toHaveLength(1)
      expect(executeStep).toHaveBeenCalledTimes(1)
      expect(logWorkflowEvent).toHaveBeenCalledTimes(1)
    })

    test('a failed rerun write rolls back the claim and publishes nothing', async () => {
      mockEm.flush.mockRejectedValueOnce(new Error('write failed'))

      const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

      expect(response.status).toBe(500)
      expect(row.status).toBe('PAUSED')
      expect(resumedCalls()).toHaveLength(0)
      expect(executeStep).not.toHaveBeenCalled()
    })

    test('a rerun that loses the claim writes nothing and answers a translated 409 with the stable code', async () => {
      mockEm.nativeUpdate.mockResolvedValue(0)

      const response = await rerunStep(makeRequest({ stepId: 'charge', contextPatch: { amount: 5 } }), routeContext)

      expect(response.status).toBe(409)
      await expect(response.json()).resolves.toEqual({
        error: 'This run was already resumed by another request.',
        code: 'WORKFLOW_NOT_PAUSED',
      })
      expect(mockEm.flush).not.toHaveBeenCalled()
      expect(mockEm.transactional).toHaveBeenCalledTimes(1)
      expect(logWorkflowEvent).not.toHaveBeenCalled()
      expect(executeStep).not.toHaveBeenCalled()
    })

    test('a FAILED run claims the reopen atomically without publishing resumed (#7186, #13993)', async () => {
      row = { ...row, status: 'FAILED', retryCount: 0, waitVersion: 2, deletedAt: null }

      const response = await rerunStep(makeRequest({ stepId: 'charge' }), routeContext)

      expect(response.status).toBe(200)
      expect(mockEm.nativeUpdate).toHaveBeenCalledTimes(1)
      expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: 'FAILED', retryCount: 0, waitVersion: 2, deletedAt: null }),
        expect.objectContaining({ status: 'RUNNING' }),
      )
      expect(resumedCalls()).toHaveLength(0)
    })

    test('overlapping reruns of a FAILED run: only the winning claim audits and replays (#13993)', async () => {
      row = { ...row, status: 'FAILED', retryCount: 0, waitVersion: 2, deletedAt: null }

      const responses = await Promise.all([
        rerunStep(makeRequest({ stepId: 'charge' }), routeContext),
        rerunStep(makeRequest({ stepId: 'charge' }), routeContext),
      ])

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409])
      expect(resumedCalls()).toHaveLength(0)
      expect(executeStep).toHaveBeenCalledTimes(1)
      expect(logWorkflowEvent).toHaveBeenCalledTimes(1)

      const rejected = responses.find((response) => response.status === 409)!
      await expect(rejected.json()).resolves.toMatchObject({
        code: 'WORKFLOW_INSTANCE_STATUS_CHANGED',
      })
    })
  })
})
