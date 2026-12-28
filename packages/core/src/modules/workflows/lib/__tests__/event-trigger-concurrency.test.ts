/**
 * @jest-environment node
 *
 * Guards #13994: `maxConcurrentInstances` on workflow event triggers used to
 * check active runs and start a new instance without holding a lock in between,
 * allowing parallel events to observe the same stale count and exceed the cap.
 */
jest.mock('../workflow-executor', () => ({
  executeWorkflow: jest.fn().mockResolvedValue(undefined),
  startWorkflow: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/db/advisoryLock')>(
    '@open-mercato/shared/lib/db/advisoryLock',
  )
  return {
    ...actual,
    withAdvisoryXactLock: jest.fn(),
  }
})

import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { WorkflowDefinition, WorkflowInstance } from '../../data/entities'
import { ACTIVE_WORKFLOW_INSTANCE_STATUSES } from '../definition-edit-safety'
import { executeWorkflow, startWorkflow } from '../workflow-executor'
import {
  invalidateTriggerCache,
  processEventTriggers,
  resetTriggerDebounceState,
} from '../event-trigger-service'

const TENANT = 'tenant-1'
const ORG_A = 'org-a'
const ORG_B = 'org-b'
const EVENT_NAME = 'staff.team.created'

const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockStartWorkflow = startWorkflow as jest.MockedFunction<typeof startWorkflow>
const mockExecuteWorkflow = executeWorkflow as jest.MockedFunction<typeof executeWorkflow>
const mockWithAdvisoryXactLock = withAdvisoryXactLock as jest.MockedFunction<typeof withAdvisoryXactLock>

function definitionRow(overrides: {
  id?: string
  workflowId?: string
  maxConcurrentInstances?: number
  debounceMs?: number
} = {}) {
  const workflowId = overrides.workflowId ?? 'team-created-wf'
  return {
    id: overrides.id ?? `${workflowId}-def-v1`,
    workflowId,
    version: 1,
    enabled: true,
    lifecycle: 'published',
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [{ transitionId: 't1', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
      triggers: [
        {
          triggerId: 'on-team-created',
          name: 'On team created',
          eventPattern: EVENT_NAME,
          enabled: true,
          priority: 10,
          config: {
            ...(overrides.maxConcurrentInstances !== undefined
              ? { maxConcurrentInstances: overrides.maxConcurrentInstances }
              : {}),
            ...(overrides.debounceMs !== undefined ? { debounceMs: overrides.debounceMs } : {}),
          },
        },
      ],
    },
  }
}

function useDefinitions(rows: Array<ReturnType<typeof definitionRow>>): void {
  mockFindWithDecryption.mockImplementation((async (_em: unknown, entity: unknown) =>
    entity === WorkflowDefinition ? rows : []) as unknown as typeof findWithDecryption)
}

function createKeyedMutexLock() {
  const tails = new Map<string, Promise<void>>()
  return async <T>(
    em: unknown,
    key: string,
    fn: (txEm: unknown) => Promise<T>,
  ): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    tails.set(key, previous.then(() => current))
    await previous
    try {
      return await fn(em)
    } finally {
      release()
    }
  }
}

