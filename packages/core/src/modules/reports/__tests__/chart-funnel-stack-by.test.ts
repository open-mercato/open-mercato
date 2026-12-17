import {
  CHART_SERIES_MAX,
  OTHER_SERIES_KEY,
  buildChartRenderPlan,
  formatChartRenderPlan,
  funnelPercentages,
  isChartPlanEmpty,
  limitChartYFields,
  syncChartYFields,
  type ChartRenderPlan,
  type ChartSpec,
} from '../lib/chart-spec'
import type { MeasureExpr, Row } from '../lib/aggregator'
import { definedOrderValues } from '../lib/enum-order'
import { reconcileChartDefinition, type BuilderDefinition } from '../lib/definition-migrate'
import { reportDefinitionSchema } from '../data/validators'
import { renderChartSvg } from '../lib/pdf/chart-svg'

type WidePlan = Extract<ChartRenderPlan, { kind: 'bar' | 'line' | 'area' }>

function widePlan(plan: ChartRenderPlan): WidePlan {
  if (plan.kind !== 'bar' && plan.kind !== 'line' && plan.kind !== 'area') throw new Error('expected a cartesian plan')
  return plan
}

const stackSpec = (overrides: Partial<ChartSpec> = {}): ChartSpec => ({
  type: 'bar',
  xField: 'week',
  yFields: ['count_id'],
  seriesField: 'status',
  stacked: true,
  ...overrides,
})

const WEEK_ROWS: Row[] = [
  { week: '2026-11-30', status: 'paid', count_id: 5 },
  { week: '2026-11-30', status: 'draft', count_id: 1 },
  { week: '2026-12-07', status: 'draft', count_id: 2 },
  { week: '2026-12-07', status: 'shipped', count_id: 9 },
  { week: '2026-12-07', status: 'paid', count_id: 3 },
]

describe('funnel render plan', () => {
  const spec: ChartSpec = { type: 'funnel', xField: 'stage', yFields: ['count_id'] }

  it('keeps the result row order and adds % of first and % of previous', () => {
    const plan = buildChartRenderPlan(spec, [
      { stage: 'lead', count_id: 200 },
      { stage: 'qualified', count_id: 100 },
      { stage: 'won', count_id: 25 },
    ])
    expect(plan).toEqual({
      kind: 'funnel',
      showLegend: undefined,
      data: [
        { name: 'lead', value: 200, pctOfFirst: 1, pctOfPrevious: null },
        { name: 'qualified', value: 100, pctOfFirst: 0.5, pctOfPrevious: 0.5 },
        { name: 'won', value: 25, pctOfFirst: 0.125, pctOfPrevious: 0.25 },
      ],
    })
  })

  it('has no percentage of a zero first or previous step', () => {
    expect(funnelPercentages([
      { name: 'a', value: 0 },
      { name: 'b', value: 4 },
      { name: 'c', value: 0 },
      { name: 'd', value: 2 },
    ])).toEqual([
      { name: 'a', value: 0, pctOfFirst: null, pctOfPrevious: null },
      { name: 'b', value: 4, pctOfFirst: null, pctOfPrevious: null },
      { name: 'c', value: 0, pctOfFirst: null, pctOfPrevious: 0 },
      { name: 'd', value: 2, pctOfFirst: null, pctOfPrevious: null },
    ])
  })

  it('is empty without rows and skips non-numeric values', () => {
    expect(isChartPlanEmpty(buildChartRenderPlan(spec, []))).toBe(true)
    const plan = buildChartRenderPlan(spec, [{ stage: 'lead', count_id: 'n/a' }, { stage: 'won', count_id: '3' }])
    expect(plan.kind === 'funnel' && plan.data).toEqual([{ name: 'won', value: 3, pctOfFirst: 1, pctOfPrevious: null }])
  })

  it('formats step names through formatValue and keeps the percentages', () => {
    const rows: Row[] = [{ stage: 'lead', count_id: 10 }, { stage: 'won', count_id: 4 }]
    const display = formatChartRenderPlan(buildChartRenderPlan(spec, rows), rows, spec, {
      formatValue: (value) => `Stage ${String(value)}`,
    })
    expect(display.kind === 'funnel' && display.data).toEqual([
      { name: 'Stage lead', value: 10, pctOfFirst: 1, pctOfPrevious: null },
      { name: 'Stage won', value: 4, pctOfFirst: 0.4, pctOfPrevious: 0.4 },
    ])
  })

  it('draws centered decreasing bars with step labels in the PDF SVG', () => {
    const svg = renderChartSvg(
      { kind: 'funnel', data: funnelPercentages([{ name: 'Lead', value: 200 }, { name: 'Won', value: 50 }]) },
      {
        palette: ['blue'],
        width: 600,
        height: 200,
        formatPercent: (ratio) => (ratio === null ? '—' : `${Math.round(ratio * 100)}%`),
        funnelLabels: { ofFirst: 'of first', ofPrevious: 'of previous' },
      },
    )
    expect(svg).toContain('<svg')
    expect(svg).toContain('Lead')
    expect(svg).toContain('25% of first · 25% of previous')
    const widths = [...svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g)].map((match) => ({ x: Number(match[1]), width: Number(match[2]) }))
    expect(widths).toHaveLength(2)
    expect(widths[1].width).toBeCloseTo(widths[0].width / 4)
    expect(widths[0].x + widths[0].width / 2).toBeCloseTo(widths[1].x + widths[1].width / 2)
    expect(renderChartSvg({ kind: 'funnel', data: [] }, { palette: ['blue'] })).toBe('')
  })
})

