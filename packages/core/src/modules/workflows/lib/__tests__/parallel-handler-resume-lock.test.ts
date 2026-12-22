import { describe, test, expect, jest } from '@jest/globals'
import { LockMode } from '@mikro-orm/core'
import { WorkflowBranchInstance, WorkflowInstance } from '../../data/entities'

jest.mock('../step-handler', () => ({
  executeStep: jest.fn(),
}))

import { resumeBranchAfterActivities } from '../parallel-handler'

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
