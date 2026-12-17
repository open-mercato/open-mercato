import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import {
  PdfRenderOverloadedError,
  PdfRenderTimeoutError,
  type PdfRendererService,
} from '@open-mercato/shared/lib/pdf/renderer'
import type { ExecutionResult } from '../lib/execute'
import { niceTicks, renderChartSvg } from '../lib/pdf/chart-svg'
import {
  buildDashboardPdfHtml,
  buildReportPdfHtml,
  escapeHtml,
  groupTilesIntoRows,
  pageSizeForLocale,
  PRINT_CHART_COLORS,
} from '../lib/pdf/html'
import { buildFallbackPdf, renderReportPdf, ReportPdfError, toWinAnsi, tryResolvePdfRenderer } from '../lib/pdf/render'
import { buildReportPdfDocument, describeCriteria, pdfLabels, readPdfMaxRows, readPdfTimeoutMs } from '../lib/pdf/report-pdf'

const dataset: Dataset = defineDataset({
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'x.orders',
  entityType: 'sales:sales_order',
  fields: [
    { key: 'id', labelKey: 'x.id', kind: 'id' },
    { key: 'status', labelKey: 'x.status', kind: 'enum', options: ['open', 'paid'] },
    { key: 'total', labelKey: 'x.total', kind: 'money', currency: 'EUR', aggregations: ['sum'] },
    { key: 'placed_on', labelKey: 'x.placed_on', kind: 'date' },
  ],
})

const labels: Record<string, string> = { 'x.status': 'Status', 'x.total': 'Total', 'x.placed_on': 'Placed on', 'x.id': 'Id' }
const translate = (key: string, fallback: string) => labels[key] ?? fallback

function flatResult(count: number): ExecutionResult {
  const rows = Array.from({ length: count }, (_, index) => ({ id: `o-${index}`, status: index % 2 ? 'paid' : 'open', total: index * 10 }))
  return { mode: 'sync', rows, total: count, meta: { duration_ms: 1, truncated: false, cap: count, fields: ['id', 'status', 'total'] } }
}

const flatDefinition: ReportDefinition = {
  type: 'flat_list',
  fields: ['id', 'status', 'total'],
  filters: [
    { kind: 'literal', field: 'status', op: 'eq', value: 'open' },
    { kind: 'date_range', field: 'placed_on', token: 'last_7_days' },
  ],
  sort: [],
}

