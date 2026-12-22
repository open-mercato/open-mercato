const resolveAccessForUserMock = jest.fn()
const canRunReportMock = jest.fn()
const loadScopedReportMock = jest.fn()
const loadDatasetMock = jest.fn()
const executeReportMock = jest.fn()
const sendEmailMock = jest.fn()
const notifyMock = jest.fn()
const resolveScheduleRecipientsMock = jest.fn()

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
  readEnvCap: () => 50_000,
}))
jest.mock('@open-mercato/shared/lib/email/send', () => ({ sendEmail: (...a: unknown[]) => sendEmailMock(...a) }))
jest.mock('../lib/notify', () => ({ notifyReportsUser: (...a: unknown[]) => notifyMock(...a) }))
jest.mock('../lib/recipients', () => ({ resolveScheduleRecipients: (...a: unknown[]) => resolveScheduleRecipientsMock(...a) }))
jest.mock('../events', () => ({ emitReportsEvent: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ loadDictionary: jest.fn().mockResolvedValue({}) }))
jest.mock('../emails/ScheduledReportEmail', () => ({ ScheduledReportEmail: () => null }))
jest.mock('../data/entities', () => ({ ReportExecution: class ReportExecution {}, ReportSchedule: class ReportSchedule {} }))

import handle, { MAX_SCHEDULE_FAILURES, SCHEDULE_RETRY_BASE_MS, computeRetryAt, readScheduleCondition } from '../workers/reports-schedule-execute'

type ScheduleRow = Record<string, unknown> & { failureCount: number; enabled: boolean; nextRunAt: Date | null }

