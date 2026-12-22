import { canReuseUtcResult, definitionUsesTimeZone, reportTimeZone } from '../lib/report-timezone'
import { dashboardTileRunSchema, reportPreviewSchema, reportRunSchema } from '../data/validators'
import { peekReportCache } from '../lib/result-cache'
import { defineDataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

const grouped = (over: Record<string, unknown> = {}): ReportDefinition => ({
  type: 'grouped',
  fields: [],
  groupBy: ['status'],
  measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
  filters: [],
  sort: [],
  ...over,
}) as ReportDefinition

describe('BUILDER-12: report timezone', () => {
  test('reportTimeZone keeps valid IANA zones and falls back to UTC', () => {
    expect(reportTimeZone('Europe/Warsaw')).toBe('Europe/Warsaw')
    expect(reportTimeZone('Mars/Olympus')).toBe('UTC')
    expect(reportTimeZone(undefined)).toBe('UTC')
  })

  test('run, preview and tile run bodies accept a valid timeZone and reject an unknown one', () => {
    expect(reportRunSchema.safeParse({ timeZone: 'Europe/Warsaw' }).success).toBe(true)
    expect(reportRunSchema.safeParse({ timeZone: 'Mars/Olympus' }).success).toBe(false)
    expect(dashboardTileRunSchema.safeParse({ timeZone: 'America/New_York' }).success).toBe(true)
    expect(dashboardTileRunSchema.safeParse({ timeZone: 'nope' }).success).toBe(false)
    const preview = { datasetId: 'customers.deals', definition: grouped() }
    expect(reportPreviewSchema.safeParse({ ...preview, timeZone: 'Asia/Tokyo' }).success).toBe(true)
    expect(reportPreviewSchema.safeParse({ ...preview, timeZone: 'x/y' }).success).toBe(false)
  })

  test('definitionUsesTimeZone: granularity, relative dates and TODAY()', () => {
    expect(definitionUsesTimeZone(grouped())).toBe(false)
    expect(definitionUsesTimeZone(grouped({ groupBy: ['closed_at'], granularity: { closed_at: 'month' } }))).toBe(true)
    expect(definitionUsesTimeZone(grouped({ filters: [{ kind: 'group', op: 'or', children: [{ kind: 'relative_date', field: 'closed_at', op: 'on', anchor: 'today' }] }] }))).toBe(true)
    expect(definitionUsesTimeZone(grouped({ formulas: [{ alias: 'age', expr: 'DATE_DIFF(day, closed_at, TODAY())', kind: 'number' }] }))).toBe(true)
    expect(canReuseUtcResult(grouped({ granularity: { status: 'month' } }), 'UTC')).toBe(true)
    expect(canReuseUtcResult(grouped({ granularity: { status: 'month' } }), 'Europe/Warsaw')).toBe(false)
    expect(canReuseUtcResult(grouped(), 'Europe/Warsaw')).toBe(true)
  })

  test('the result cache keys runs by timezone', async () => {
    const keys: string[] = []
    const cache = { get: async (key: string) => { keys.push(key); return null }, set: async () => undefined }
    const dataset = defineDataset({ id: 'customers.deals', moduleId: 'customers', labelKey: 'd', entityType: 'customers:deal', fields: [{ key: 'id', labelKey: 'id', kind: 'id' }] })
    const input = { dataset, definition: grouped(), userFeatures: new Set<string>(), tenantId: 't', organizationId: 'o' }
    await peekReportCache({ ...input }, { cache: cache as never, reportId: 'r', dataset })
    await peekReportCache({ ...input, timezone: 'UTC' }, { cache: cache as never, reportId: 'r', dataset })
    await peekReportCache({ ...input, timezone: 'Europe/Warsaw' }, { cache: cache as never, reportId: 'r', dataset })
    expect(keys[0]).toBe(keys[1])
    expect(keys[2]).not.toBe(keys[0])
  })
})
