const resolveAccessForUserMock = jest.fn()
const canRunReportMock = jest.fn()
const loadScopedReportMock = jest.fn()
const loadDatasetMock = jest.fn()
const executeReportMock = jest.fn()
const notifyMock = jest.fn()
const emitMock = jest.fn().mockResolvedValue(undefined)

jest.mock('../lib/access', () => ({ resolveAccessForUser: (...a: unknown[]) => resolveAccessForUserMock(...a) }))
jest.mock('../lib/report-access', () => ({
  canRunReport: (...a: unknown[]) => canRunReportMock(...a),
  loadScopedReport: (...a: unknown[]) => loadScopedReportMock(...a),
}))
jest.mock('../lib/datasets-registry', () => ({ loadDataset: (...a: unknown[]) => loadDatasetMock(...a) }))
jest.mock('../lib/execute', () => ({
  definitionGroupKeys: jest.requireActual('../lib/execute').definitionGroupKeys,
  executeReport: (...a: unknown[]) => executeReportMock(...a),
  readBackgroundAggregateTimeoutMs: () => 300_000,
}))
jest.mock('../lib/notify', () => ({ notifyReportsUser: (...a: unknown[]) => notifyMock(...a) }))
jest.mock('../events', () => ({ emitReportsEvent: (...a: unknown[]) => emitMock(...a) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn().mockResolvedValue({}) }))
jest.mock('@open-mercato/shared/lib/email/send', () => ({ sendEmail: jest.fn() }))
jest.mock('../emails/ScheduledReportEmail', () => ({ ScheduledReportEmail: () => null }))
jest.mock('../data/entities', () => ({
  ReportExecution: class ReportExecution {},
  ReportSchedule: class ReportSchedule {},
  ReportSnapshot: class ReportSnapshot {},
  ReportSnapshotRow: class ReportSnapshotRow {},
}))

import { defineDataset } from '@open-mercato/shared/modules/reports/dsl'
import handle from '../workers/reports-snapshot-capture'
import { MAX_SCHEDULE_FAILURES } from '../workers/reports-schedule-execute'
import { pruneSnapshotRows } from '../workers/reports-executions-prune'

type SnapshotRecord = Record<string, unknown> & { failureCount: number; enabled: boolean; nextRunAt: Date | null }

function snapshot(overrides: Partial<SnapshotRecord> = {}): SnapshotRecord {
  return {
    id: 'snap_1',
    reportId: 'rep_1',
    ownerUserId: 'owner_1',
    name: 'Weekly pipeline',
    cadence: 'weekly:mon@09:00',
    timezone: 'UTC',
    paramsJson: {},
    retentionDays: 730,
    enabled: true,
    failureCount: 0,
    nextRunAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  }
}

function makeContext(record: SnapshotRecord, claimRows = 1) {
  const stored: Record<string, unknown>[] = []
  const em = {
    fork: () => em,
    findOne: jest.fn().mockResolvedValue(record),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => {
      stored.push(data)
      return data
    }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    nativeUpdate: jest.fn().mockResolvedValue(claimRows),
  }
  const ctx = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'queryEngine') return {}
      throw new Error(`unexpected resolve ${name}`)
    },
  }
  return { ctx: ctx as never, em, stored }
}

const dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'd',
  entityType: 'customers:deal',
  fields: [
    { key: 'stage', labelKey: 'f.stage', kind: 'enum' },
    { key: 'value', labelKey: 'f.value', kind: 'money', aggregations: ['sum'] },
  ],
})

const report = {
  id: 'rep_1',
  name: 'Pipeline',
  datasetId: 'customers.deals',
  definitionJson: {
    type: 'grouped',
    fields: ['stage', 'value'],
    groupBy: ['stage'],
    measures: [{ field: 'value', aggregation: 'sum', alias: 'pipeline' }],
    filters: [],
    sort: [],
  },
}

const job = { payload: { snapshotId: 'snap_1', tenantId: 't1', organizationId: 'o1' } }