describe('report PDF document', () => {
  it('describes filters in plain words with field labels', () => {
    const criteria = describeCriteria({ definition: flatDefinition, dataset, translate, locale: 'en', timeZone: 'UTC' })
    expect(criteria.map((entry) => entry.label)).toEqual(['Status', 'Placed on'])
    expect(criteria[0].value).toContain('Open')
  })

  it('caps the table and prints the row-cap footer with the header, criteria and as-of', () => {
    const doc = buildReportPdfDocument({
      report: { name: 'Open <orders>', description: 'Weekly' },
      folderPath: 'Sales / EU',
      runBy: 'Ada',
      definition: flatDefinition,
      dataset,
      result: flatResult(30),
      total: 30,
      translate,
      locale: 'en-US',
      timeZone: 'UTC',
      asOf: new Date('2026-12-03T10:00:00Z'),
      maxRows: 10,
    })
    expect(doc.table?.rows).toHaveLength(10)
    expect(doc.table?.headers).toEqual(['Id', 'Status', 'Total'])
    expect(doc.pageSize).toBe('Letter')
    const html = buildReportPdfHtml(doc)
    expect(html).toContain('Open &lt;orders&gt;')
    expect(html).toContain('Showing 10 of 30 rows')
    expect(html).toContain('Sales / EU')
    expect(html).toContain('@page')
    expect(html).toContain('<thead>')
  })

  it('embeds the chart as SVG for chart reports', () => {
    const definition: ReportDefinition = {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['sum_total'] },
      measures: [{ field: 'total', aggregation: 'sum' }],
      groupBy: [{ field: 'status' }],
      filters: [],
    } as ReportDefinition
    const result: ExecutionResult = {
      mode: 'sync',
      rows: [{ status: 'open', sum_total: 120 }, { status: 'paid', sum_total: 80 }],
      total: 2,
      meta: { duration_ms: 1, truncated: false, cap: 2, fields: ['status', 'sum_total'] },
    }
    const doc = buildReportPdfDocument({
      report: { name: 'By status' },
      definition,
      dataset,
      result,
      translate,
      locale: 'de',
      timeZone: 'UTC',
      asOf: new Date('2026-12-03T10:00:00Z'),
    })
    expect(doc.pageSize).toBe('A4')
    expect(doc.chartSvg).toContain('<svg')
    expect(buildReportPdfHtml(doc)).toContain('<svg')
  })

  it('reads config with defaults and escapes HTML', () => {
    expect(readPdfMaxRows({})).toBe(2000)
    expect(readPdfMaxRows({ OM_REPORTS_PDF_MAX_ROWS: '50' })).toBe(50)
    expect(readPdfTimeoutMs({})).toBe(60000)
    expect(escapeHtml(`<a href="x">'&`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;')
    expect(pageSizeForLocale('en-CA')).toBe('Letter')
    expect(pageSizeForLocale('pl')).toBe('A4')
  })
})

describe('chart SVG', () => {
  const palette = Object.values(PRINT_CHART_COLORS)

  it('renders bars, pies and combos', () => {
    const bar = renderChartSvg({ kind: 'bar', index: 'x', categories: ['a', 'b'], data: [{ x: 'Q1', a: 1, b: 2 }, { x: 'Q2', a: 3, b: 4 }] }, { palette })
    expect(bar.startsWith('<svg')).toBe(true)
    expect((bar.match(/<rect/g) ?? []).length).toBeGreaterThanOrEqual(4)
    expect(bar).toContain('Q1')
    const pie = renderChartSvg({ kind: 'donut', data: [{ name: 'A', value: 1 }, { name: 'B', value: 3 }] }, { palette })
    expect(pie).toContain('<path')
    const combo = renderChartSvg(
      { kind: 'combo', index: 'x', data: [{ x: 'Q1', a: 1, b: 2 }], series: [{ key: 'a', label: 'A', kind: 'bar' }, { key: 'b', label: 'B', kind: 'line' }] },
      { palette },
    )
    expect(combo).toContain('<svg')
  })

  it('draws the author-set axis titles and none by default', () => {
    const plan = { kind: 'bar' as const, index: 'x', categories: ['a'], data: [{ x: 'Q1', a: 1 }] }
    const titled = renderChartSvg(plan, { palette, xAxisTitle: 'Quarter <1>', yAxisTitle: 'Deals' })
    expect((titled.match(/class="axis-title"/g) ?? []).length).toBe(2)
    expect(titled).toContain('Quarter &lt;1&gt;')
    expect(titled).toContain('rotate(-90')
    expect(renderChartSvg(plan, { palette })).not.toContain('axis-title')
  })

  it('escapes category labels and produces round axis ticks', () => {
    const svg = renderChartSvg({ kind: 'line', index: 'x', categories: ['v'], data: [{ x: '<script>', v: 5 }] }, { palette })
    expect(svg).not.toContain('<script>')
    expect(niceTicks(0, 97)).toEqual([0, 20, 40, 60, 80, 100])
  })
})

describe('dashboard PDF', () => {
  it('groups tiles into visual rows and lays them on the 12-column grid', () => {
    const tiles = [
      { title: 'A', x: 6, y: 0, w: 6, h: 4 },
      { title: 'B', x: 0, y: 0, w: 6, h: 4 },
      { title: 'C', x: 0, y: 4, w: 12, h: 3, error: 'Not allowed' },
    ]
    const rows = groupTilesIntoRows(tiles)
    expect(rows.map((row) => row.map((tile) => tile.title))).toEqual([['B', 'A'], ['C']])
    const html = buildDashboardPdfHtml({
      title: 'Board',
      asOf: '3 Dec 2026',
      criteria: [],
      tiles,
      cols: 12,
      pageSize: 'A4',
      lang: 'en',
      labels: pdfLabels(translate),
    })
    expect(html).toContain('Not allowed')
    expect(html).toContain('grid-column')
  })
})

describe('PDF rendering', () => {
  const fallback = {
    title: 'Zażółć report — ✓',
    meta: ['As of: now'],
    criteria: [{ label: 'Status', value: 'open' }],
    blocks: [{ table: { headers: ['A'], numericColumns: [], rows: [{ cells: ['1'] }], shown: 1, total: 1 } }],
    pageSize: 'A4' as const,
    landscape: false,
    labels: pdfLabels(translate),
  }

  it('maps text to WinAnsi and builds a table-only fallback PDF', async () => {
    expect(toWinAnsi('Zażółć ✓')).not.toContain('✓')
    const bytes = await buildFallbackPdf(fallback)
    expect(Buffer.from(bytes).subarray(0, 5).toString('latin1')).toBe('%PDF-')
  })

  it('uses Chromium when available and falls back when it is missing or crashes', async () => {
    const ok: PdfRendererService = { isAvailable: () => true, renderHtml: jest.fn(async () => new Uint8Array([37, 80, 68, 70])) }
    const viaChromium = await renderReportPdf({ html: '<p/>', fallback, renderer: ok, timeoutMs: 1000 })
    expect(viaChromium.chartsUnavailable).toBe(false)
    expect(ok.renderHtml).toHaveBeenCalledWith({ html: '<p/>', timeoutMs: 1000 })

    const missing = await renderReportPdf({ html: '<p/>', fallback, renderer: null, timeoutMs: 1000 })
    expect(missing.chartsUnavailable).toBe(true)

    const crashing: PdfRendererService = { isAvailable: () => true, renderHtml: async () => { throw new Error('boom') } }
    expect((await renderReportPdf({ html: '<p/>', fallback, renderer: crashing, timeoutMs: 1000 })).chartsUnavailable).toBe(true)
  })

  it('reports capacity and timeout failures instead of degrading', async () => {
    const overloaded: PdfRendererService = { isAvailable: () => true, renderHtml: async () => { throw new PdfRenderOverloadedError() } }
    await expect(renderReportPdf({ html: '', fallback, renderer: overloaded, timeoutMs: 1 })).rejects.toMatchObject({ code: 'pdf_overloaded' })
    const slow: PdfRendererService = { isAvailable: () => true, renderHtml: async () => { throw new PdfRenderTimeoutError() } }
    await expect(renderReportPdf({ html: '', fallback, renderer: slow, timeoutMs: 1 })).rejects.toBeInstanceOf(ReportPdfError)
  })

  it('resolves the renderer softly from DI', () => {
    expect(tryResolvePdfRenderer({ resolve: () => { throw new Error('not registered') } })).toBeNull()
    const service = { isAvailable: () => true, renderHtml: async () => new Uint8Array() }
    expect(tryResolvePdfRenderer({ resolve: <T,>() => service as T })).toBe(service)
  })
})
