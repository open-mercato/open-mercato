/**
 * DELIV-07: exported dates follow spec 4 (writers): CSV / JSON datetimes are
 * ISO 8601 in the export time zone, dates are `YYYY-MM-DD` in that zone, and
 * XLSX datetime serials carry the wall-clock time of that zone. The
 * QueryEngine returns timestamps as Postgres text, not `Date`s.
 */
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ExecutionResult } from '../lib/execute'
import { normalizeExportDateValue, planExportColumns, serializeReportResult } from '../lib/export'
import { buildXlsx, toExcelSerial } from '../lib/xlsx'
import { readZip } from './support/zip'

const PG_TEXT = '2026-12-04 15:42:37.255+00'

describe('normalizeExportDateValue', () => {
  test('Postgres timestamp text becomes ISO 8601 with the zone offset', () => {
    expect(normalizeExportDateValue(PG_TEXT, 'datetime', 'Europe/Warsaw')).toBe('2026-12-04T16:42:37.255+01:00')
    expect(normalizeExportDateValue(PG_TEXT, 'datetime', 'UTC')).toBe('2026-12-04T15:42:37.255+00:00')
    expect(normalizeExportDateValue(PG_TEXT, 'datetime', undefined)).toBe('2026-12-04T15:42:37.255+00:00')
    expect(normalizeExportDateValue(new Date('2026-07-01T12:00:00Z'), 'datetime', 'America/New_York')).toBe('2026-07-01T08:00:00.000-04:00')
  })

  test('dates are the calendar day in the zone; date-only values stay as they are', () => {
    expect(normalizeExportDateValue('2026-12-04', 'date', 'Asia/Tokyo')).toBe('2026-12-04')
    expect(normalizeExportDateValue('2026-12-04 20:00:00+00', 'date', 'Asia/Tokyo')).toBe('2026-12-05')
  })

  test('unparseable values and unknown zones degrade safely', () => {
    expect(normalizeExportDateValue('not a date', 'datetime', 'UTC')).toBe('not a date')
    expect(normalizeExportDateValue(PG_TEXT, 'datetime', 'Mars/Olympus')).toBe('2026-12-04T15:42:37.255+00:00')
  })
})

const descriptors = [
  { key: 'title', label: 'Title', kind: 'text' },
  { key: 'created_at', label: 'Created', kind: 'datetime' },
  { key: 'due', label: 'Due', kind: 'date' },
] as unknown as NonNullable<ExecutionResult['meta']['columns']>

const definition: ReportDefinition = { type: 'flat_list', fields: ['title', 'created_at', 'due'], filters: [], sort: [] }
const result: ExecutionResult = {
  mode: 'sync',
  rows: [{ title: '2026-12-04 15:42:37.255+00', created_at: PG_TEXT, due: '2026-12-31' }, { title: 'x', created_at: null, due: null }],
  total: 2,
  meta: { duration_ms: 0, truncated: false, cap: 100, columns: descriptors },
}

describe('export plan and writers', () => {
  test('the column plan maps date columns only', () => {
    const plan = planExportColumns(
      [{ field: 'title', header: 'Title' }, { field: 'created_at', header: 'Created' }, { field: 'due', header: 'Due' }],
      descriptors,
      undefined,
      { timeZone: 'Europe/Warsaw' },
    )
    expect(plan.mapRow(result.rows[0])).toEqual({ title: '2026-12-04 15:42:37.255+00', created_at: '2026-12-04T16:42:37.255+01:00', due: '2026-12-31' })
    expect(plan.mapRow(result.rows[1])).toEqual({ title: 'x', created_at: null, due: null })
  })

  test('CSV writes ISO 8601 datetimes in the export zone', () => {
    const csv = serializeReportResult(definition, result, 'csv', { timeZone: 'Europe/Warsaw' }).body.toString()
    expect(csv).toContain(',2026-12-04T16:42:37.255+01:00,2026-12-31')
    expect(csv).not.toContain(`,${PG_TEXT},`)
  })

  test('XLSX datetime serials carry the export zone wall clock', () => {
    const body = serializeReportResult(definition, result, 'xlsx', { timeZone: 'Europe/Warsaw' }).body as Buffer
    const sheet = readZip(body)['xl/worksheets/sheet1.xml']
    const wallClock = toExcelSerial(new Date('2026-12-04T16:42:37.255Z'))
    expect(sheet).toContain(`<v>${wallClock}</v>`)
    expect(sheet).toContain(`<v>${Math.floor(toExcelSerial(new Date('2026-12-31T00:00:00Z')))}</v>`)
  })

  test('buildXlsx keeps UTC serials without a zone', () => {
    const body = buildXlsx({ columns: [{ key: 'at', header: 'At', kind: 'datetime' }], rows: [{ at: PG_TEXT }] })
    const sheet = readZip(body)['xl/worksheets/sheet1.xml']
    expect(sheet).toContain(`<v>${toExcelSerial(new Date('2026-12-04T15:42:37.255Z'))}</v>`)
  })
})
