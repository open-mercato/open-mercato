import type { FilterExpr, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { breakpointForWidth, readingOrder, reflowLayout, resolveBreakpointLayout } from '../lib/dashboard-layout'
import {
  buildSingleMeasureDefinition,
  computeDelta,
  gaugeFraction,
  readMeasureValue,
  resolveMetricTarget,
  resolveTone,
  shiftDateFilters,
  shiftRange,
  TileConfigError,
} from '../lib/dashboard-tiles'
import {
  appendDefinitionFilters,
  describeFilterSelection,
  effectiveFilterValues,
  filterSelectionExpr,
  parseDashboardFilters,
  tileFilterConditions,
} from '../lib/dashboard-filters'
import {
  buildDrillHref,
  dateBucketRange,
  decodeDrill,
  decodeDrillParams,
  drillFiltersForRow,
  drillToFilterExprs,
  encodeDrill,
  filterExprsToDrill,
} from '../lib/drill'
import { decideRunAsChange, readRunAsDashboardsPerTenant, resolveTileIdentity } from '../lib/dashboard-run-as'
import { markdownToPlainText, parseInline, parseMarkdown, sanitizeHref } from '../lib/markdown'
import { createTileQueue } from '../lib/tile-queue'
import { buildDistinctValuesDefinition, readDistinctValues } from '../lib/dataset-values'
import { keyboardRect } from '../backend/reports/dashboards/[id]/grid'
import type { DashboardFiltersInput } from '../data/validators'

describe('dashboard breakpoint layouts', () => {
  const tiles = [
    { id: 'b', x: 6, y: 0, w: 6, h: 2 },
    { id: 'a', x: 0, y: 0, w: 6, h: 2 },
    { id: 'c', x: 0, y: 2, w: 12, h: 3 },
  ]

  it('picks the breakpoint from the container width', () => {
    expect(breakpointForWidth(0)).toBe('lg')
    expect(breakpointForWidth(500)).toBe('sm')
    expect(breakpointForWidth(800)).toBe('md')
    expect(breakpointForWidth(1200)).toBe('lg')
  })

  it('orders tiles top-to-bottom, then left-to-right', () => {
    expect(readingOrder(tiles).map((tile) => tile.id)).toEqual(['a', 'b', 'c'])
  })

  it('stacks tiles in reading order on one column (mobile keeps the visual order)', () => {
    const reflowed = reflowLayout(tiles, 1)
    expect(reflowed.map((tile) => tile.id)).toEqual(['a', 'b', 'c'])
    expect(reflowed.map((tile) => [tile.x, tile.y, tile.w])).toEqual([[0, 0, 1], [0, 2, 1], [0, 4, 1]])
  })

  it('scales widths proportionally on six columns', () => {
    const reflowed = reflowLayout(tiles, 6)
    expect(reflowed).toEqual([
      { id: 'a', x: 0, y: 0, w: 3, h: 2 },
      { id: 'b', x: 3, y: 0, w: 3, h: 2 },
      { id: 'c', x: 0, y: 2, w: 6, h: 3 },
    ])
  })

  it('uses an edited breakpoint layout and appends tiles added after the edit', () => {
    const stored = { md: [{ id: 'c', x: 0, y: 0, w: 6, h: 3 }, { id: 'a', x: 0, y: 3, w: 2, h: 2 }] }
    const resolved = resolveBreakpointLayout(tiles, 'md', stored)
    expect(resolved.slice(0, 2)).toEqual(stored.md)
    expect(resolved[2]).toMatchObject({ id: 'b', y: 5 })
    expect(resolveBreakpointLayout(tiles, 'lg', stored)).toEqual(tiles)
  })

  it('drops stored rects of removed tiles and clamps them to the grid', () => {
    const resolved = resolveBreakpointLayout([{ id: 'a', x: 0, y: 0, w: 12, h: 2 }], 'md', { md: [{ id: 'gone', x: 0, y: 0, w: 1, h: 1 }, { id: 'a', x: 5, y: 0, w: 9, h: 2 }] })
    expect(resolved).toEqual([{ id: 'a', x: 0, y: 0, w: 6, h: 2 }])
  })
})

describe('keyboard move / resize', () => {
  it('moves by one cell and resizes with shift, inside the grid', () => {
    expect(keyboardRect({ x: 2, y: 2, w: 4, h: 2 }, 'ArrowRight', false, 12)).toEqual({ x: 3, y: 2, w: 4, h: 2 })
    expect(keyboardRect({ x: 2, y: 2, w: 4, h: 2 }, 'ArrowDown', true, 12)).toEqual({ x: 2, y: 2, w: 4, h: 3 })
    expect(keyboardRect({ x: 0, y: 0, w: 4, h: 2 }, 'ArrowLeft', false, 12)).toBeNull()
    expect(keyboardRect({ x: 8, y: 0, w: 4, h: 2 }, 'ArrowRight', false, 12)).toBeNull()
    expect(keyboardRect({ x: 0, y: 0, w: 4, h: 2 }, 'Enter', false, 12)).toBeNull()
  })
})

describe('metric and gauge helpers', () => {
  it('resolves tones from thresholds regardless of authoring order', () => {
    const thresholds = [{ upTo: null, tone: 'success' as const }, { upTo: 50, tone: 'error' as const }, { upTo: 80, tone: 'warning' as const }]
    expect(resolveTone(10, thresholds)).toBe('error')
    expect(resolveTone(50, thresholds)).toBe('error')
    expect(resolveTone(70, thresholds)).toBe('warning')
    expect(resolveTone(1000, thresholds)).toBe('success')
    expect(resolveTone(null, thresholds)).toBe('neutral')
    expect(resolveTone(5, undefined)).toBe('neutral')
    expect(resolveTone(500, [{ upTo: 100, tone: 'success' }])).toBe('neutral')
  })

  it('builds a one-measure summary and rejects unknown measures', () => {
    const definition: ReportDefinition = {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'amount', aggregation: 'sum', alias: 'revenue' }, { field: 'id', aggregation: 'count', alias: 'orders' }],
      filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'paid' }],
      sort: [],
    } as ReportDefinition
    const single = buildSingleMeasureDefinition(definition, 'orders')
    expect(single).toEqual({ type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'orders' }], filters: definition.filters })
    expect(() => buildSingleMeasureDefinition(definition, 'missing')).toThrow(TileConfigError)
  })

  it('reads values, deltas, targets and gauge fractions', () => {
    expect(readMeasureValue([{ revenue: '12.5' }], 'revenue')).toBe(12.5)
    expect(readMeasureValue([], 'revenue')).toBeNull()
    expect(computeDelta(120, 100)).toEqual({ delta: 20, ratio: 0.2 })
    expect(computeDelta(5, 0)).toEqual({ delta: 5, ratio: null })
    expect(computeDelta(null, 3)).toEqual({ delta: null, ratio: null })
    expect(resolveMetricTarget({ source: 'number', value: 10 }, {})).toBe(10)
    expect(resolveMetricTarget({ source: 'parameter', parameter: 'goal' }, { goal: '250' })).toBe(250)
    expect(resolveMetricTarget({ source: 'parameter', parameter: 'goal' }, {})).toBeNull()
    expect(gaugeFraction(75, 50, 100)).toBe(0.5)
    expect(gaugeFraction(500, 0, 100)).toBe(1)
    expect(gaugeFraction(-5, 0, 100)).toBe(0)
  })
})

