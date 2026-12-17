import { capPreviewRows, withPreviewLimit } from '../lib/preview-limit'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

const grouped = (over: Partial<Extract<ReportDefinition, { type: 'grouped' }>> = {}): Extract<ReportDefinition, { type: 'grouped' }> => ({
  type: 'grouped',
  fields: [],
  groupBy: ['probability'],
  measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
  filters: [],
  sort: [{ field: 'v', dir: 'desc' }],
  ...over,
})

describe('BUILDER-03: preview keeps the report top N', () => {
  test('a report limit below the preview cap is kept, not replaced', () => {
    expect(withPreviewLimit(grouped({ limit: 3, otherBucket: true }), 10)).toMatchObject({ limit: 3, otherBucket: true })
  })

  test('a report limit above the preview cap is capped', () => {
    expect(withPreviewLimit(grouped({ limit: 50 }), 10)).toMatchObject({ limit: 10 })
  })

  test('without a report limit the preview caps groups but adds no Other row', () => {
    const out = withPreviewLimit(grouped({ otherBucket: true }), 10)
    expect(out).toMatchObject({ limit: 10, otherBucket: false })
  })

  test('flat lists, pivots and summaries are left alone', () => {
    const flat: ReportDefinition = { type: 'flat_list', fields: ['id'], filters: [], sort: [], limit: 5 }
    expect(withPreviewLimit(flat, 10)).toBe(flat)
  })

  test('the row cap keeps the Other row and ROLLUP totals', () => {
    const rows = [
      { p: 100, v: 3 },
      { p: 90, v: 2 },
      { p: 75, v: 1 },
      { p: null, v: 9, _other: true },
    ]
    expect(capPreviewRows(rows, 3)).toEqual(rows)
    const rollup = [
      { s: 'a', _level: 0 },
      { s: 'b', _level: 0 },
      { s: 'c', _level: 0 },
      { s: null, _level: -1 },
    ]
    expect(capPreviewRows(rollup, 2)).toEqual([rollup[0], rollup[1], rollup[3]])
  })
})
