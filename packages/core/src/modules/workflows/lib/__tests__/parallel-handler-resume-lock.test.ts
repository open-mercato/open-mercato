import { describe, test, expect, jest } from '@jest/globals'
import { LockMode } from '@mikro-orm/core'
import { StepInstance, WorkflowBranchInstance, WorkflowInstance } from '../../data/entities'

jest.mock('../step-handler', () => ({
  executeStep: jest.fn(),
  exitStep: jest.fn(),
}))

import * as stepHandler from '../step-handler'
import { resumeBranch, resumeBranchAfterActivities } from '../parallel-handler'

describe('resumeBranchAfterActivities lock ordering (#8693)', () => {
  test('locks the parent instance before the branch with refresh before checking branch status', async () => {
    const instance = {
      id: '00000000-0000-4000-8000-000000000010',
      definitionId: '00000000-0000-4000-8000-000000000020',
      workflowId: 'wf-parallel',
      version: 1,
      status: 'FORKED',
      currentStepId: 'fork',
      activeForkStepId: 'fork',
      context: {},
      tenantId: '00000000-0000-4000-8000-000000000001',
      organizationId: '00000000-0000-4000-8000-000000000002',
    } as unknown as WorkflowInstance
    const branch = {
      id: '00000000-0000-4000-8000-000000000034',
      workflowInstanceId: instance.id,
      status: 'ACTIVE',
      branchKey: 'branch-a',
      currentStepId: 'start',
      contextNamespace: {},
      tenantId: instance.tenantId,
      organizationId: instance.organizationId,
      updatedAt: new Date(),
    } as unknown as WorkflowBranchInstance

    const calls: Array<{ entity: unknown; where: unknown; opts: unknown }> = []
    const em = {
      async findOne(entity: unknown, where: unknown, opts: unknown) {
        calls.push({ entity, where, opts })
        if (entity === WorkflowInstance) return instance
        if (entity === WorkflowBranchInstance) return branch
        return null
      },
      async find() { return [] },
      flush: jest.fn(async () => undefined),
    }

    const result = await resumeBranchAfterActivities(
      em as never,
      { resolve: jest.fn() } as never,
      instance.id,
      branch.id,
    )

    expect(result).toEqual({ continueExecution: false })
    expect(calls).toEqual([
      {
        entity: WorkflowInstance,
        where: { id: instance.id },
        opts: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
      {
        entity: WorkflowBranchInstance,
        where: { id: branch.id, workflowInstanceId: instance.id },
        opts: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
    ])
  })
})

describe('resumeBranch atomic lock ordering and guards', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const organizationId = '00000000-0000-4000-8000-000000000002'
  const instanceId = '00000000-0000-4000-8000-000000000010'
  const branchId = '00000000-0000-4000-8000-000000000034'
  const stepInstanceId = '00000000-0000-4000-8000-000000000055'

  test('locks WorkflowInstance -> WorkflowBranchInstance -> StepInstance in order with refresh', async () => {
    jest.mocked(stepHandler.exitStep).mockReset()
    const instance = { id: instanceId, status: 'FORKED', tenantId, organizationId } as unknown as WorkflowInstance
    const branch = {
      id: branchId,
      workflowInstanceId: instanceId,
      status: 'PAUSED',
      currentStepId: 'timer_step',
      contextNamespace: { a: 1 },
      pendingTransition: { toStepId: 'next' },
      tenantId,
      organizationId,
      updatedAt: new Date(),
    } as unknown as WorkflowBranchInstance
    const step = {
      id: stepInstanceId,
      workflowInstanceId: instanceId,
      branchInstanceId: branchId,
      stepType: 'WAIT_FOR_TIMER',
      status: 'ACTIVE',
      tenantId,
      organizationId,
    } as unknown as StepInstance

    const calls: Array<{ entity: unknown; where: unknown; opts: unknown }> = []
    const flush = jest.fn(async () => undefined)
    const em = {
      isInTransaction: () => false,
      transactional: async <T>(cb: (trx: unknown) => Promise<T>) => cb(em),
      async findOne(entity: unknown, where: unknown, opts: unknown) {
        calls.push({ entity, where, opts })
        if (entity === WorkflowInstance) return instance
        if (entity === WorkflowBranchInstance) return branch
        if (entity === StepInstance) return step
        return null
      },
      flush,
    }

    const resumed = await resumeBranch(em as never, {
      instanceId,
      branchInstanceId: branchId,
      tenantId,
      organizationId,
      exitStepInstanceId: stepInstanceId,
      exitOutput: { firedAt: '2026-12-26T00:00:00.000Z' },
      requireActiveExitStep: true,
      expectedStepType: 'WAIT_FOR_TIMER',
      expectedBranchStatuses: ['PAUSED'],
    })

    expect(resumed).toBe(true)
    expect(branch.status).toBe('ACTIVE')
    expect(branch.pendingTransition).toBeNull()
    expect(stepHandler.exitStep).toHaveBeenCalledTimes(1)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([
      {
        entity: WorkflowInstance,
        where: { id: instanceId, tenantId, organizationId },
        opts: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
      {
        entity: WorkflowBranchInstance,
        where: { id: branchId, workflowInstanceId: instanceId, tenantId, organizationId },
        opts: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
      {
        entity: StepInstance,
        where: {
          id: stepInstanceId,
          workflowInstanceId: instanceId,
          branchInstanceId: branchId,
          tenantId,
          organizationId,
          status: 'ACTIVE',
          stepType: 'WAIT_FOR_TIMER',
        },
        opts: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      },
    ])
  })

  test('returns false without mutating branch when parent instance is CANCELLED', async () => {
    const flush = jest.fn(async () => undefined)
    const em = {
      isInTransaction: () => true,
      async findOne(entity: unknown) {
        if (entity === WorkflowInstance) return { id: instanceId, status: 'CANCELLED' }
        return null
      },
      flush,
    }

    const resumed = await resumeBranch(em as never, {
      instanceId,
      branchInstanceId: branchId,
      tenantId,
      organizationId,
    })

    expect(resumed).toBe(false)
    expect(flush).not.toHaveBeenCalled()
  })

  test('returns false without mutating branch when requireActiveExitStep is true and step is no longer ACTIVE', async () => {
    const branch = { id: branchId, status: 'PAUSED', contextNamespace: {}, pendingTransition: null } as unknown as WorkflowBranchInstance
    const flush = jest.fn(async () => undefined)
    const em = {
      isInTransaction: () => true,
      async findOne(entity: unknown) {
        if (entity === WorkflowInstance) return { id: instanceId, status: 'FORKED' }
        if (entity === WorkflowBranchInstance) return branch
        if (entity === StepInstance) return null
        return null
      },
      flush,
    }

    const resumed = await resumeBranch(em as never, {
      instanceId,
      branchInstanceId: branchId,
      tenantId,
      organizationId,
      exitStepInstanceId: stepInstanceId,
      requireActiveExitStep: true,
      expectedStepType: 'WAIT_FOR_TIMER',
      expectedBranchStatuses: ['PAUSED'],
    })

    expect(resumed).toBe(false)
    expect(branch.status).toBe('PAUSED')
    expect(flush).not.toHaveBeenCalled()
  })
})