describe('period shift for metric comparisons', () => {
  it('moves whole months back by their month count', () => {
    expect(shiftRange({ from: '2026-04-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' }, 'previous_period')).toEqual({
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-03-31T23:59:59.999Z',
    })
    expect(shiftRange({ from: '2026-03-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' }, 'previous_period')).toEqual({
      from: '2026-02-01T00:00:00.000Z',
      to: '2026-02-28T23:59:59.999Z',
    })
  })

  it('moves other ranges back by their own duration', () => {
    expect(shiftRange({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-16T23:59:59.999Z' }, 'previous_period')).toEqual({
      from: '2026-03-03T00:00:00.000Z',
      to: '2026-03-09T23:59:59.999Z',
    })
  })

  it('moves a year back, keeping month ends', () => {
    expect(shiftRange({ from: '2024-02-01T00:00:00.000Z', to: '2024-02-29T23:59:59.999Z' }, 'same_period_last_year')).toEqual({
      from: '2023-02-01T00:00:00.000Z',
      to: '2023-02-28T23:59:59.999Z',
    })
    expect(shiftRange({ from: 'nope', to: '2024-01-01' }, 'previous_period')).toBeNull()
  })

  it('shifts between literals and gte+lte groups, and reports when nothing can shift', () => {
    const filters: FilterExpr[] = [
      { kind: 'literal', field: 'status', op: 'eq', value: 'paid' },
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'literal', field: 'placedAt', op: 'gte', value: '2026-03-01T00:00:00.000Z' },
          { kind: 'literal', field: 'placedAt', op: 'lte', value: '2026-03-31T23:59:59.999Z' },
        ],
      },
    ]
    const shifted = shiftDateFilters(filters, 'previous_period')
    expect(shifted?.[0]).toEqual(filters[0])
    expect(shifted?.[1]).toEqual({
      kind: 'group',
      op: 'and',
      children: [
        { kind: 'literal', field: 'placedAt', op: 'gte', value: '2026-02-01T00:00:00.000Z' },
        { kind: 'literal', field: 'placedAt', op: 'lte', value: '2026-02-28T23:59:59.999Z' },
      ],
    })
    const between = shiftDateFilters([{ kind: 'literal', field: 'placedAt', op: 'between', value: { from: '2025-01-01T00:00:00.000Z', to: '2025-12-31T23:59:59.999Z' } }], 'same_period_last_year')
    expect(between?.[0]).toMatchObject({ value: { from: '2024-01-01T00:00:00.000Z', to: '2024-12-31T23:59:59.999Z' } })
    expect(shiftDateFilters([filters[0]], 'previous_period')).toBeNull()
  })
})

