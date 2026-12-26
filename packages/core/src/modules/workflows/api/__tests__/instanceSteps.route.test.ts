/**
 * Step-instance read surface (spec §8.3).
 *
 * `StepInstance` rows carry the per-step input/output/duration/attempts the run
 * views need; before this route nothing read them. The tenant scoping and the
 * page cap are the two things a reviewer cannot verify by eye.
 */

import { NextRequest } from 'next/server'
import { GET as listSteps, STEP_INSTANCE_PAGE_SIZE_MAX, openApi } from '../instances/[id]/steps/route'
import { workflowStepInstanceRowSchema } from '../openapi'
import { WorkflowInstance, StepInstance } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const testTenantId = 'tenant-1'
const testOrgId = 'org-1'
const testInstanceId = '11111111-1111-4111-8111-111111111111'

function makeContext() {
  return { params: Promise.resolve({ id: testInstanceId }) }
}

describe('GET /api/workflows/instances/[id]/steps', () => {
  let mockEm: {
    findOne: jest.Mock
    findAndCount: jest.Mock
  }

  beforeEach(() => {
    jest.clearAllMocks()

    mockEm = {
      findOne: jest.fn().mockResolvedValue({ id: testInstanceId, tenantId: testTenantId }),
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
    }

    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? mockEm : null),
    })

    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: testTenantId, orgId: testOrgId })

    const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: testOrgId })
  })

  test('is gated on the instance-view feature', () => {
    const { metadata } = require('../instances/[id]/steps/route')
    expect(metadata.requireFeatures).toEqual(['workflows.instances.view'])
  })

  test('returns the step executions in entry order with deprecated executionTimeMs bridged from timestamps', async () => {
    const steps = [
      {
        id: 'step-instance-1',
        workflowInstanceId: testInstanceId,
        stepId: 'validate',
        stepName: 'Validate',
        stepType: 'AUTOMATED',
        status: 'COMPLETED',
        inputData: { orderId: 'o-1' },
        outputData: { ok: true },
        enteredAt: '2026-07-29T10:00:00.000Z',
        exitedAt: '2026-07-29T10:00:01.000Z',
        executionTimeMs: 42,
        retryCount: 0,
      },
    ]
    mockEm.findAndCount.mockResolvedValue([steps, 1])

    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual([
      {
        id: 'step-instance-1',
        workflowInstanceId: testInstanceId,
        stepId: 'validate',
        stepName: 'Validate',
        stepType: 'AUTOMATED',
        status: 'COMPLETED',
        inputData: { orderId: 'o-1' },
        outputData: { ok: true },
        enteredAt: '2026-07-29T10:00:00.000Z',
        exitedAt: '2026-07-29T10:00:01.000Z',
        executionTimeMs: 1000,
        retryCount: 0,
        deferredAgent: null,
      },
    ])
    expect(body.pagination).toEqual({
      total: 1,
      limit: STEP_INSTANCE_PAGE_SIZE_MAX,
      offset: 0,
      hasMore: false,
    })
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      StepInstance,
      expect.objectContaining({
        workflowInstanceId: testInstanceId,
        tenantId: testTenantId,
      }),
      expect.objectContaining({
        orderBy: [{ enteredAt: 'ASC' }, { createdAt: 'ASC' }, { id: 'ASC' }],
      })
    )
  })

  test('bridges deprecated executionTimeMs only for completed steps with valid timestamps', async () => {
    mockEm.findAndCount.mockResolvedValue([
      [
        {
          id: 'step-completed-dates',
          workflowInstanceId: testInstanceId,
          stepId: 'done',
          stepName: 'Done',
          stepType: 'AUTOMATED',
          status: 'COMPLETED',
          enteredAt: new Date('2026-07-29T10:00:00.000Z'),
          exitedAt: new Date('2026-07-29T10:00:02.500Z'),
          retryCount: 0,
        },
        {
          id: 'step-failed',
          workflowInstanceId: testInstanceId,
          stepId: 'fail',
          stepName: 'Fail',
          stepType: 'AUTOMATED',
          status: 'FAILED',
          enteredAt: new Date('2026-07-29T10:00:00.000Z'),
          exitedAt: new Date('2026-07-29T10:00:01.000Z'),
          retryCount: 0,
        },
        {
          id: 'step-active',
          workflowInstanceId: testInstanceId,
          stepId: 'active',
          stepName: 'Active',
          stepType: 'USER_TASK',
          status: 'ACTIVE',
          enteredAt: new Date('2026-07-29T10:00:00.000Z'),
          exitedAt: null,
          retryCount: 0,
        },
        {
          id: 'step-completed-missing-entered',
          workflowInstanceId: testInstanceId,
          stepId: 'no-start',
          stepName: 'No Start',
          stepType: 'AUTOMATED',
          status: 'COMPLETED',
          enteredAt: null,
          exitedAt: new Date('2026-07-29T10:00:01.000Z'),
          retryCount: 0,
        },
      ],
      4,
    ])

    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { id: string; executionTimeMs: number | null }) => [row.id, row.executionTimeMs])).toEqual([
      ['step-completed-dates', 2500],
      ['step-failed', null],
      ['step-active', null],
      ['step-completed-missing-entered', null],
    ])
  })

  test('documents executionTimeMs deprecation in OpenAPI and keeps it in the row schema', () => {
    expect(openApi.methods.GET.description).toContain('executionTimeMs')
    expect(openApi.methods.GET.description).toContain('deprecated')
    expect(openApi.methods.GET.description).toContain('earliest-removal=0.13.0')

    const parsed = workflowStepInstanceRowSchema.parse({
      id: '11111111-1111-4111-8111-111111111112',
      workflowInstanceId: testInstanceId,
      stepId: 'validate',
      stepName: 'Validate',
      stepType: 'AUTOMATED',
      status: 'COMPLETED',
      enteredAt: '2026-07-29T10:00:00.000Z',
      exitedAt: '2026-07-29T10:00:01.000Z',
      executionTimeMs: 1000,
      retryCount: 0,
    })
    expect(parsed.executionTimeMs).toBe(1000)
  })

  test('scopes the instance lookup to the caller tenant and organization', async () => {
    await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )

    expect(mockEm.findOne).toHaveBeenCalledWith(
      WorkflowInstance,
      expect.objectContaining({
        id: testInstanceId,
        tenantId: testTenantId,
        organizationId: { $in: [testOrgId] },
      }), undefined
    )
  })

  test('scopes the step query to the caller organization', async () => {
    await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )

    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      StepInstance,
      expect.objectContaining({ organizationId: { $in: [testOrgId] } }),
      expect.any(Object)
    )
  })

  test('404s an instance belonging to another tenant instead of leaking its steps', async () => {
    mockEm.findOne.mockResolvedValue(null)

    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )

    expect(response.status).toBe(404)
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('caps the page size at the platform maximum', async () => {
    await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps?limit=5000`),
      makeContext()
    )

    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      StepInstance,
      expect.any(Object),
      expect.objectContaining({ limit: STEP_INSTANCE_PAGE_SIZE_MAX })
    )
  })

  test('ignores a non-numeric or negative offset rather than passing it through', async () => {
    await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps?offset=-10&limit=abc`),
      makeContext()
    )

    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      StepInstance,
      expect.any(Object),
      expect.objectContaining({ offset: 0, limit: STEP_INSTANCE_PAGE_SIZE_MAX })
    )
  })

  test('reports hasMore when the run has more steps than one page', async () => {
    mockEm.findAndCount.mockResolvedValue([[], 250])

    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )
    const body = await response.json()

    expect(body.pagination.hasMore).toBe(true)
    expect(body.pagination.total).toBe(250)
  })

  test.each([100001, 100050, 999999999])('rejects offset %i before reading step instances', async (offset) => {
    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps?offset=${offset}&limit=10`),
      makeContext(),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toHaveProperty('error', 'WORKFLOW_LIST_OFFSET_EXCEEDED')
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  test('accepts the maximum offset before reading step instances', async () => {
    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps?offset=100000&limit=10`),
      makeContext(),
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      StepInstance,
      expect.objectContaining({ tenantId: testTenantId, organizationId: { $in: [testOrgId] } }),
      expect.objectContaining({ limit: 10, offset: 100000 }),
    )
    expect(body.pagination).toMatchObject({ limit: 10, offset: 100000, hasMore: false })
  })

  test('never returns the deferred INVOKE_AGENT envelope and summarises it instead', async () => {
    const envelope = {
      version: 1,
      state: 'pending',
      runId: 'run-42',
      job: { kind: 'invoke_agent', stepInstanceId: 'step-instance-2', agentId: 'voice.caller', userId: 'user-1', subject: { id: 'secret' } },
    }
    mockEm.findAndCount.mockResolvedValue([
      [
        {
          id: 'step-instance-2',
          workflowInstanceId: testInstanceId,
          stepId: 'call_customer',
          stepName: 'Call customer',
          stepType: 'AUTOMATED',
          status: 'ACTIVE',
          outputData: { deferredInvokeAgent: envelope },
          retryCount: 0,
        },
        {
          id: 'step-instance-3',
          workflowInstanceId: testInstanceId,
          stepId: 'other',
          stepName: 'Other',
          stepType: 'AUTOMATED',
          status: 'ACTIVE',
          outputData: { kept: true, deferredInvokeAgent: { ...envelope, state: 'invoking', runId: undefined } },
          retryCount: 0,
        },
      ],
      2,
    ])

    const response = await listSteps(
      new NextRequest(`http://localhost/api/workflows/instances/${testInstanceId}/steps`),
      makeContext()
    )
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(JSON.stringify(body)).not.toContain('deferredInvokeAgent')
    expect(JSON.stringify(body)).not.toContain('secret')
    expect(body.data[0].outputData).toBeNull()
    expect(body.data[0].deferredAgent).toEqual({ state: 'pending', runId: 'run-42' })
    expect(body.data[1].outputData).toEqual({ kept: true })
    expect(body.data[1].deferredAgent).toEqual({ state: 'invoking', runId: null })
  })
})