describe('stack by (series pivot)', () => {
  it('turns long rows into one row per X value with one column per series value', () => {
    const plan = widePlan(buildChartRenderPlan(stackSpec(), WEEK_ROWS))
    expect(plan.stacked).toBe(true)
    expect(plan.index).toBe('week')
    expect(plan.pivot?.series.map((entry) => entry.value)).toEqual(['shipped', 'paid', 'draft'])
    const [shipped, paid, draft] = plan.categories
    expect(plan.data).toEqual([
      { week: '2026-11-30', [shipped]: null, [paid]: 5, [draft]: 1 },
      { week: '2026-12-07', [shipped]: 9, [paid]: 3, [draft]: 2 },
    ])
  })

  it('orders series by the defined order of the field when known', () => {
    const plan = widePlan(buildChartRenderPlan(stackSpec(), WEEK_ROWS, { seriesOrder: ['draft', 'paid', 'shipped'] }))
    expect(plan.pivot?.series.map((entry) => entry.value)).toEqual(['draft', 'paid', 'shipped'])
  })

  it('caps the series and sums the smallest into "Other"', () => {
    const rows: Row[] = []
    for (let idx = 0; idx < CHART_SERIES_MAX + 3; idx += 1) {
      rows.push({ week: 'w1', status: `s${idx}`, count_id: 100 - idx })
      rows.push({ week: 'w2', status: `s${idx}`, count_id: 1 })
    }
    const plan = widePlan(buildChartRenderPlan(stackSpec(), rows))
    expect(plan.categories).toHaveLength(CHART_SERIES_MAX)
    expect(plan.categories[CHART_SERIES_MAX - 1]).toBe(OTHER_SERIES_KEY)
    const otherW1 = [CHART_SERIES_MAX - 1, CHART_SERIES_MAX, CHART_SERIES_MAX + 1, CHART_SERIES_MAX + 2]
      .reduce((sum, idx) => sum + (100 - idx), 0)
    expect(plan.data[0][OTHER_SERIES_KEY]).toBe(otherW1)
    expect(plan.data[1][OTHER_SERIES_KEY]).toBe(4)
    const display = widePlan(formatChartRenderPlan(plan, rows, stackSpec(), { otherSeriesLabel: 'Pozostałe' }))
    expect(display.categories[CHART_SERIES_MAX - 1]).toBe('Pozostałe')
    expect(display.categories[0]).toBe('s0')
  })

  it('keeps the largest series and shows them in defined order when capped', () => {
    const rows: Row[] = Array.from({ length: CHART_SERIES_MAX + 1 }, (_, idx) => ({ week: 'w1', status: `s${idx}`, count_id: idx + 1 }))
    const definedOrder = rows.map((row) => String(row.status))
    const plan = widePlan(buildChartRenderPlan(stackSpec(), rows, { seriesOrder: definedOrder }))
    const kept = plan.pivot?.series.filter((entry) => !entry.other).map((entry) => entry.value)
    expect(kept).toEqual(definedOrder.slice(2))
    expect(plan.data[0][OTHER_SERIES_KEY]).toBe(1 + 2)
  })

  it('names series with formatted values (enum / FK labels) and formats the X axis', () => {
    const labels: Record<string, string> = { paid: 'Paid', draft: 'Draft', shipped: 'Shipped' }
    const display = widePlan(formatChartRenderPlan(buildChartRenderPlan(stackSpec(), WEEK_ROWS), WEEK_ROWS, stackSpec(), {
      formatValue: (value, key) => (key === 'status' ? labels[String(value)] ?? '—' : `W ${String(value)}`),
    }))
    expect(display.categories).toEqual(['Shipped', 'Paid', 'Draft'])
    expect(display.data[1]).toEqual({ week: 'W 2026-12-07', Shipped: 9, Paid: 3, Draft: 2 })
  })

  it('is ignored by chart types that do not support it', () => {
    const pie = buildChartRenderPlan(stackSpec({ type: 'pie' }), WEEK_ROWS)
    expect(pie.kind).toBe('pie')
    const unstacked = widePlan(buildChartRenderPlan(stackSpec({ seriesField: 'week' }), WEEK_ROWS))
    expect(unstacked.pivot).toBeUndefined()
  })

  it('lists defined-order values from the run ranks', () => {
    const rank = (value: unknown) => ({ draft: 0, paid: 1, shipped: 2 } as Record<string, number>)[String(value)] ?? 99
    expect(definedOrderValues(WEEK_ROWS, 'status', rank)).toEqual(['draft', 'paid', 'shipped'])
  })
})