describe('dashboard filters', () => {
  const config: DashboardFiltersInput = {
    filters: [
      { id: 'region', label: 'Region', mode: 'multi', source: { type: 'static', options: [{ value: 'EU' }, { value: 'US' }] } },
      { id: 'status', label: 'Status', mode: 'single', source: { type: 'field', datasetId: 'sales.orders', field: 'status' }, defaultValue: 'paid' },
      { id: 'period', label: 'Period', mode: 'date_range', source: { type: 'static', options: [{ value: 'date_range' }] } },
    ],
    mappings: { tile_1: { region: 'region', status: 'status', period: 'placedAt' }, tile_2: { status: 'state' } },
  }

  it('parses stored filters defensively', () => {
    expect(parseDashboardFilters(null)).toEqual({ filters: [], mappings: {} })
    expect(parseDashboardFilters({ filters: 'nope' })).toEqual({ filters: [], mappings: {} })
    expect(parseDashboardFilters(config).filters).toHaveLength(3)
  })

  it('turns selections into conditions per mode', () => {
    expect(filterSelectionExpr({ mode: 'single' }, 'status', 'paid')).toEqual({ kind: 'literal', field: 'status', op: 'eq', value: 'paid' })
    expect(filterSelectionExpr({ mode: 'multi' }, 'region', ['EU', '', 'US'])).toEqual({ kind: 'literal', field: 'region', op: 'in', value: ['EU', 'US'] })
    expect(filterSelectionExpr({ mode: 'multi' }, 'region', [])).toBeNull()
    expect(filterSelectionExpr({ mode: 'date_range' }, 'placedAt', { from: '2026-01-01', to: '2026-01-31' })).toEqual({
      kind: 'group',
      op: 'and',
      children: [
        { kind: 'literal', field: 'placedAt', op: 'gte', value: '2026-01-01' },
        { kind: 'literal', field: 'placedAt', op: 'lte', value: '2026-01-31' },
      ],
    })
    expect(filterSelectionExpr({ mode: 'date_range' }, 'placedAt', 'last_30_days', new Date('2026-12-03T12:00:00Z'))?.kind).toBe('group')
    expect(filterSelectionExpr({ mode: 'date_range' }, 'placedAt', { from: 'x', to: 'y' })).toBeNull()
  })

  it('uses defaults unless the viewer selected something', () => {
    expect(effectiveFilterValues(config.filters, undefined)).toEqual({ status: 'paid' })
    expect(effectiveFilterValues(config.filters, { status: 'open', region: ['EU'] })).toEqual({ region: ['EU'], status: 'open' })
  })

  it('applies mapped filters and reports unmapped ones as ignored', () => {
    const tile1 = tileFilterConditions(config, 'tile_1', { region: ['EU'] })
    expect(tile1.applied).toEqual(['region', 'status'])
    expect(tile1.ignored).toEqual([])
    expect(tile1.filters).toEqual([
      { kind: 'literal', field: 'region', op: 'in', value: ['EU'] },
      { kind: 'literal', field: 'status', op: 'eq', value: 'paid' },
    ])
    const tile2 = tileFilterConditions(config, 'tile_2', { region: ['EU'] }, { allowedFields: new Set(['state']) })
    expect(tile2.applied).toEqual(['status'])
    expect(tile2.ignored).toEqual(['region'])
    const tile3 = tileFilterConditions(config, 'tile_1', { region: ['EU'] }, { allowedFields: new Set(['status']) })
    expect(tile3.ignored).toEqual(['region'])
  })

  it('describes the selection for the dashboard PDF: labels, defaults, option labels, ranges', () => {
    const labelled: DashboardFiltersInput = {
      ...config,
      filters: [
        { ...config.filters[0], source: { type: 'static', options: [{ value: 'EU', label: 'Europe' }, { value: 'US' }] } },
        config.filters[1],
        config.filters[2],
      ],
    }
    expect(describeFilterSelection(labelled, undefined)).toEqual([{ label: 'Status', value: 'paid' }])
    expect(describeFilterSelection(labelled, {
      region: ['EU', 'US'],
      status: 'open',
      period: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-31T23:59:59.999Z' },
    })).toEqual([
      { label: 'Region', value: 'Europe, US' },
      { label: 'Status', value: 'open' },
      { label: 'Period', value: '2026-01-01 - 2026-01-31' },
    ])
    expect(describeFilterSelection(labelled, { region: [], period: { from: 'x', to: 'y' } })).toEqual([{ label: 'Status', value: 'paid' }])
  })

  it('appends conditions to a definition', () => {
    const definition = { type: 'summary', measures: [], filters: [{ kind: 'literal', field: 'a', op: 'eq', value: 1 }] } as unknown as ReportDefinition
    expect(appendDefinitionFilters(definition, [])).toBe(definition)
    expect(appendDefinitionFilters(definition, [{ kind: 'literal', field: 'b', op: 'eq', value: 2 }]).filters).toHaveLength(2)
  })
})

