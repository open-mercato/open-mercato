/**
 * Grouped Details in exports (spec 2026-12-11 P2.7): each group row is
 * followed by its Details rows; the layout is group keys | Details fields |
 * measures. XLSX merges the group-key cells down, CSV / Markdown leave them
 * blank, JSON / XML add `rowType`, PDF indents the Details rows.
 */
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ExecutionResult } from '../lib/execute'
import { serializeReportResult } from '../lib/export'
import {
  detailMergeDown,
  expandResultWithDetails,
  isDetailExportRow,
  isDetailGroupRow,
  remapDetailGroups,
  type GroupDetails,
} from '../lib/group-details'
import { buildXlsx } from '../lib/xlsx'
import { buildPdfTable } from '../lib/pdf/report-pdf'
import { readZip } from './support/zip'

const definition: ReportDefinition = {
  type: 'grouped',
  fields: ['title', 'status'],
  groupBy: ['status'],
  measures: [{ field: 'amount', aggregation: 'sum' }],
  filters: [],
  sort: [],
}

const details: GroupDetails = {
  rows: [
    { _group: 0, id: 'd1', title: 'Deal A', status: 'open' },
    { _group: 0, id: 'd2', title: 'Deal B', status: 'open' },
    { _group: 1, id: 'd3', title: 'Deal C', status: 'won' },
  ],
  truncated: false,
  cap: 2000,
  fields: ['title', 'status'],
  columns: [
    { key: 'title', label: 'Title', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'text' },
  ],
}

function result(withDetails = true): ExecutionResult {
  return {
    mode: 'sync',
    rows: [
      { status: 'open', sum_amount: 30 },
      { status: 'won', sum_amount: 70 },
    ],
    total: 2,
    meta: {
      duration_ms: 0,
      truncated: false,
      cap: 100,
      fields: ['status', 'sum_amount'],
      columns: [
        { key: 'status', label: 'Status', kind: 'text' },
        { key: 'sum_amount', label: 'Sum amount', kind: 'float' },
      ],
    },
    ...(withDetails ? { details } : {}),
  }
}

describe('expandResultWithDetails', () => {
  test('interleaves Details rows and renames a Details field that collides with a group key', () => {
    const expanded = expandResultWithDetails(definition, result())
    expect(expanded.meta.fields).toEqual(['status', 'title', 'status__detail', 'sum_amount'])
    expect(expanded.rows.map((row) => row.rowType)).toEqual(['group', 'detail', 'detail', 'group', 'detail'])
    expect(expanded.rows[1]).toEqual({ rowType: 'detail', title: 'Deal A', status__detail: 'open' })
    expect(expanded.rows[1].status).toBeUndefined()
    expect(expanded.rows[1].sum_amount).toBeUndefined()
    expect(expanded.meta.columns?.map((column) => column.key)).toEqual(['status', 'sum_amount', 'title', 'status__detail'])
    expect(isDetailExportRow(expanded.rows[1])).toBe(true)
    expect(isDetailExportRow(expanded.rows[0])).toBe(false)
  })

  test('a result without details is returned unchanged', () => {
    const plain = result(false)
    expect(expandResultWithDetails(definition, plain)).toBe(plain)
    expect(detailMergeDown(definition, plain)).toBeUndefined()
  })
})

describe('Details groups', () => {
  test('only innermost groups get Details rows: no subtotal, total or "Other" rows', () => {
    expect(isDetailGroupRow({ status: 'open' })).toBe(true)
    expect(isDetailGroupRow({ status: 'open', _level: 0 })).toBe(true)
    expect(isDetailGroupRow({ status: null, _level: 1 })).toBe(false)
    expect(isDetailGroupRow({ status: null, _level: -1 })).toBe(false)
    expect(isDetailGroupRow({ status: 'Other', _other: true })).toBe(false)
  })

  test('re-points Details rows at the rows a preview keeps and drops the rest', () => {
    const rows = result().rows
    const kept = rows.slice(1)
    const remapped = remapDetailGroups(details, rows, kept)
    expect(remapped.rows).toEqual([{ _group: 0, id: 'd3', title: 'Deal C', status: 'won' }])
    expect(remapDetailGroups(details, rows, rows)).toBe(details)
  })
})