describe('Y fields with stack by', () => {
  const measures: MeasureExpr[] = [
    { field: 'id', aggregation: 'count', alias: 'count_id' },
    { field: 'total', aggregation: 'sum', alias: 'sum_total' },
  ]

  it('limits a stacked-by chart and a funnel to one measure', () => {
    expect(limitChartYFields('bar', ['count_id', 'sum_total'], ['count_id', 'sum_total'], { xField: 'week', seriesField: 'status' })).toEqual(['count_id'])
    expect(limitChartYFields('bar', ['count_id', 'sum_total'], ['count_id', 'sum_total'])).toEqual(['count_id', 'sum_total'])
    expect(limitChartYFields('funnel', ['count_id', 'sum_total'], ['count_id', 'sum_total'])).toEqual(['count_id'])
    expect(syncChartYFields({ type: 'bar', xField: 'week', seriesField: 'status', yFields: ['count_id'] }, measures.slice(0, 1), measures)).toEqual(['count_id'])
  })

  it('reconciles the builder definition: drops an invalid Stack by, trims Y fields', () => {
    const base: BuilderDefinition = {
      type: 'chart',
      chart: { type: 'bar', xField: 'week', yFields: ['count_id', 'sum_total'] },
      filters: [],
      groupBy: ['week', 'status'],
      measures,
    }
    const stacked = reconcileChartDefinition(base, { ...base, chart: { ...base.chart, seriesField: 'status' } })
    expect(stacked.type === 'chart' && stacked.chart).toMatchObject({ seriesField: 'status', yFields: ['count_id'] })
    if (stacked.type !== 'chart') throw new Error('expected chart')
    const ungrouped = reconcileChartDefinition(stacked, { ...stacked, groupBy: ['week'] })
    expect(ungrouped.type === 'chart' && ungrouped.chart.seriesField).toBeUndefined()
    const funnel = reconcileChartDefinition(stacked, { ...stacked, chart: { ...stacked.chart, type: 'funnel' } })
    expect(funnel.type === 'chart' && funnel.chart.seriesField).toBeUndefined()
  })
})

describe('chart validator: funnel and seriesField', () => {
  const chartDefinition = (chart: Record<string, unknown>, groupBy: string[] = ['week', 'status']) => ({
    type: 'chart',
    groupBy,
    measures: [
      { field: 'id', aggregation: 'count', alias: 'count_id' },
      { field: 'total', aggregation: 'sum', alias: 'sum_total' },
    ],
    filters: [],
    chart,
  })

  it('accepts a funnel with one Y field and rejects more', () => {
    expect(reportDefinitionSchema.safeParse(chartDefinition({ type: 'funnel', xField: 'status', yFields: ['count_id'] }, ['status'])).success).toBe(true)
    expect(reportDefinitionSchema.safeParse(chartDefinition({ type: 'funnel', xField: 'status', yFields: ['count_id', 'sum_total'] }, ['status'])).success).toBe(false)
  })

  it('accepts a Stack by group key on bar / line / area with one Y field', () => {
    for (const type of ['bar', 'line', 'area']) {
      expect(reportDefinitionSchema.safeParse(chartDefinition({ type, xField: 'week', yFields: ['count_id'], seriesField: 'status' })).success).toBe(true)
    }
  })

  it('rejects Stack by on other types, on X, outside groupBy, or with several Y fields', () => {
    for (const type of ['pie', 'donut', 'scatter', 'combo', 'funnel']) {
      expect(reportDefinitionSchema.safeParse(chartDefinition({ type, xField: 'week', yFields: ['count_id'], seriesField: 'status' })).success).toBe(false)
    }
    expect(reportDefinitionSchema.safeParse(chartDefinition({ type: 'bar', xField: 'week', yFields: ['count_id'], seriesField: 'week' })).success).toBe(false)
    expect(reportDefinitionSchema.safeParse(chartDefinition({ type: 'bar', xField: 'week', yFields: ['count_id'], seriesField: 'owner' })).success).toBe(false)
    expect(reportDefinitionSchema.safeParse(chartDefinition({ type: 'bar', xField: 'week', yFields: ['count_id', 'sum_total'], seriesField: 'status' })).success).toBe(false)
  })
})