describe('snapshot capture worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    loadScopedReportMock.mockResolvedValue(report)
    resolveAccessForUserMock.mockResolvedValue({ userId: 'owner_1', tenantId: 't1', organizationId: 'o1', userFeatures: new Set(['reports.view']), roleIds: new Set() })
    canRunReportMock.mockResolvedValue(true)
    loadDatasetMock.mockResolvedValue(dataset)
    executeReportMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { stage: 'open', pipeline: 100, _level: 0 },
        { stage: 'won', pipeline: 40, _level: 0 },
        { stage: null, pipeline: 140, _level: -1 },
      ],
      total: 3,
      meta: { duration_ms: 1, truncated: false, cap: 100, fields: [], columns: [] },
    })
  })

  test('runs as the owner and stores one row per group', async () => {
    const record = snapshot()
    const { ctx, stored } = makeContext(record)
    await handle(job, ctx)
    expect(executeReportMock.mock.calls[0][1]).toMatchObject({ userId: 'owner_1', readAllPages: true, timezone: 'UTC', timeoutMs: 300_000 })
    expect(stored.map((row) => row.rowJson)).toEqual([{ stage: 'open', pipeline: 100 }, { stage: 'won', pipeline: 40 }])
    expect(stored[0]).toMatchObject({ snapshotId: 'snap_1', tenantId: 't1', organizationId: 'o1' })
    expect(record).toMatchObject({ lastRowCount: 2, lastError: null, failureCount: 0 })
    expect(record.nextRunAt).not.toBeNull()
    expect(emitMock.mock.calls[0][0]).toBe('reports.snapshot.captured')
  })

  test('a lost claim does nothing', async () => {
    const { ctx, stored } = makeContext(snapshot(), 0)
    await handle(job, ctx)
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(stored).toHaveLength(0)
  })

  test('disabled snapshots are ignored', async () => {
    const { ctx } = makeContext(snapshot({ enabled: false }))
    await handle(job, ctx)
    expect(executeReportMock).not.toHaveBeenCalled()
  })

  test('owner without access fails, retries, and stores nothing', async () => {
    canRunReportMock.mockResolvedValue(false)
    const record = snapshot()
    const { ctx, stored } = makeContext(record)
    await handle(job, ctx)
    expect(stored).toHaveLength(0)
    expect(record).toMatchObject({ failureCount: 1, lastError: 'report_access_denied', enabled: true })
    expect(notifyMock).not.toHaveBeenCalled()
  })

  test(`after ${MAX_SCHEDULE_FAILURES} failures the snapshot is disabled and the owner notified`, async () => {
    executeReportMock.mockRejectedValue(new Error('boom'))
    const record = snapshot({ failureCount: MAX_SCHEDULE_FAILURES - 1 })
    const { ctx } = makeContext(record)
    await handle(job, ctx)
    expect(record).toMatchObject({ enabled: false, nextRunAt: null, lastError: 'execution_failed' })
    expect(notifyMock.mock.calls[0][1]).toBe('reports.snapshot_failed')
    expect(notifyMock.mock.calls[0][2]).toMatchObject({ recipientUserId: 'owner_1', sourceEntityId: 'snap_1' })
  })

  test('a report changed to a flat list is not snapshotable', async () => {
    loadScopedReportMock.mockResolvedValue({ ...report, definitionJson: { type: 'flat_list', fields: ['stage'], filters: [], sort: [] } })
    const record = snapshot()
    const { ctx } = makeContext(record)
    await handle(job, ctx)
    expect(record.lastError).toBe('report_not_snapshotable')
    expect(executeReportMock).not.toHaveBeenCalled()
  })
})

describe('pruneSnapshotRows', () => {
  test('applies each snapshot retention and drops rows of deleted snapshots', async () => {
    const now = new Date('2026-12-01T00:00:00Z')
    const em = {
      find: jest.fn().mockResolvedValue([
        { id: 's1', tenantId: 't1', organizationId: 'o1', retentionDays: 30, deletedAt: null },
        { id: 's2', tenantId: 't1', organizationId: 'o1', retentionDays: 730, deletedAt: new Date() },
      ]),
      nativeDelete: jest.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(9),
    }
    const pruned = await pruneSnapshotRows(em as never, now, { tenantId: 't1' })
    expect(pruned).toBe(13)
    expect(em.nativeDelete.mock.calls[0][1]).toEqual({
      snapshotId: 's1',
      tenantId: 't1',
      organizationId: 'o1',
      snapshotAt: { $lt: new Date('2026-11-01T00:00:00Z') },
    })
    expect(em.nativeDelete.mock.calls[1][1]).toEqual({ snapshotId: 's2', tenantId: 't1', organizationId: 'o1' })
  })
})
