/** @jest-environment node */

import { describe, test, expect, jest, beforeEach } from '@jest/globals'
import { asValue, createContainer } from 'awilix'

const executeWorkflow = jest.fn(async () => ({ status: 'RUNNING' }))
const completeWorkflow = jest.fn(async () => undefined)

jest.mock('../workflow-executor', () => ({
  executeWorkflow: (...args: unknown[]) => executeWorkflow(...(args as [])),
  completeWorkflow: (...args: unknown[]) => completeWorkflow(...(args as [])),
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(() => ({ enqueue: jest.fn() })),
}))

const findOneWithDecryption = jest.fn<(...args: unknown[]) => Promise<unknown>>()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
}))

import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { canApplyBulkReplay, runBulkReplay } from '../bulk-replay'
import { WorkflowInstance } from '../../data/entities'
import { registerTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

function registerThrowingTelemetry() {
  const reportError = jest.fn(() => {
    throw new Error('telemetry exporter down')
  })
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  } satisfies TelemetryRuntime)
  return { reportError, unregister }
}

type FakeInstance = {
  id: string
  status: string
  tenantId: string
  organizationId: string
  retryCount: number
  waitVersion: number
  deletedAt: Date | null
  errorMessage: string | null
  errorDetails: unknown
  metadata: Record<string, unknown> | null
  updatedAt: Date
}

const SCOPE = { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }

function makeInstance(id: string, status: string, metadata: Record<string, unknown> | null = null): FakeInstance {
  return {
    id,
    status,
    tenantId: SCOPE.tenantId,
    organizationId: SCOPE.organizationId,
    retryCount: 0,
    waitVersion: 1,
    deletedAt: null,
    errorMessage: 'boom',
    errorDetails: { stack: 'x' },
    metadata,
    updatedAt: new Date(0),
  }
}

function makeHarness(instances: FakeInstance[]) {
  const byId = new Map(instances.map((row) => [row.id, row]))
  const findOne = jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
    const found = byId.get(where.id as string)
    if (!found) return null
    if (where.tenantId !== found.tenantId || where.organizationId !== found.organizationId) return null
    return found
  })
  const nativeUpdate = jest.fn(async (_entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
    const found = byId.get(where.id as string) as Record<string, unknown> | undefined
    if (!found) return 0
    if (!Object.entries(where).every(([key, value]) => key === 'currentStepId' || found[key] === value)) return 0
    found.status = data.status
    return 1
  })
  const em = {
    findOne,
    flush: jest.fn(async () => undefined),
    nativeUpdate,
    refresh: jest.fn(async () => undefined),
    transactional: jest.fn(async (work: (trx: unknown) => Promise<unknown>) => work(em)),
  }
  const progressService = {
    startJob: jest.fn(async () => undefined),
    updateProgress: jest.fn(async () => undefined),
    completeJob: jest.fn(async () => undefined),
    failJob: jest.fn(async () => undefined),
  }
  const container = {
    resolve: (name: string) => (name === 'em' ? em : name === 'progressService' ? progressService : null),
  }
  return { container, em, progressService, findOne, nativeUpdate }
}

describe('canApplyBulkReplay', () => {
  test('retry targets the failed and the parked, mirroring the single-instance route', () => {
    expect(canApplyBulkReplay('retry', 'FAILED')).toBe(true)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, { attention: { reason: 'ERROR_DIRECTIVE', at: 'x' } })).toBe(true)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, { attention: { reason: 'DISPOSITION_SLA_BREACH', at: 'x' } })).toBe(true)
    expect(canApplyBulkReplay('retry', 'COMPLETED')).toBe(false)
    expect(canApplyBulkReplay('retry', 'CANCELLED')).toBe(false)
  })

  test('retry refuses a PAUSED run without an attention marker — it is waiting, not parked', () => {
    expect(canApplyBulkReplay('retry', 'PAUSED')).toBe(false)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, null)).toBe(false)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, {})).toBe(false)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, { attention: null })).toBe(false)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, { attention: { reason: '', at: 'x' } })).toBe(false)
    expect(canApplyBulkReplay('retry', 'PAUSED', null, { attention: { reason: '   ', at: 'x' } })).toBe(false)
  })

  test('cancel targets only what is still in flight', () => {
    expect(canApplyBulkReplay('cancel', 'RUNNING')).toBe(true)
    expect(canApplyBulkReplay('cancel', 'PAUSED')).toBe(true)
    expect(canApplyBulkReplay('cancel', 'WAITING_FOR_ACTIVITIES')).toBe(true)
    expect(canApplyBulkReplay('cancel', 'COMPLETED')).toBe(false)
    expect(canApplyBulkReplay('cancel', 'FAILED')).toBe(false)
  })
})