describe('exports with details', () => {
  test('CSV leaves the group-key and measure cells of Details rows blank', () => {
    const csv = serializeReportResult(definition, result(), 'csv').body.toString().replace(/^﻿/, '')
    const lines = csv.trim().split('\n')
    expect(lines).toHaveLength(6)
    expect(lines[1].split(',')).toEqual(['open', '', '', '30'])
    expect(lines[2].split(',')).toEqual(['', 'Deal A', 'open', ''])
    expect(lines[5].split(',')).toEqual(['', 'Deal C', 'won', ''])
  })

  test('JSON and XML carry rowType', () => {
    const json = JSON.parse(serializeReportResult(definition, result(), 'json').body.toString())
    const rows: Array<Record<string, unknown>> = Array.isArray(json) ? json : json.rows ?? json.items
    expect(rows.map((row) => Object.values(row).includes('detail') ? 'detail' : 'group')).toEqual(['group', 'detail', 'detail', 'group', 'detail'])
    expect(JSON.stringify(rows[0])).toContain('"group"')
    const xml = serializeReportResult(definition, result(), 'xml').body.toString()
    expect(xml.match(/<rowType>detail<\/rowType>/g)).toHaveLength(3)
    expect(xml.match(/<rowType>group<\/rowType>/g)).toHaveLength(2)
  })

  test('Markdown keeps blank group cells and no rowType column', () => {
    const markdown = serializeReportResult(definition, result(), 'markdown').body.toString()
    expect(markdown).not.toContain('rowType')
    expect(markdown).toContain('Deal A')
    expect(markdown).toMatch(/\|\s+\|\s*Deal A\s*\|/)
  })

  test('aggregated exports stay unchanged', () => {
    const csv = serializeReportResult(definition, result(false), 'csv').body.toString().replace(/^﻿/, '')
    expect(csv.trim().split('\n')).toHaveLength(3)
    const json = serializeReportResult(definition, result(false), 'json').body.toString()
    expect(json).not.toContain('rowType')
  })

  test('XLSX merges each group-key cell down across its Details rows', () => {
    const body = serializeReportResult(definition, result(), 'xlsx').body as Buffer
    const sheet = readZip(body)['xl/worksheets/sheet1.xml']
    expect(sheet).toContain('<mergeCells count="2"><mergeCell ref="A2:A4"/><mergeCell ref="A5:A6"/></mergeCells>')
    expect(sheet.indexOf('<autoFilter')).toBeLessThan(sheet.indexOf('<mergeCells'))
  })

  test('the XLSX stream writer merges across page boundaries like the one-shot builder', () => {
    const columns = [{ key: 'status', header: 'Status', kind: 'string' as const }, { key: 'title', header: 'Title', kind: 'string' as const }]
    const rows = [
      { status: 'open' },
      { rowType: 'detail', title: 'A' },
      { status: 'won' },
      { status: 'lost' },
      { rowType: 'detail', title: 'B' },
    ]
    const mergeDown = { keys: ['status'], continues: isDetailExportRow }
    const sheet = readZip(buildXlsx({ columns, rows, mergeDown }))['xl/worksheets/sheet1.xml']
    expect(sheet).toContain('<mergeCells count="2"><mergeCell ref="A2:A3"/><mergeCell ref="A5:A6"/></mergeCells>')
    const split = readZip(buildXlsx({ columns, rows, mergeDown, maxRowsPerSheet: 2 }))
    expect(split['xl/worksheets/sheet1.xml']).toContain('<mergeCell ref="A2:A3"/>')
    expect(split['xl/worksheets/sheet3.xml']).not.toContain('<mergeCells')
  })

  test('PDF indents the Details rows', () => {
    const table = buildPdfTable({ definition, result: result(), translate: (_key, fallback) => fallback ?? '', locale: 'en', timeZone: 'UTC', maxRows: 100 })
    expect(table.rows.map((row) => row.detail === true)).toEqual([false, true, true, false, true])
    expect(table.rows[1].cells[0]).toBe('')
    expect(table.rows[1].cells[1]).toBe('Deal A')
    expect(table.total).toBe(5)
  })
})
