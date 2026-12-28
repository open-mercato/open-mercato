/**
 * A workflow step may last 90 days: the WAIT activity must never hand a delay
 * past Node's 2^31 ms timer ceiling to `setTimeout`, which fires such a timer
 * after 1 ms and lets the run carry on as if it had waited.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'

const enqueueMock = jest.fn().mockResolvedValue('job-long-wait')

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: () => ({ enqueue: (...args: unknown[]) => enqueueMock(...args) }),
}))

jest.mock('../event-logger', () => ({
  logWorkflowEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/logger', () => {
  const stub = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: () => stub }
  return { createLogger: () => stub }
})

import {
  ActivityRefusalError,
  executeActivities,
  executeWait,
  type ActivityContext,
  type ActivityDefinition,
} from '../activity-executor'
import {
  MAX_INLINE_WAIT_MS,
  MAX_TIMER_DELAY_MS,
  assertInProcessWaitDelay,
  resolveInlineWaitQueueThresholdMs,
  resolveSafeInlineWaitLimitMs,
} from '../duration'
import type { WorkflowInstance } from '../../data/entities'

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000

const em = { flush: jest.fn(), persist: jest.fn() } as unknown as EntityManager
const container = { resolve: jest.fn() } as unknown as AwilixContainer

function makeContext(overrides: Partial<WorkflowInstance> = {}): ActivityContext {
  return {
    workflowInstance: {
      id: 'instance-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      context: {},
      isDryRun: false,
      ...overrides,
    } as WorkflowInstance,
    workflowContext: {},
    userId: 'user-1',
  }
}

function wait(activityId: string, duration: string): ActivityDefinition {
  return { activityId, activityName: activityId, activityType: 'WAIT', config: { duration } }
}

const followUpActivity: ActivityDefinition = {
  activityId: 'notify',
  activityName: 'notify',
  activityType: 'EMIT_EVENT',
  config: { eventName: 'example.waited', payload: {} },
}

describe('90-day WAIT activity', () => {
  beforeEach(() => {
    enqueueMock.mockClear()
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  test('a synchronous 90-day WAIT ending a transition is handed to the queue with its full delay', async () => {
    const results = await executeActivities(em, container, [wait('hold', 'P90D')], makeContext(), {
      queueLongInlineWaits: true,
    })

    expect(results).toEqual([
      expect.objectContaining({ activityId: 'hold', success: true, async: true, jobId: 'job-long-wait' }),
    ])
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][1]).toEqual({ delayMs: NINETY_DAYS_MS })
  })

  test('a 90-day WAIT that cannot be queued fails loudly instead of resolving after 1 ms', async () => {
    const results = await executeActivities(em, container, [wait('hold', 'P90D')], makeContext())

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0].success).toBe(false)
    expect(results[0].error).toContain('cannot be slept in-process')
  })

  test('a 90-day WAIT followed by another activity is refused, so nothing runs before it elapses', async () => {
    const results = await executeActivities(
      em,
      container,
      [wait('hold', 'P90D'), followUpActivity],
      makeContext(),
      { queueLongInlineWaits: true }
    )

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'hold', success: false }))
  })

  test('a short WAIT still sleeps inline', async () => {
    const pending = executeActivities(em, container, [wait('pause', 'PT30S')], makeContext(), {
      queueLongInlineWaits: true,
    })
    await jest.advanceTimersByTimeAsync(30_000)
    const results = await pending

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results[0]).toEqual(expect.objectContaining({ success: true, async: false }))
    expect(results[0].output).toEqual({ waited: true, durationMs: 30_000 })
  })

  test('a dry run never queues a long WAIT', async () => {
    const results = await executeActivities(
      em,
      container,
      [wait('hold', 'P90D')],
      makeContext({ isDryRun: true }),
      { queueLongInlineWaits: true }
    )

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results[0]).toEqual(expect.objectContaining({ success: true, async: false }))
  })

  test('executeWait refuses a delay past the timer ceiling', async () => {
    await expect(executeWait({ duration: 'P90D' })).rejects.toThrow('cannot be slept in-process')
  })

  test('the inline threshold sits well under the timer ceiling', () => {
    expect(MAX_INLINE_WAIT_MS).toBeLessThan(MAX_TIMER_DELAY_MS)
    expect(assertInProcessWaitDelay(MAX_TIMER_DELAY_MS)).toBe(MAX_TIMER_DELAY_MS)
    expect(() => assertInProcessWaitDelay(MAX_TIMER_DELAY_MS + 1)).toThrow()
  })
})

describe('inline WAIT idle-in-transaction timeout guard (#7929)', () => {
  const originalTimeoutEnv = process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS

  beforeEach(() => {
    enqueueMock.mockClear()
    jest.useFakeTimers()
    delete process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS
  })

  afterEach(() => {
    if (originalTimeoutEnv === undefined) {
      delete process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS
    } else {
      process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = originalTimeoutEnv
    }
    jest.useRealTimers()
  })

  test('computes safe inline wait limits and queue thresholds with headroom', () => {
    expect(resolveSafeInlineWaitLimitMs(120_000)).toBe(110_000)
    expect(resolveInlineWaitQueueThresholdMs(120_000)).toBe(60_000)

    expect(resolveSafeInlineWaitLimitMs(30_000)).toBe(22_500)
    expect(resolveInlineWaitQueueThresholdMs(30_000)).toBe(22_500)

    expect(resolveSafeInlineWaitLimitMs(10_000)).toBe(7_500)
    expect(resolveInlineWaitQueueThresholdMs(10_000)).toBe(7_500)

    expect(resolveSafeInlineWaitLimitMs(0)).toBe(MAX_TIMER_DELAY_MS)
    expect(resolveInlineWaitQueueThresholdMs(0)).toBe(MAX_INLINE_WAIT_MS)
    expect(resolveSafeInlineWaitLimitMs(undefined)).toBe(MAX_TIMER_DELAY_MS)
    expect(resolveSafeInlineWaitLimitMs(-1)).toBe(MAX_TIMER_DELAY_MS)
  })

  test('under a 30s DB timeout, a PT1M WAIT ending its transition is queued instead of slept inline', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    const results = await executeActivities(em, container, [wait('hold', 'PT1M')], makeContext(), {
      queueLongInlineWaits: true,
    })

    expect(results).toEqual([
      expect.objectContaining({ activityId: 'hold', success: true, async: true, jobId: 'job-long-wait' }),
    ])
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][1]).toEqual({ delayMs: 60_000 })
  })

  test('under a 30s DB timeout, a non-last PT1M WAIT is refused immediately without sleeping or retrying', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'
    const retriedWait: ActivityDefinition = {
      ...wait('hold', 'PT1M'),
      retryPolicy: {
        maxAttempts: 3,
        initialIntervalMs: 5_000,
        backoffCoefficient: 2,
        maxIntervalMs: 30_000,
      },
    }

    const results = await executeActivities(
      em,
      container,
      [retriedWait, followUpActivity],
      makeContext(),
      { queueLongInlineWaits: true }
    )

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0]).toEqual(expect.objectContaining({
      activityId: 'hold',
      success: false,
      retryCount: 1,
    }))
    expect(results[0].error).toContain('cannot be slept in-process')
    expect(results[0].error).toContain('idle_in_transaction_session_timeout=30000ms')
  })

  test('under a 30s DB timeout, an unqueueable PT30S WAIT (AUTOMATED step path) is refused immediately', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    const results = await executeActivities(em, container, [wait('hold', 'PT30S')], makeContext())

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0]).toEqual(expect.objectContaining({
      activityId: 'hold',
      success: false,
      retryCount: 1,
    }))
    expect(results[0].error).toContain('idle_in_transaction_session_timeout=30000ms')
  })

  test('under the default 120s DB timeout, PT130S non-last WAIT refuses while PT110S still runs inline', async () => {
    const refusedResults = await executeActivities(
      em,
      container,
      [wait('too-long', 'PT130S'), followUpActivity],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    expect(refusedResults).toHaveLength(1)
    expect(refusedResults[0].success).toBe(false)
    expect(refusedResults[0].retryCount).toBe(1)
    expect(refusedResults[0].error).toContain('idle_in_transaction_session_timeout=120000ms')

    const pending = executeActivities(
      em,
      container,
      [wait('under-limit', 'PT110S')],
      makeContext(),
      { queueLongInlineWaits: false }
    )
    await jest.advanceTimersByTimeAsync(110_000)
    const allowedResults = await pending
    expect(allowedResults[0]).toEqual(expect.objectContaining({
      activityId: 'under-limit',
      success: true,
      async: false,
    }))
  })

  test('refuses cumulative inline WAITs that exceed the DB idle-in-transaction limit', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    const pending = executeActivities(
      em,
      container,
      [wait('first', 'PT20S'), wait('second', 'PT20S'), followUpActivity],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    await jest.advanceTimersByTimeAsync(20_000)
    const results = await pending

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results).toHaveLength(2)
    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'first', success: true, async: false }))
    expect(results[1]).toEqual(expect.objectContaining({ activityId: 'second', success: false, retryCount: 1 }))
    expect(results[1].error).toContain('cumulative inline wait of 40000ms')
  })

  test('queues the final WAIT when cumulative inline WAIT time would exceed the DB idle-in-transaction limit', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    const pending = executeActivities(
      em,
      container,
      [wait('first', 'PT20S'), wait('second', 'PT20S')],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    await jest.advanceTimersByTimeAsync(20_000)
    const results = await pending

    expect(results).toHaveLength(2)
    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'first', success: true, async: false }))
    expect(results[1]).toEqual(expect.objectContaining({ activityId: 'second', success: true, async: true, jobId: 'job-long-wait' }))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][1]).toEqual({ delayMs: 20_000 })
  })

  test('executeWait rejects with ActivityRefusalError past the DB idle-in-transaction limit', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    await expect(executeWait({ duration: 'PT30S' })).rejects.toThrow(ActivityRefusalError)
    await expect(executeWait({ duration: 'PT30S' })).rejects.toThrow('cannot be slept in-process')
  })

  test('setting DB_IDLE_IN_TRANSACTION_TIMEOUT_MS=0 disables the DB timeout cap while keeping MAX_TIMER_DELAY_MS', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '0'

    const pending = executeActivities(
      em,
      container,
      [wait('wait-130s', 'PT130S'), { activityId: 'set', activityType: 'SET_VARIABLE', config: { assignments: [{ path: 'done', value: true }] } }],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    await jest.advanceTimersByTimeAsync(130_000)
    const results = await pending

    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'wait-130s', success: true, async: false }))
    expect(results[1]).toEqual(expect.objectContaining({ activityId: 'set', success: true, async: false }))
    await expect(executeWait({ duration: 'P90D' })).rejects.toThrow('cannot be slept in-process')
  })

  test('enforces exact threshold boundary under a 30s DB timeout (22500ms inline, 22501ms queued/refused)', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'
    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

    const atLimit = executeActivities(
      em,
      container,
      [{ activityId: 'at-limit', activityType: 'WAIT', config: { until: '2026-01-01T00:00:22.500Z' } }],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    await jest.advanceTimersByTimeAsync(22_500)
    const atLimitResults = await atLimit
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(atLimitResults[0]).toEqual(expect.objectContaining({ success: true, async: false }))

    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const overLimitQueued = await executeActivities(
      em,
      container,
      [{ activityId: 'over-limit', activityType: 'WAIT', config: { until: '2026-01-01T00:00:22.501Z' } }],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    expect(overLimitQueued[0]).toEqual(expect.objectContaining({ success: true, async: true, jobId: 'job-long-wait' }))
    expect(enqueueMock).toHaveBeenCalledTimes(1)
    expect(enqueueMock.mock.calls[0][1]).toEqual({ delayMs: 22_501 })

    jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const overLimitRefused = await executeActivities(
      em,
      container,
      [{ activityId: 'over-refused', activityType: 'WAIT', config: { until: '2026-01-01T00:00:22.501Z' } }, followUpActivity],
      makeContext(),
      { queueLongInlineWaits: true }
    )
    expect(overLimitRefused[0]).toEqual(expect.objectContaining({ success: false, retryCount: 1 }))
    expect(overLimitRefused[0].error).toContain('cannot be slept in-process')
  })

  test('handles non-numeric, empty, negative, and small DB_IDLE_IN_TRANSACTION_TIMEOUT_MS values', async () => {
    for (const raw of ['', 'abc', '  ']) {
      process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = raw
      const refused = await executeActivities(
        em,
        container,
        [wait('default-limit', 'PT130S'), followUpActivity],
        makeContext(),
        { queueLongInlineWaits: true }
      )
      expect(refused[0].error).toContain('idle_in_transaction_session_timeout=120000ms')
    }

    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '-5000'
    await expect(executeWait({ duration: 'P90D' })).rejects.toThrow('cannot be slept in-process')

    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '500'
    await expect(executeWait({ duration: 'PT1S' })).rejects.toThrow('limit 375ms with idle_in_transaction_session_timeout=500ms')
  })

  test('refuses non-consecutive cumulative WAITs (ignoring retryPolicy) and honours interpolated durations', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'
    const ctx = makeContext()
    ctx.workflowContext = { delay: 'PT20S' }

    const pending = executeActivities(
      em,
      container,
      [
        wait('first', '{{context.delay}}'),
        { activityId: 'mid', activityType: 'SET_VARIABLE', config: { assignments: [{ path: 'mid', value: true }] } },
        {
          ...wait('second', '{{context.delay}}'),
          retryPolicy: { maxAttempts: 3, initialIntervalMs: 5_000, backoffCoefficient: 2, maxIntervalMs: 30_000 },
        },
        followUpActivity,
      ],
      ctx,
      { queueLongInlineWaits: true }
    )
    await jest.advanceTimersByTimeAsync(20_000)
    const results = await pending

    expect(results).toHaveLength(3)
    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'first', success: true, async: false }))
    expect(results[1]).toEqual(expect.objectContaining({ activityId: 'mid', success: true, async: false }))
    expect(results[2]).toEqual(expect.objectContaining({ activityId: 'second', success: false, retryCount: 1 }))
    expect(results[2].error).toContain('cumulative inline wait of 40000ms')
  })

  test('dry run never refuses or queues long WAITs under a 30s DB timeout', async () => {
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '30000'

    const results = await executeActivities(
      em,
      container,
      [wait('hold', 'PT1M'), followUpActivity],
      makeContext({ isDryRun: true }),
      { queueLongInlineWaits: true }
    )

    expect(enqueueMock).not.toHaveBeenCalled()
    expect(results[0]).toEqual(expect.objectContaining({ activityId: 'hold', success: true, async: false }))
  })
})