describe('processEventTriggers — advisory lock concurrency guard (#13994)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetTriggerDebounceState()
    invalidateTriggerCache(TENANT, ORG_A)
    invalidateTriggerCache(TENANT, ORG_B)
  })

  afterEach(() => {
    resetTriggerDebounceState()
  })

  it('serializes parallel events under a per-definition/org advisory lock so maxConcurrentInstances=1 is never exceeded', async () => {
    const def = definitionRow({ maxConcurrentInstances: 1 })
    useDefinitions([def])

    const lockImpl = createKeyedMutexLock()
    mockWithAdvisoryXactLock.mockImplementation((em, key, fn) => lockImpl(em, key, fn as never))

    let activeCount = 0
    let seq = 0
    const em = {
      count: jest.fn(async () => {
        const observed = activeCount
        await new Promise((resolve) => setTimeout(resolve, 10))
        return observed
      }),
      fork: jest.fn(() => em),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer

    mockStartWorkflow.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      activeCount += 1
      seq += 1
      return { id: `inst-${seq}` } as never
    })

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        processEventTriggers(em, container, {
          eventName: EVENT_NAME,
          payload: { id: `team-${idx}` },
          tenantId: TENANT,
          organizationId: ORG_A,
        }),
      ),
    )

    const totalTriggered = results.reduce((sum, item) => sum + item.triggered, 0)
    const totalSkipped = results.reduce((sum, item) => sum + item.skipped, 0)

    expect(totalTriggered).toBe(1)
    expect(totalSkipped).toBe(9)
    expect(activeCount).toBe(1)
    expect(mockStartWorkflow).toHaveBeenCalledTimes(1)
    expect(mockWithAdvisoryXactLock).toHaveBeenCalledTimes(10)
    expect(mockWithAdvisoryXactLock).toHaveBeenCalledWith(
      em,
      `workflows_event_trigger_concurrency:${TENANT}:${ORG_A}:${def.id}`,
      expect.any(Function),
      { maxConcurrentHolders: 4 },
    )
    expect(em.count).toHaveBeenCalledWith(WorkflowInstance, {
      definitionId: def.id,
      status: { $in: [...ACTIVE_WORKFLOW_INSTANCE_STATUSES] },
      tenantId: TENANT,
      organizationId: ORG_A,
      deletedAt: null,
    })
    expect(mockStartWorkflow).toHaveBeenCalledWith(
      em,
      expect.objectContaining({
        workflowId: def.workflowId,
        deferLifecycleEventsUntilCommit: true,
      }),
      container,
    )
  })

  it('allows up to maxConcurrentInstances=2 parallel starts and skips the rest', async () => {
    const def = definitionRow({ maxConcurrentInstances: 2 })
    useDefinitions([def])

    const lockImpl = createKeyedMutexLock()
    mockWithAdvisoryXactLock.mockImplementation((em, key, fn) => lockImpl(em, key, fn as never))

    let activeCount = 0
    let seq = 0
    const em = {
      count: jest.fn(async () => {
        const observed = activeCount
        await new Promise((resolve) => setTimeout(resolve, 5))
        return observed
      }),
      fork: jest.fn(() => em),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer

    mockStartWorkflow.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      activeCount += 1
      seq += 1
      return { id: `inst-${seq}` } as never
    })

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        processEventTriggers(em, container, {
          eventName: EVENT_NAME,
          payload: { id: `team-${idx}` },
          tenantId: TENANT,
          organizationId: ORG_A,
        }),
      ),
    )

    expect(results.reduce((sum, item) => sum + item.triggered, 0)).toBe(2)
    expect(results.reduce((sum, item) => sum + item.skipped, 0)).toBe(4)
    expect(activeCount).toBe(2)
  })

  it('scopes the advisory lock key by organization so different organizations serialize independently', async () => {
    const def = definitionRow({ id: 'shared-code-def-id', maxConcurrentInstances: 1 })
    useDefinitions([def])

    const seenKeys: string[] = []
    mockWithAdvisoryXactLock.mockImplementation(async (em, key, fn) => {
      seenKeys.push(key)
      return fn(em as never)
    })

    const countsByOrg = new Map<string, number>([
      [ORG_A, 0],
      [ORG_B, 0],
    ])
    const em = {
      count: jest.fn(async (_entity: unknown, where: { organizationId: string }) =>
        countsByOrg.get(where.organizationId) ?? 0,
      ),
      fork: jest.fn(() => em),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer

    mockStartWorkflow.mockImplementation(async (_txEm, opts) => {
      countsByOrg.set(opts.organizationId, (countsByOrg.get(opts.organizationId) ?? 0) + 1)
      return { id: `inst-${opts.organizationId}` } as never
    })

    const [resA, resB] = await Promise.all([
      processEventTriggers(em, container, {
        eventName: EVENT_NAME,
        payload: { id: 'team-a' },
        tenantId: TENANT,
        organizationId: ORG_A,
      }),
      processEventTriggers(em, container, {
        eventName: EVENT_NAME,
        payload: { id: 'team-b' },
        tenantId: TENANT,
        organizationId: ORG_B,
      }),
    ])

    expect(resA.triggered).toBe(1)
    expect(resB.triggered).toBe(1)
    expect(seenKeys).toEqual(
      expect.arrayContaining([
        `workflows_event_trigger_concurrency:${TENANT}:${ORG_A}:${def.id}`,
        `workflows_event_trigger_concurrency:${TENANT}:${ORG_B}:${def.id}`,
      ]),
    )
  })

  it('executes the workflow only after the advisory lock transaction returns', async () => {
    const def = definitionRow({ maxConcurrentInstances: 1 })
    useDefinitions([def])

    const order: string[] = []
    const txEm = {
      count: jest.fn(async () => {
        order.push('count')
        return 0
      }),
    }
    const rootEm = {
      fork: jest.fn(() => rootEm),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer

    mockWithAdvisoryXactLock.mockImplementation(async (_em, _key, fn) => {
      order.push('lock-enter')
      const out = await fn(txEm as never)
      order.push('lock-commit')
      return out
    })
    mockStartWorkflow.mockImplementation(async (passedEm) => {
      expect(passedEm).toBe(txEm)
      order.push('start')
      return { id: 'inst-ordered' } as never
    })
    mockExecuteWorkflow.mockImplementation(async () => {
      order.push('execute')
      return undefined as never
    })

    const result = await processEventTriggers(rootEm, container, {
      eventName: EVENT_NAME,
      payload: { id: 'team-1' },
      tenantId: TENANT,
      organizationId: ORG_A,
    })

    expect(result.triggered).toBe(1)
    expect(order).toEqual(['lock-enter', 'count', 'start', 'lock-commit', 'execute'])
  })

  it('skips the advisory lock when maxConcurrentInstances is unset or zero', async () => {
    useDefinitions([definitionRow()])

    const em = {
      count: jest.fn(),
      fork: jest.fn(() => em),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    mockStartWorkflow.mockResolvedValue({ id: 'inst-unlocked' } as never)

    const result = await processEventTriggers(em, container, {
      eventName: EVENT_NAME,
      payload: { id: 'team-1' },
      tenantId: TENANT,
      organizationId: ORG_A,
    })

    expect(result.triggered).toBe(1)
    expect(mockWithAdvisoryXactLock).not.toHaveBeenCalled()
    expect(em.count).not.toHaveBeenCalled()
  })

  it('releases the debounce window when startWorkflow fails inside the advisory lock', async () => {
    const def = definitionRow({ maxConcurrentInstances: 1, debounceMs: 5_000 })
    useDefinitions([def])

    mockWithAdvisoryXactLock.mockImplementation(async (em, _key, fn) => fn(em as never))
    const em = {
      count: jest.fn().mockResolvedValue(0),
      fork: jest.fn(() => em),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() } as unknown as AwilixContainer

    mockStartWorkflow
      .mockRejectedValueOnce(new Error('transient db error'))
      .mockResolvedValueOnce({ id: 'inst-retry' } as never)

    const failed = await processEventTriggers(em, container, {
      eventName: EVENT_NAME,
      payload: { id: 'team-1' },
      tenantId: TENANT,
      organizationId: ORG_A,
    })
    const retried = await processEventTriggers(em, container, {
      eventName: EVENT_NAME,
      payload: { id: 'team-1' },
      tenantId: TENANT,
      organizationId: ORG_A,
    })

    expect(failed.triggered).toBe(0)
    expect(failed.errors).toHaveLength(1)
    expect(retried.triggered).toBe(1)
    expect(retried.errors).toEqual([])
  })
})