describe('runBulkReplay', () => {
  beforeEach(() => {
    executeWorkflow.mockClear()
    completeWorkflow.mockClear()
    findOneWithDecryption.mockReset()
    findOneWithDecryption.mockImplementation((...args: unknown[]) => {
      const [em, entity, where, options] = args as [
        { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
        unknown,
        unknown,
        unknown,
      ]
      return options !== undefined ? em.findOne(entity, where, options) : em.findOne(entity, where)
    })
    executeWorkflow.mockImplementation(async () => ({ status: 'RUNNING' }))
  })

  test('replays every eligible instance and reports the summary', async () => {
    const harness = makeHarness([makeInstance('a', 'FAILED'), makeInstance('b', 'FAILED')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a', 'b'],
      scope: SCOPE,
    })

    expect(summary).toEqual({
      action: 'retry',
      requestedCount: 2,
      affectedCount: 2,
      skippedCount: 0,
      failedCount: 0,
    })
    expect(executeWorkflow).toHaveBeenCalledTimes(2)
  })

  test('skips retry of a proposal still awaiting disposition after its SLA', async () => {
    const attention = { reason: 'DISPOSITION_SLA_BREACH', stepId: 'review', at: '2026-01-01T00:00:00.000Z' }
    const parked = makeInstance('awaiting-review', 'PAUSED', { attention })
    const relaunch = makeInstance('failed-run', 'FAILED')
    const { container } = makeHarness([parked, relaunch])

    const summary = await runBulkReplay({
      container: container as never,
      progressJobId: null,
      action: 'retry',
      ids: [parked.id, relaunch.id],
      scope: SCOPE,
    })

    expect(summary).toMatchObject({ affectedCount: 1, skippedCount: 1, failedCount: 0 })
    expect(parked).toMatchObject({ status: 'PAUSED', retryCount: 0, metadata: { attention } })
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).toHaveBeenCalledWith(expect.anything(), container, relaunch.id, { userId: SCOPE.userId })
  })

  test('clears the attention marker so a replayed instance leaves the failure queue', async () => {
    const parked = makeInstance('a', 'PAUSED', { attention: { reason: 'failureQueue', at: 'x' }, labels: { k: 'v' } })
    const harness = makeHarness([parked])

    await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(parked.metadata).toEqual({ attention: null, labels: { k: 'v' } })
    expect(parked.status).toBe('RUNNING')
    expect(parked.retryCount).toBe(1)
    expect(parked.errorMessage).toBeNull()
  })

  test('leaves a run waiting on a signal untouched while replaying the parked one beside it', async () => {
    const parked = makeInstance('a', 'PAUSED', { attention: { reason: 'ERROR_DIRECTIVE', at: 'x' } })
    const waiting = makeInstance('b', 'PAUSED', { labels: { k: 'v' } })
    const harness = makeHarness([parked, waiting])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a', 'b'],
      scope: SCOPE,
    })

    expect(summary).toEqual({
      action: 'retry',
      requestedCount: 2,
      affectedCount: 1,
      skippedCount: 1,
      failedCount: 0,
    })
    expect(waiting.status).toBe('PAUSED')
    expect(waiting.retryCount).toBe(0)
    expect(waiting.metadata).toEqual({ labels: { k: 'v' } })
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
    expect(executeWorkflow).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'a', { userId: SCOPE.userId })
  })

  test('a parked run another caller resumed first is skipped, not replayed or announced twice (#7186)', async () => {
    const busEmit = jest.fn(async () => {})
    setGlobalEventBus({ emit: busEmit as never })
    const parked = makeInstance('a', 'PAUSED', { attention: { reason: 'failureQueue', at: 'x' } })
    const harness = makeHarness([parked])
    harness.nativeUpdate.mockResolvedValueOnce(0 as never)

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary).toMatchObject({ affectedCount: 0, skippedCount: 1, failedCount: 0 })
    expect(executeWorkflow).not.toHaveBeenCalled()
    expect(busEmit.mock.calls.filter((call) => call[0] === 'workflows.instance.resumed')).toHaveLength(0)
    setGlobalEventBus({ emit: async () => {} })
  })

  test('a parked run whose resume write wins publishes resumed once; a FAILED one publishes nothing (#7186)', async () => {
    const busEmit = jest.fn(async () => {})
    setGlobalEventBus({ emit: busEmit as never })
    const harness = makeHarness([
      makeInstance('a', 'PAUSED', { attention: { reason: 'failureQueue', at: 'x' } }),
      makeInstance('b', 'FAILED'),
    ])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a', 'b'],
      scope: SCOPE,
    })

    expect(summary).toMatchObject({ affectedCount: 2, skippedCount: 0 })
    const resumed = busEmit.mock.calls.filter((call) => call[0] === 'workflows.instance.resumed')
    expect(resumed).toHaveLength(1)
    expect(resumed[0][1]).toMatchObject({ id: 'a', status: 'RUNNING' })
    expect(harness.nativeUpdate).toHaveBeenCalledTimes(2)
    expect(harness.nativeUpdate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'b', status: 'FAILED', retryCount: 0, waitVersion: 1, deletedAt: null }),
      expect.objectContaining({ status: 'RUNNING', waitVersion: expect.anything(), updatedAt: expect.any(Date) }),
    )
    setGlobalEventBus({ emit: async () => {} })
  })

  test('a FAILED run another caller already reopened is skipped, never replayed twice (#13993)', async () => {
    const failed = makeInstance('a', 'FAILED')
    const harness = makeHarness([failed])
    harness.nativeUpdate.mockResolvedValueOnce(0 as never)

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary).toMatchObject({ affectedCount: 0, skippedCount: 1, failedCount: 0 })
    expect(failed.status).toBe('FAILED')
    expect(failed.retryCount).toBe(0)
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  test('skips an instance whose status the action cannot act on', async () => {
    const harness = makeHarness([makeInstance('a', 'COMPLETED')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.skippedCount).toBe(1)
    expect(summary.affectedCount).toBe(0)
    expect(executeWorkflow).not.toHaveBeenCalled()
  })

  test('skips an id that resolves to nothing under the caller scope, never acting on it', async () => {
    const foreign = makeInstance('a', 'FAILED')
    foreign.tenantId = 'other-tenant'
    const harness = makeHarness([foreign])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.skippedCount).toBe(1)
    expect(executeWorkflow).not.toHaveBeenCalled()
    expect(harness.findOne).toHaveBeenCalledWith(
      WorkflowInstance,
      expect.objectContaining({ tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId })
    )
  })

  test('one failing instance does not abort the batch — that is the point of triage', async () => {
    executeWorkflow.mockImplementationOnce(async () => {
      throw new Error('still broken')
    })
    const harness = makeHarness([makeInstance('a', 'FAILED'), makeInstance('b', 'FAILED')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a', 'b'],
      scope: SCOPE,
    })

    expect(summary.failedCount).toBe(1)
    expect(summary.affectedCount).toBe(1)
    expect(executeWorkflow).toHaveBeenCalledTimes(2)
  })

  test('a throwing telemetry runtime does not stop the batch or skip the final summary', async () => {
    const { reportError, unregister } = registerThrowingTelemetry()
    try {
      executeWorkflow.mockImplementationOnce(async () => {
        throw new Error('still broken')
      })
      const harness = makeHarness([makeInstance('a', 'FAILED'), makeInstance('b', 'FAILED')])

      const summary = await runBulkReplay({
        container: harness.container as never,
        progressJobId: 'job-1',
        action: 'retry',
        ids: ['a', 'b'],
        scope: SCOPE,
      })

      expect(reportError).toHaveBeenCalledTimes(1)
      expect(summary).toMatchObject({ failedCount: 1, affectedCount: 1 })
      expect(executeWorkflow).toHaveBeenCalledTimes(2)
      expect(harness.progressService.completeJob).toHaveBeenCalledTimes(1)
    } finally {
      unregister()
    }
  })

  test('skips a keyed instance whose key a newer open run holds, and keeps replaying the batch', async () => {
    const keyed = { ...makeInstance('keyed', 'FAILED'), businessKey: 'order:42', workflowId: 'wf-1' }
    const free = makeInstance('free', 'FAILED')
    findOneWithDecryption.mockResolvedValueOnce({ id: 'holder' })
    const harness = makeHarness([keyed, free])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['keyed', 'free'],
      scope: SCOPE,
    })

    expect(summary).toMatchObject({ affectedCount: 1, skippedCount: 1, failedCount: 0 })
    expect(keyed.status).toBe('FAILED')
    expect(keyed.retryCount).toBe(0)
    expect(free.status).toBe('RUNNING')
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
  })

  test('cancel routes through the executor rather than writing the status directly', async () => {
    const harness = makeHarness([makeInstance('a', 'RUNNING')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'cancel',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.affectedCount).toBe(1)
    expect(completeWorkflow).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'a', 'CANCELLED')
  })

  test('reports progress per instance and completes the job with the summary', async () => {
    const harness = makeHarness([makeInstance('a', 'FAILED'), makeInstance('b', 'FAILED')])

    await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a', 'b'],
      scope: SCOPE,
    })

    expect(harness.progressService.startJob).toHaveBeenCalledWith('job-1', expect.objectContaining({ tenantId: SCOPE.tenantId }))
    // One initial zero call plus one per instance.
    expect(harness.progressService.updateProgress).toHaveBeenCalledTimes(3)
    expect(harness.progressService.completeJob).toHaveBeenCalledWith(
      'job-1',
      { resultSummary: expect.objectContaining({ affectedCount: 2 }) },
      expect.anything()
    )
  })

  test('completes the job even when every instance failed, so the top bar never hangs', async () => {
    executeWorkflow.mockImplementation(async () => {
      throw new Error('nope')
    })
    const harness = makeHarness([makeInstance('a', 'FAILED')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.failedCount).toBe(1)
    expect(harness.progressService.completeJob).toHaveBeenCalled()
  })

  test('replays without progress tracking when the progress module is disabled (#9217)', async () => {
    const harness = makeHarness([makeInstance('a', 'FAILED')])
    const container = createContainer()
    container.register('em', asValue(harness.em))

    const summary = await runBulkReplay({
      container,
      progressJobId: 'job-1',
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.affectedCount).toBe(1)
    expect(executeWorkflow).toHaveBeenCalledTimes(1)
  })

  test('skips progress calls for a job queued without a progress job id', async () => {
    const harness = makeHarness([makeInstance('a', 'FAILED')])

    const summary = await runBulkReplay({
      container: harness.container as never,
      progressJobId: null,
      action: 'retry',
      ids: ['a'],
      scope: SCOPE,
    })

    expect(summary.affectedCount).toBe(1)
    expect(harness.progressService.startJob).not.toHaveBeenCalled()
    expect(harness.progressService.updateProgress).not.toHaveBeenCalled()
    expect(harness.progressService.completeJob).not.toHaveBeenCalled()
  })
})
