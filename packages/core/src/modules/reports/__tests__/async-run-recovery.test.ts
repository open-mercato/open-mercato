/**
 * DELIV-02: an async run whose setup throws (dataset registry, DB, ACL) must
 * settle as `failed`, dispatch dedupe must not hand out executions older than
 * the async timeout, and cancel settles an orphaned `running` row at once.
 */
const resolveAccessForUserMock = jest.fn()
const canRunReportMock = jest.fn()
const loadScopedReportMock = jest.fn()
const loadDatasetMock = jest.fn()
const executeReportMock = jest.fn()
const enqueueMock = jest.fn().mockResolvedValue(undefined)

jest.mock('../lib/access', () => ({ resolveAccessForUser: (...a: unknown[]) => resolveAccessForUserMock(...a) }))
jest.mock('../lib/report-access', () => ({
  canRunReport: (...a: unknown[]) => canRunReportMock(...a),
  loadScopedReport: (...a: unknown[]) => loadScopedReportMock(...a),
}))
jest.mock('../lib/datasets-registry', () => ({ loadDataset: (...a: unknown[]) => loadDatasetMock(...a) }))
jest.mock('../lib/execute', () => ({
  executeReport: (...a: unknown[]) => executeReportMock(...a),
  readAsyncCap: () => 1000,
}))
jest.mock('../lib/notify', () => ({ notifyReportsUser: jest.fn(), executionResultHref: () => '/x' }))
jest.mock('../lib/queues', () => ({
  REPORTS_ASYNC_EXECUTE_QUEUE: 'reports-async-execute',
  getAsyncExecuteQueue: () => ({ enqueue: enqueueMock }),
}))
jest.mock('../data/entities', () => ({
  Report: class Report {},
  ReportExecution: class ReportExecution {},
}))

import handle from '../workers/reports-async-execute'
import { dispatchAsyncRun } from '../lib/async-run'
import { cancelExecutionCommand } from '../commands/execution'
import { readTierConfig } from '../lib/tiers'

const scope = { tenantId: 'tenant_1', organizationId: 'org_1' }

function makeEm(execution: Record<string, unknown> | null) {
  const em: Record<string, jest.Mock> & { fork: () => unknown } = {
    fork: () => em,
    findOne: jest.fn().mockResolvedValue(execution),
    flush: jest.fn().mockResolvedValue(undefined),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => ({ id: 'exec_new', ...data })),
    persist: jest.fn(),
  } as never
  return em
}

function container(em: unknown) {
  return {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'queryEngine') return {}
      throw new Error(`unexpected resolve ${name}`)
    },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('reports-async-execute worker', () => {
  test('a setup error (dataset registry cannot load) settles the execution as failed', async () => {
    const execution: Record<string, unknown> = { id: 'exec_1', status: 'pending', progressJobId: null, cancelRequestedAt: null }
    const em = makeEm(execution)
    loadScopedReportMock.mockResolvedValue({ id: 'rep_1', datasetId: 'customers.deals', name: 'R' })
    resolveAccessForUserMock.mockResolvedValue({ userId: 'user_1', userFeatures: new Set(['*']), ...scope })
    canRunReportMock.mockResolvedValue(true)
    loadDatasetMock.mockRejectedValue(new Error("Cannot find package '@/.mercato'"))

    await expect(
      handle(
        { payload: { executionId: 'exec_1', requestedByUserId: 'user_1', reportId: 'rep_1', params: {}, requestedAt: '', ...scope } },
        container(em),
      ),
    ).rejects.toThrow('@/.mercato')
    expect(execution.status).toBe('failed')
    expect(execution.errorText).toContain('@/.mercato')
    expect(execution.completedAt).toBeInstanceOf(Date)
    expect(executeReportMock).not.toHaveBeenCalled()
  })

  test('an access resolution error also settles the execution', async () => {
    const execution: Record<string, unknown> = { id: 'exec_2', status: 'pending', progressJobId: null, cancelRequestedAt: null }
    const em = makeEm(execution)
    loadScopedReportMock.mockResolvedValue({ id: 'rep_1', datasetId: 'customers.deals', name: 'R' })
    resolveAccessForUserMock.mockRejectedValue(new Error('db down'))

    await expect(
      handle(
        { payload: { executionId: 'exec_2', requestedByUserId: 'user_1', reportId: 'rep_1', params: {}, requestedAt: '', ...scope } },
        container(em),
      ),
    ).rejects.toThrow('db down')
    expect(execution.status).toBe('failed')
  })
})

describe('dispatchAsyncRun dedupe', () => {
  test('only reuses executions started within the async timeout', async () => {
    const em = makeEm(null)
    const before = Date.now()
    const out = await dispatchAsyncRun({
      em: em as never,
      report: { id: 'rep_1', name: 'R' } as never,
      access: { userId: 'user_1', userFeatures: new Set(['*']), ...scope } as never,
      params: {},
    })
    expect(out.deduplicated).toBe(false)
    const where = em.findOne.mock.calls[0][1] as { startedAt?: { $gt?: Date } }
    const cutoff = where.startedAt?.$gt
    expect(cutoff).toBeInstanceOf(Date)
    const expected = before - readTierConfig().asyncTimeoutMs
    expect(Math.abs((cutoff as Date).getTime() - expected)).toBeLessThan(5_000)
    expect(enqueueMock).toHaveBeenCalledTimes(1)
  })
})

describe('reports.execution.cancel', () => {
  function runCancel(execution: Record<string, unknown>) {
    const em = makeEm(execution)
    return cancelExecutionCommand.execute({ id: '5c1f2a52-5b8d-4b8f-9f55-0d7f2f0c8b11' }, {
      container: container(em),
      auth: { sub: 'user_1', tenantId: scope.tenantId, orgId: scope.organizationId },
      selectedOrganizationId: scope.organizationId,
    } as never)
  }

  test('a running execution older than the async timeout is cancelled at once (no worker left)', async () => {
    const startedAt = new Date(Date.now() - readTierConfig().asyncTimeoutMs - 60_000)
    const execution: Record<string, unknown> = { id: 'exec_old', status: 'running', requestedByUserId: 'user_1', startedAt, cancelRequestedAt: null }
    const result = await runCancel(execution)
    expect(result.status).toBe('cancelled')
    expect(execution.completedAt).toBeInstanceOf(Date)
  })

  test('a live running execution is only asked to stop', async () => {
    const execution: Record<string, unknown> = { id: 'exec_live', status: 'running', requestedByUserId: 'user_1', startedAt: new Date(), cancelRequestedAt: null }
    const result = await runCancel(execution)
    expect(result.status).toBe('running')
    expect(execution.cancelRequestedAt).toBeInstanceOf(Date)
  })
})