function makeContext(schedule: ScheduleRow, claimRows = 1) {
  const created: Record<string, unknown>[] = []
  const em = {
    fork: () => em,
    findOne: jest.fn().mockResolvedValue(schedule),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => {
      const row = { id: `exec_${created.length + 1}`, ...data }
      created.push(row)
      return row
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
  return { ctx: ctx as never, created, em }
}

function schedule(overrides: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id: 'sch_1',
    reportId: 'rep_1',
    ownerUserId: 'owner_1',
    name: 'Weekly',
    cadence: 'weekly:mon@09:00',
    timezone: 'UTC',
    recipientsJson: [{ type: 'user', userId: 'u2' }],
    paramsJson: {},
    formatsJson: ['csv', 'xlsx'],
    enabled: true,
    failureCount: 0,
    nextRunAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  }
}

const job = { payload: { scheduleId: 'sch_1', tenantId: 't1', organizationId: 'o1' } }

type AccessRow = { userId: string; tenantId: string; organizationId: string; userFeatures: Set<string>; roleIds: Set<string> }

function accessFor(userId: string, features: string[]): AccessRow {
  return { userId, tenantId: 't1', organizationId: 'o1', userFeatures: new Set(features), roleIds: new Set() }
}

const RESULT = { mode: 'sync', rows: [{ id: 'o1' }], total: 1, meta: { duration_ms: 1, truncated: false, cap: 100, fields: ['id'], columns: [{ key: 'id', kind: 'id' }] } }

describe('F-A5 — schedules run per recipient with live ACL', () => {
  let accessByUser: Record<string, AccessRow>
  beforeEach(() => {
    jest.clearAllMocks()
    loadScopedReportMock.mockResolvedValue({ id: 'rep_1', name: 'Revenue', ownerUserId: 'author', datasetId: 'sales.orders', definitionJson: { type: 'flat_list', fields: ['id'], filters: [], sort: [] } })
    accessByUser = {
      owner_1: accessFor('owner_1', ['reports.view', 'sales.view']),
      author: accessFor('author', ['reports.view', 'sales.view']),
      u2: accessFor('u2', ['reports.view', 'sales.view']),
      u3: accessFor('u3', ['sales.view']),
    }
    resolveAccessForUserMock.mockImplementation(async (_ctx: unknown, _em: unknown, userId: string) => accessByUser[userId])
    loadDatasetMock.mockResolvedValue({ id: 'sales.orders' })
    executeReportMock.mockResolvedValue(RESULT)
    resolveScheduleRecipientsMock.mockResolvedValue({ users: [{ userId: 'u2', email: 'u2@example.com' }], externalEmails: [] })
    sendEmailMock.mockResolvedValue(undefined)
    canRunReportMock.mockResolvedValue(true)
  })

  test('executes with the recipient features (never the owner) and emails base64 attachments', async () => {
    const row = schedule()
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    const execInput = executeReportMock.mock.calls[0][1]
    expect(execInput.userId).toBe('u2')
    expect(Array.from(execInput.userFeatures)).toEqual(['reports.view', 'sales.view'])
    expect(execInput.readAllPages).toBe(true)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock.mock.calls[0][0].to).toBe('u2@example.com')
    const attachments = sendEmailMock.mock.calls[0][0].attachments as Array<{ filename: string; content: string }>
    expect(attachments.map((a) => a.filename)).toEqual(['Revenue.csv', 'Revenue.xlsx'])
    expect(Buffer.from(attachments[0].content, 'base64').toString('utf8')).toContain('o1')
    expect(created[0]).toMatchObject({ status: 'completed', requestedByUserId: 'owner_1' })
    expect(row.failureCount).toBe(0)
  })

  test('a schedule with exportDetails runs grouped reports with their Details rows', async () => {
    const definitionJson = { type: 'grouped', fields: ['title'], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] }
    loadScopedReportMock.mockResolvedValue({ id: 'rep_1', name: 'Revenue', ownerUserId: 'author', datasetId: 'sales.orders', definitionJson })
    await handle(job, makeContext(schedule({ exportDetails: true })).ctx)
    expect(executeReportMock.mock.calls[0][1].details).toEqual({ maxRows: 50_000 })
    executeReportMock.mockClear()
    await handle(job, makeContext(schedule()).ctx)
    expect(executeReportMock.mock.calls[0][1].details).toBeUndefined()
  })

  test('each recipient runs separately on a per-user dataset', async () => {
    resolveScheduleRecipientsMock.mockResolvedValue({
      users: [{ userId: 'u2', email: 'u2@example.com' }, { userId: 'author', email: 'a@example.com' }],
      externalEmails: [],
    })
    const { ctx } = makeContext(schedule())
    await handle(job, ctx)
    expect(executeReportMock.mock.calls.map((call) => call[1].userId)).toEqual(['u2', 'author'])
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(['u2@example.com', 'a@example.com'])
  })

  test('organization-scoped datasets share one run per feature set', async () => {
    loadDatasetMock.mockResolvedValue({ id: 'sales.orders', rowScope: 'organization' })
    resolveScheduleRecipientsMock.mockResolvedValue({
      users: [{ userId: 'u2', email: 'u2@example.com' }, { userId: 'author', email: 'a@example.com' }],
      externalEmails: [],
    })
    const { ctx } = makeContext(schedule())
    await handle(job, ctx)
    expect(executeReportMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock).toHaveBeenCalledTimes(2)
  })

  test('recipients without access are skipped and listed in the owner notification', async () => {
    resolveScheduleRecipientsMock.mockResolvedValue({
      users: [{ userId: 'u2', email: 'u2@example.com' }, { userId: 'u3', email: 'u3@example.com' }],
      externalEmails: [],
    })
    const { ctx } = makeContext(schedule())
    await handle(job, ctx)
    expect(executeReportMock).toHaveBeenCalledTimes(1)
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(['u2@example.com'])
    expect(notifyMock).toHaveBeenCalledWith(
      ctx,
      'reports.schedule_delivered',
      expect.objectContaining({ bodyVariables: expect.objectContaining({ skipped: '1', skippedRecipients: 'u3@example.com' }) }),
      { tenantId: 't1', organizationId: 'o1' },
    )
  })

  test('legacy schedules without an owner check the report owner', async () => {
    const { ctx } = makeContext(schedule({ ownerUserId: null }))
    await handle(job, ctx)
    expect(resolveAccessForUserMock.mock.calls[0][2]).toBe('author')
  })

  test('owner lost access → fails closed, counts the failure, no email', async () => {
    canRunReportMock.mockResolvedValue(false)
    const row = schedule()
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(row.failureCount).toBe(1)
    expect(created[0]).toMatchObject({ status: 'failed', errorText: 'report_access_denied' })
    expect(notifyMock).not.toHaveBeenCalled()
  })

  test(`after ${MAX_SCHEDULE_FAILURES} failures the schedule is disabled and the owner notified`, async () => {
    canRunReportMock.mockResolvedValue(false)
    const row = schedule({ failureCount: MAX_SCHEDULE_FAILURES - 1 })
    const { ctx } = makeContext(row)
    await handle(job, ctx)
    expect(row.enabled).toBe(false)
    expect(row.nextRunAt).toBeNull()
    expect(notifyMock).toHaveBeenCalledWith(ctx, 'reports.schedule_failed', expect.objectContaining({ recipientUserId: 'owner_1' }), { tenantId: 't1', organizationId: 'o1' })
  })

  test('external recipients on a non-admin recipient-mode schedule disable it at once', async () => {
    resolveScheduleRecipientsMock.mockResolvedValue({ users: [], externalEmails: ['x@ext.com'] })
    const row = schedule()
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(row.enabled).toBe(false)
    expect(created[0]).toMatchObject({ status: 'failed', errorText: 'external_recipients_not_allowed' })
    expect(notifyMock).toHaveBeenCalledWith(
      ctx,
      'reports.schedule_failed',
      expect.objectContaining({ bodyVariables: expect.objectContaining({ reason: 'external_recipients_not_allowed' }) }),
      { tenantId: 't1', organizationId: 'o1' },
    )
  })

  test('the failure notification carries the reason code so the reader locale can translate it', async () => {
    canRunReportMock.mockResolvedValue(false)
    const { ctx } = makeContext(schedule({ failureCount: MAX_SCHEDULE_FAILURES - 1 }))
    await handle(job, ctx)
    const call = notifyMock.mock.calls.find((entry) => entry[1] === 'reports.schedule_failed')
    expect(call?.[2].bodyVariables).toMatchObject({ reasonCode: 'report_access_denied', reason: expect.any(String) })
  })

  test('run as owner (admin) runs once as the owner and includes external addresses', async () => {
    accessByUser.owner_1 = accessFor('owner_1', ['reports.*'])
    resolveScheduleRecipientsMock.mockResolvedValue({ users: [{ userId: 'u3', email: 'u3@example.com' }], externalEmails: ['x@ext.com'] })
    const { ctx } = makeContext(schedule({ runAs: 'owner' }))
    await handle(job, ctx)
    expect(executeReportMock).toHaveBeenCalledTimes(1)
    expect(executeReportMock.mock.calls[0][1].userId).toBe('owner_1')
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(['u3@example.com', 'x@ext.com'])
  })

  test('run as owner without reports.admin fails closed', async () => {
    const row = schedule({ runAs: 'owner' })
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(created[0]).toMatchObject({ status: 'failed', errorText: 'run_as_owner_requires_admin' })
  })

  test('a run whose claim is lost (concurrent worker) does nothing', async () => {
    const row = schedule()
    const { ctx, created } = makeContext(row, 0)
    await handle(job, ctx)
    expect(created).toHaveLength(0)
    expect(executeReportMock).not.toHaveBeenCalled()
    expect(sendEmailMock).not.toHaveBeenCalled()
  })

  test('the claim compares against the next_run_at value that was read', async () => {
    const row = schedule()
    const original = row.nextRunAt
    const { ctx, em } = makeContext(row)
    await handle(job, ctx)
    expect(em.nativeUpdate.mock.calls[0][1]).toMatchObject({ id: 'sch_1', nextRunAt: { $gte: original, $lt: new Date(original.getTime() + 1) } })
  })

  test('a failed run is retried with backoff instead of on the next tick', async () => {
    canRunReportMock.mockResolvedValue(false)
    const row = schedule()
    const { ctx } = makeContext(row)
    const before = Date.now()
    await handle(job, ctx)
    expect(row.enabled).toBe(true)
    expect(row.nextRunAt?.getTime() ?? 0).toBeGreaterThanOrEqual(before + SCHEDULE_RETRY_BASE_MS - 1000)
  })
})