describe('drill-down', () => {
  it('round-trips drill filters and params through the URL', () => {
    const filters = [{ field: 'status', op: 'eq' as const, value: 'Zażółć' }, { field: 'owner', op: 'is_null' as const }]
    expect(decodeDrill(encodeDrill(filters))).toEqual(filters)
    const href = buildDrillHref('r-1', filters, { region: 'EU' })
    const search = new URLSearchParams(href.split('?')[1])
    expect(href.startsWith('/backend/reports/r-1?')).toBe(true)
    expect(decodeDrill(search.get('drill'))).toEqual(filters)
    expect(decodeDrillParams(search.get('params'))).toEqual({ region: 'EU' })
    expect(buildDrillHref('r-1', [])).toBe('/backend/reports/r-1')
  })

  it('rejects tampered or oversized drill payloads', () => {
    expect(decodeDrill('%%%')).toEqual([])
    const eleven = Array.from({ length: 11 }, (_, index) => ({ field: `f${index}`, op: 'eq', value: index }))
    expect(decodeDrill(Buffer.from(JSON.stringify(eleven)).toString('base64url'))).toEqual([])
    expect(decodeDrill(encodeDrill(eleven as Parameters<typeof encodeDrill>[0]))).toHaveLength(10)
    expect(decodeDrill(Buffer.from(JSON.stringify([{ field: 'x', op: 'drop table' }])).toString('base64url'))).toEqual([])
    expect(decodeDrillParams('bm90IGpzb24')).toEqual({})
  })

  it('builds drill filters for a clicked row', () => {
    expect(drillFiltersForRow({ status: 'paid', owner: null, revenue: 10 }, ['status', 'owner'])).toEqual([
      { field: 'status', op: 'eq', value: 'paid' },
      { field: 'owner', op: 'is_null' },
    ])
    expect(drillFiltersForRow({ month: '2026-03-01T00:00:00.000Z' }, ['month'], { month: 'month' })).toEqual([
      { field: 'month', op: 'gte', value: '2026-03-01T00:00:00.000Z' },
      { field: 'month', op: 'lte', value: '2026-03-31T23:59:59.999Z' },
    ])
    expect(drillFiltersForRow({ status: 'x', _other: true }, ['status'])).toBeNull()
    expect(drillFiltersForRow({ status: 'x', owner: 'u1', _level: 0 }, ['status', 'owner'])).toEqual([
      { field: 'status', op: 'eq', value: 'x' },
      { field: 'owner', op: 'eq', value: 'u1' },
    ])
    expect(drillFiltersForRow({ status: 'x', owner: null, _level: 1 }, ['status', 'owner'])).toEqual([{ field: 'status', op: 'eq', value: 'x' }])
    expect(drillFiltersForRow({ status: null, owner: null, _level: -1 }, ['status', 'owner'])).toBeNull()
  })

  it('computes inclusive date bucket bounds', () => {
    expect(dateBucketRange('2026-01-01T00:00:00.000Z', 'quarter')).toEqual({ from: '2026-01-01T00:00:00.000Z', to: '2026-03-31T23:59:59.999Z' })
    expect(dateBucketRange('nope', 'day')).toBeNull()
  })

  it('converts drill filters to report conditions and back', () => {
    expect(drillToFilterExprs([{ field: 'owner', op: 'is_null' }, { field: 'status', op: 'in', value: ['a', 'b'] }])).toEqual([
      { kind: 'literal', field: 'owner', op: 'is_null', value: null },
      { kind: 'literal', field: 'status', op: 'in', value: ['a', 'b'] },
    ])
    const conditions: FilterExpr[] = [
      { kind: 'literal', field: 'region', op: 'in', value: ['EU'] },
      { kind: 'group', op: 'and', children: [
        { kind: 'literal', field: 'placedAt', op: 'gte', value: '2026-01-01' },
        { kind: 'literal', field: 'placedAt', op: 'lte', value: '2026-01-31' },
      ] },
      { kind: 'group', op: 'or', children: [{ kind: 'literal', field: 'x', op: 'eq', value: 1 }] },
    ]
    expect(filterExprsToDrill(conditions)).toEqual([
      { field: 'region', op: 'in', value: ['EU'] },
      { field: 'placedAt', op: 'gte', value: '2026-01-01' },
      { field: 'placedAt', op: 'lte', value: '2026-01-31' },
    ])
  })
})

