/**
 * Two deliveries addressed to the same paused parallel branch (two signal
 * requests, a duplicate timer job, a task submitted twice) both read the
 * branch row while it is still PAUSED. Each contender gets its own snapshot of
 * that row, while `nativeUpdate` applies the conditional update to the one
 * shared row, the way the database would. Only one may resume the branch and
 * exit its waiting step; the other must get `false` and drive nothing.
 */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/core'

jest.mock('../step-handler', () => ({ exitStep: jest.fn(), executeStep: jest.fn() }))

import { resumeBranch } from '../parallel-handler'
import * as stepHandler from '../step-handler'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333'
const BRANCH_ID = '44444444-4444-4444-4444-444444444444'
const STEP_INSTANCE_ID = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (expected && typeof expected === 'object' && Array.isArray((expected as { $in?: unknown[] }).$in)) {
      return (expected as { $in: unknown[] }).$in.includes(row[key])
    }
    return row[key] === expected
  })
}

function makeContender(storedBranch: Row, barrier: Promise<void>) {
  const findOne = jest.fn(async (entity: { name?: string }) => {
    if (entity?.name === 'WorkflowBranchInstance') {
      const snapshot = { ...storedBranch }
      await barrier
      return snapshot
    }
    if (entity?.name === 'StepInstance') return { id: STEP_INSTANCE_ID, status: 'ACTIVE' }
    return null
  })
  const nativeUpdate = jest.fn(async (entity: { name?: string }, where: Row, data: Row) => {
    if (entity?.name !== 'WorkflowBranchInstance') return 0
    if (!matches(storedBranch, where)) return 0
    Object.assign(storedBranch, data)
    return 1
  })
  const flush = jest.fn(async () => undefined)
  const em = { findOne, nativeUpdate, flush } as unknown as EntityManager
  return { em, nativeUpdate }
}

describe('resumeBranch claim', () => {
  beforeEach(() => {
    jest.mocked(stepHandler.exitStep).mockReset()
  })

  test('AC-1: overlapping deliveries to one paused branch resume it exactly once', async () => {
    const storedBranch: Row = {
      id: BRANCH_ID,
      workflowInstanceId: INSTANCE_ID,
      tenantId: TENANT,
      organizationId: ORG,
      currentStepId: 'wait_signal',
      status: 'PAUSED',
      contextNamespace: {},
      pendingTransition: null,
    }
    let release: () => void = () => undefined
    const barrier = new Promise<void>((resolve) => { release = resolve })
    const first = makeContender(storedBranch, barrier)
    const second = makeContender(storedBranch, barrier)

    const options = {
      instanceId: INSTANCE_ID,
      branchInstanceId: BRANCH_ID,
      tenantId: TENANT,
      organizationId: ORG,
      contextMerge: { approved: true },
      exitStepInstanceId: STEP_INSTANCE_ID,
      exitOutput: { signalName: 'approved' },
    }
    const pending = [resumeBranch(first.em, options), resumeBranch(second.em, options)]
    release()
    const results = await Promise.all(pending)

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(stepHandler.exitStep).toHaveBeenCalledTimes(1)
    expect(storedBranch.status).toBe('ACTIVE')
  })

  test('AC-2: a delivery for a branch that moved to another step does not resume it', async () => {
    const storedBranch: Row = {
      id: BRANCH_ID,
      workflowInstanceId: INSTANCE_ID,
      tenantId: TENANT,
      organizationId: ORG,
      currentStepId: 'wait_signal',
      status: 'PAUSED',
      contextNamespace: {},
      pendingTransition: null,
    }
    const contender = makeContender(storedBranch, Promise.resolve())
    contender.em.findOne = jest.fn(async (entity: { name?: string }) => {
      if (entity?.name === 'WorkflowBranchInstance') {
        const snapshot = { ...storedBranch }
        storedBranch.currentStepId = 'wait_countersign'
        return snapshot
      }
      return { id: STEP_INSTANCE_ID, status: 'ACTIVE' }
    }) as unknown as EntityManager['findOne']

    const resumed = await resumeBranch(contender.em, {
      instanceId: INSTANCE_ID,
      branchInstanceId: BRANCH_ID,
      tenantId: TENANT,
      organizationId: ORG,
      exitStepInstanceId: STEP_INSTANCE_ID,
    })

    expect(resumed).toBe(false)
    expect(stepHandler.exitStep).not.toHaveBeenCalled()
    expect(storedBranch.status).toBe('PAUSED')
  })

  test('AC-3: a failure after the claim releases the branch so the delivery can be retried', async () => {
    const storedBranch: Row = {
      id: BRANCH_ID,
      workflowInstanceId: INSTANCE_ID,
      tenantId: TENANT,
      organizationId: ORG,
      currentStepId: 'wait_timer',
      status: 'PAUSED',
      contextNamespace: {},
      pendingTransition: null,
    }
    const options = {
      instanceId: INSTANCE_ID,
      branchInstanceId: BRANCH_ID,
      tenantId: TENANT,
      organizationId: ORG,
      exitStepInstanceId: STEP_INSTANCE_ID,
    }
    jest.mocked(stepHandler.exitStep).mockRejectedValueOnce(new Error('connection lost'))

    const failing = makeContender(storedBranch, Promise.resolve())
    await expect(resumeBranch(failing.em, options)).rejects.toThrow('connection lost')
    expect(storedBranch.status).toBe('PAUSED')

    const retry = makeContender(storedBranch, Promise.resolve())
    await expect(resumeBranch(retry.em, options)).resolves.toBe(true)
    expect(stepHandler.exitStep).toHaveBeenCalledTimes(2)
    expect(storedBranch.status).toBe('ACTIVE')
  })
})