describe('computeRetryAt', () => {
  const now = new Date('2026-01-01T00:00:00Z')
  test('doubles per consecutive failure', () => {
    expect(computeRetryAt(now, 1, null).getTime() - now.getTime()).toBe(SCHEDULE_RETRY_BASE_MS)
    expect(computeRetryAt(now, 2, null).getTime() - now.getTime()).toBe(2 * SCHEDULE_RETRY_BASE_MS)
  })
  test('never later than the next regular run', () => {
    const regular = new Date(now.getTime() + 60_000)
    expect(computeRetryAt(now, 2, regular)).toEqual(regular)
  })
})

describe('spec 8 — conditional alerts', () => {
  const groupedReport = {
    id: 'rep_1',
    name: 'Pipeline',
    ownerUserId: 'author',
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
  const result = (open: number) => ({
    mode: 'sync',
    rows: [{ stage: 'open', pipeline: open }, { stage: 'won', pipeline: 10 }],
    total: 2,
    meta: {
      duration_ms: 1,
      truncated: false,
      cap: 100,
      fields: ['stage', 'pipeline'],
      columns: [{ key: 'stage', kind: 'text' }, { key: 'pipeline', kind: 'float' }],
    },
  })

  beforeEach(() => {
    jest.clearAllMocks()
    loadScopedReportMock.mockResolvedValue(groupedReport)
    const access = accessFor('u2', ['reports.view', 'customers.view'])
    resolveAccessForUserMock.mockImplementation(async (_ctx: unknown, _em: unknown, userId: string) => ({ ...access, userId }))
    loadDatasetMock.mockResolvedValue({ id: 'customers.deals' })
    resolveScheduleRecipientsMock.mockResolvedValue({ users: [{ userId: 'u2', email: 'u2@example.com' }], externalEmails: [] })
    sendEmailMock.mockResolvedValue(undefined)
    canRunReportMock.mockResolvedValue(true)
  })

  test('condition not met → no email, no notification, execution skipped, state stored', async () => {
    executeReportMock.mockResolvedValue(result(50))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100 } })
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(notifyMock).not.toHaveBeenCalled()
    expect(created[0]).toMatchObject({ status: 'skipped' })
    const state = row.lastConditionValue as Record<string, { values: Record<string, number>; met: boolean }>
    const entries = Object.values(state)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ met: false, values: { __total: 60 } })
  })

  test('condition met → email and in-app notification per recipient', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100 } })
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const alertCalls = notifyMock.mock.calls.filter((call) => call[1] === 'reports.alert_triggered')
    expect(alertCalls).toHaveLength(1)
    expect(alertCalls[0][2]).toMatchObject({ recipientUserId: 'u2', sourceEntityId: 'rep_1' })
    expect(created[0]).toMatchObject({ status: 'completed' })
  })

  test('the in-app alert names an unnamed measure by its label, with the codes to rebuild it', async () => {
    loadScopedReportMock.mockResolvedValue({
      ...groupedReport,
      definitionJson: { ...groupedReport.definitionJson, measures: [{ field: 'value', aggregation: 'sum' }] },
    })
    loadDatasetMock.mockResolvedValue({ id: 'customers.deals', fields: [{ key: 'value', labelKey: 'customers.deals.fields.value', kind: 'money' }] })
    executeReportMock.mockResolvedValue({
      ...result(0),
      rows: [{ stage: 'open', sum_value: 150 }, { stage: 'won', sum_value: 10 }],
      meta: { ...result(0).meta, fields: ['stage', 'sum_value'] },
    })
    const row = schedule({ conditionJson: { measure: 'sum_value', op: '>', value: 100, channels: ['in_app'] } })
    const { ctx } = makeContext(row)
    await handle(job, ctx)
    const alert = notifyMock.mock.calls.find((call) => call[1] === 'reports.alert_triggered')
    expect(alert?.[2].bodyVariables).toMatchObject({
      measure: 'sum · value',
      measureAggregation: 'sum',
      measureField: 'value',
      measureLabelKey: 'customers.deals.fields.value',
    })
    expect(alert?.[2].bodyVariables.measure).not.toBe('sum_value')
  })

  test('in-app only channel sends no email', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100, channels: ['in_app'] } })
    const { ctx } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(notifyMock.mock.calls.some((call) => call[1] === 'reports.alert_triggered')).toBe(true)
  })

  test('DELIV-08: the delivery summary counts in-app recipients of an in-app-only alert', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100, channels: ['in_app'] } })
    const { ctx } = makeContext(row)
    await handle(job, ctx)
    const summary = notifyMock.mock.calls.find((call) => call[1] === 'reports.schedule_delivered')
    expect(summary?.[2]).toMatchObject({ bodyVariables: expect.objectContaining({ delivered: '1' }) })
  })

  test('DELIV-08: a recipient reached by email and in-app counts once', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100, channels: ['email', 'in_app'] } })
    const { ctx } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const summary = notifyMock.mock.calls.find((call) => call[1] === 'reports.schedule_delivered')
    expect(summary?.[2]).toMatchObject({ bodyVariables: expect.objectContaining({ delivered: '1' }) })
  })

  test('notify-once suppresses a repeat while the condition holds', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'pipeline', op: '>', value: 100, notifyOnce: true } })
    const first = makeContext(row)
    await handle(job, first.ctx)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    row.nextRunAt = new Date('2026-01-02T00:00:00Z')
    const second = makeContext(row)
    await handle(job, second.ctx)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(second.created[0]).toMatchObject({ status: 'skipped' })
  })

  test('a condition on a measure the report no longer has disables the schedule', async () => {
    executeReportMock.mockResolvedValue(result(150))
    const row = schedule({ conditionJson: { measure: 'gone', op: '>', value: 1 } })
    const { ctx, created } = makeContext(row)
    await handle(job, ctx)
    expect(sendEmailMock).not.toHaveBeenCalled()
    expect(created[0]).toMatchObject({ status: 'failed', errorText: 'alert_measure_missing' })
    expect(row.enabled).toBe(false)
  })

  test('readScheduleCondition rejects stored junk', () => {
    expect(readScheduleCondition(null)).toBeNull()
    expect(() => readScheduleCondition({ measure: 'x', op: 'between', value: 1 })).toThrow()
  })
})