describe('run-as identity', () => {
  const viewer = { userId: 'viewer', userFeatures: new Set(['reports.view']) }
  const viewerWithViewAs = { userId: 'viewer', userFeatures: new Set(['reports.view', 'reports.dashboard.view_as']) }
  const runAs = { runAsMode: 'specified_user' as const, runAsUserId: 'boss', allowViewAs: true }

  it('runs as the viewer by default', () => {
    expect(resolveTileIdentity({ dashboard: { runAsMode: 'viewer' }, viewer })).toEqual({ ok: true, kind: 'viewer', userId: 'viewer' })
  })

  it('runs as the specified user and refuses a dashboard without one', () => {
    expect(resolveTileIdentity({ dashboard: runAs, viewer })).toEqual({ ok: true, kind: 'run_as', userId: 'boss' })
    expect(resolveTileIdentity({ dashboard: { runAsMode: 'specified_user', runAsUserId: null }, viewer })).toEqual({ ok: false, code: 'run_as_user_missing' })
  })

  it('lets view-as holders switch to themselves or to users below them', () => {
    expect(resolveTileIdentity({ dashboard: runAs, viewer, viewAsUserId: 'viewer' })).toEqual({ ok: false, code: 'view_as_forbidden' })
    expect(resolveTileIdentity({ dashboard: runAs, viewer: viewerWithViewAs, viewAsUserId: 'viewer' })).toEqual({ ok: true, kind: 'view_as', userId: 'viewer' })
    expect(resolveTileIdentity({ dashboard: runAs, viewer: viewerWithViewAs, viewAsUserId: 'peer', viewAsAllowed: false })).toEqual({ ok: false, code: 'view_as_forbidden' })
    expect(resolveTileIdentity({ dashboard: runAs, viewer: viewerWithViewAs, viewAsUserId: 'report', viewAsAllowed: true })).toEqual({ ok: true, kind: 'view_as', userId: 'report' })
    expect(resolveTileIdentity({ dashboard: { ...runAs, allowViewAs: false }, viewer: viewerWithViewAs, viewAsUserId: 'viewer' })).toEqual({ ok: false, code: 'view_as_forbidden' })
    expect(resolveTileIdentity({ dashboard: runAs, viewer, viewAsUserId: 'boss' })).toEqual({ ok: true, kind: 'run_as', userId: 'boss' })
  })

  it('guards identity changes', () => {
    const base = { next: runAs, runAsUserValid: true, forbiddenTileIds: [] as string[], otherRunAsDashboards: 0, limit: 50 }
    const setter = new Set(['reports.dashboard.run_as'])
    expect(decideRunAsChange({ ...base, setterFeatures: new Set(['reports.author']) })).toEqual({ ok: false, code: 'run_as_feature_required' })
    expect(decideRunAsChange({ ...base, setterFeatures: new Set(['reports.*']) })).toEqual({ ok: true })
    expect(decideRunAsChange({ ...base, setterFeatures: setter, next: { runAsMode: 'viewer' } })).toEqual({ ok: true })
    expect(decideRunAsChange({ ...base, setterFeatures: setter, runAsUserValid: false })).toEqual({ ok: false, code: 'run_as_user_invalid' })
    expect(decideRunAsChange({ ...base, setterFeatures: setter, forbiddenTileIds: ['tile_2'] })).toEqual({ ok: false, code: 'run_as_tile_forbidden', tileIds: ['tile_2'] })
    expect(decideRunAsChange({ ...base, setterFeatures: setter, otherRunAsDashboards: 50 })).toEqual({ ok: false, code: 'run_as_limit_reached' })
  })

  it('reads the per-tenant run-as dashboard limit', () => {
    expect(readRunAsDashboardsPerTenant({} as NodeJS.ProcessEnv)).toBe(50)
    expect(readRunAsDashboardsPerTenant({ OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT: '3' } as unknown as NodeJS.ProcessEnv)).toBe(3)
    expect(readRunAsDashboardsPerTenant({ OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT: 'x' } as unknown as NodeJS.ProcessEnv)).toBe(50)
  })
})

describe('text tile markdown', () => {
  it('keeps only safe links', () => {
    expect(sanitizeHref('https://example.com/a')).toBe('https://example.com/a')
    expect(sanitizeHref('/backend/reports')).toBe('/backend/reports')
    expect(sanitizeHref('javascript:alert(1)')).toBeNull()
    expect(sanitizeHref('//evil.example')).toBeNull()
    expect(sanitizeHref('data:text/html,x')).toBeNull()
  })

  it('parses inline formatting and drops unsafe links to text', () => {
    expect(parseInline('**Bold** and *it* `code` [ok](/backend) [bad](javascript:x) <b>raw</b>')).toEqual([
      { type: 'strong', children: [{ type: 'text', text: 'Bold' }] },
      { type: 'text', text: ' and ' },
      { type: 'em', children: [{ type: 'text', text: 'it' }] },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: ' ' },
      { type: 'link', href: '/backend', children: [{ type: 'text', text: 'ok' }] },
      { type: 'text', text: ' bad <b>raw</b>' },
    ])
  })

  it('parses blocks and renders plain text', () => {
    const source = '# Title\nFirst line\nsecond line\n\n- one\n- two\n1. first'
    expect(parseMarkdown(source).map((block) => block.type)).toEqual(['heading', 'paragraph', 'list', 'list'])
    expect(markdownToPlainText(source)).toBe('Title\nFirst line second line\n• one\n• two\n• first')
  })
})

describe('progressive tile queue', () => {
  function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    return { promise, resolve }
  }

  it('runs at most two tiles at once (the per-user interactive slots), visible tiles first', async () => {
    const started: string[] = []
    const gates = new Map<string, ReturnType<typeof deferred>>()
    const queue = createTileQueue({
      run: (tileId) => {
        started.push(tileId)
        const gate = deferred()
        gates.set(tileId, gate)
        return gate.promise
      },
    })
    queue.setVisible('t5', true)
    queue.reset(['t1', 't2', 't3', 't4', 't5'])
    expect(started).toEqual(['t5', 't1'])
    expect(queue.state().running).toHaveLength(2)
    gates.get('t1')!.resolve()
    await new Promise((done) => setTimeout(done, 0))
    expect(started).toEqual(['t5', 't1', 't2'])
  })

  it('aborts the previous generation on reset and supports retry', async () => {
    const signals: AbortSignal[] = []
    const queue = createTileQueue({ limit: 1, run: (_tileId, signal) => { signals.push(signal); return new Promise<void>(() => undefined) } })
    const first = queue.reset(['a', 'b'])
    const second = queue.reset(['c'])
    expect(second).toBe(first + 1)
    expect(signals[0].aborted).toBe(true)
    expect(queue.state()).toMatchObject({ pending: [], running: ['c'] })
    queue.retry('c')
    expect(signals[1].aborted).toBe(true)
    expect(queue.state().running).toEqual(['c'])
    queue.dispose()
    expect(signals[2].aborted).toBe(true)
  })
})

describe('dataset values for filter pickers', () => {
  const dataset = {
    id: 'sales.orders',
    fields: [
      { key: 'status', kind: 'enum', options: [{ value: 'paid', labelKey: 'sales.status.paid' }] },
      { key: 'customerId', kind: 'uuid' },
      { key: 'title', kind: 'text' },
      { key: 'placedAt', kind: 'datetime' },
      { key: 'payload', kind: 'json' },
    ],
  } as unknown as Parameters<typeof buildDistinctValuesDefinition>[0]

  it('builds a grouped count, searching text in SQL and other kinds by label', () => {
    const text = buildDistinctValuesDefinition(dataset, { field: 'title', search: 'abc', limit: 20 })
    expect(text).toMatchObject({ ok: true, clientSearch: null, definition: { groupBy: ['title'], limit: 20, filters: [{ op: 'contains', value: 'abc' }] } })
    const fk = buildDistinctValuesDefinition(dataset, { field: 'customerId', search: 'acme', limit: 20 })
    expect(fk).toMatchObject({ ok: true, clientSearch: 'acme', definition: { limit: 200, filters: [] } })
    expect(buildDistinctValuesDefinition(dataset, { field: 'placedAt', limit: 5 })).toEqual({ ok: false, code: 'field_not_groupable' })
    expect(buildDistinctValuesDefinition(dataset, { field: 'payload', limit: 5 })).toEqual({ ok: false, code: 'field_not_groupable' })
    expect(buildDistinctValuesDefinition(dataset, { field: 'nope', limit: 5 })).toEqual({ ok: false, code: 'unknown_field' })
  })

  it('reads values with FK labels, enum label keys and counts', () => {
    const values = readDistinctValues(
      { rows: [{ customerId: 'c1', _count: '3' }, { customerId: 'c2', _count: 1 }, { customerId: null, _count: 2 }, { _other: true, _count: 9 }], meta: { fkLabels: { c1: 'Acme', c2: 'Globex' } } as never },
      'customerId',
      { search: 'ac', limit: 10 },
    )
    expect(values).toEqual([{ value: 'c1', label: 'Acme', count: 3 }])
    const enumValues = readDistinctValues({ rows: [{ status: 'paid', _count: 4 }], meta: {} as never }, 'status', { search: null, limit: 10, field: dataset.fields[0] })
    expect(enumValues).toEqual([{ value: 'paid', label: 'paid', labelKey: 'sales.status.paid', count: 4 }])
  })

  it('reads dictionary labels for enum values and searches by them', () => {
    const values = readDistinctValues(
      { rows: [{ stage: 'qualified', _count: 2 }, { stage: 'won', _count: 1 }], meta: { fkLabels: { 'enum:stage:qualified': 'Qualified lead' } } as never },
      'stage',
      { search: 'lead', limit: 10 },
    )
    expect(values).toEqual([{ value: 'qualified', label: 'Qualified lead', count: 2 }])
  })
})
