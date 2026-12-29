import { GENERATIVE_LIMITS, generativeCatalog } from '../catalog'
import { sanitizeGenerativeSpec, toCustomMetricSettings, type GenerativeEntityCatalog } from '../validate'

const entities: GenerativeEntityCatalog = [
  {
    entityType: 'sales:orders',
    fields: [
      { field: 'grandTotalGrossAmount', kind: 'numeric', groupable: false, aggregates: ['sum', 'avg', 'min', 'max'] },
      { field: 'status', kind: 'text', groupable: true, aggregates: ['count'] },
      { field: 'placedAt', kind: 'timestamp', groupable: true, aggregates: ['count'] },
      { field: 'customerEntityId', kind: 'uuid', groupable: true, aggregates: ['count'] },
    ],
  },
]

const allowed = new Set(['dashboards.attention', 'sales.dashboard.newOrders'])

function metric(title: string, query: Record<string, unknown>) {
  return { type: 'Metric', props: { title, query: { entityType: 'sales:orders', aggregate: 'count', ...query } } }
}

function grid(...children: string[]) {
  return { type: 'Grid', props: { columns: 2 }, children }
}

describe('sanitizeGenerativeSpec', () => {
  it('keeps a valid canvas untouched and passes the catalog check', () => {
    const input = {
      root: 'root',
      elements: {
        root: { type: 'Section', props: { title: 'Sales today' }, children: ['tiles', 'trend'] },
        tiles: { type: 'Grid', props: { columns: 3 }, children: ['orders', 'revenue', 'queue'] },
        orders: metric('Orders', {}),
        revenue: metric('Revenue', { metricField: 'grandTotalGrossAmount', aggregate: 'sum' }),
        queue: { type: 'Widget', props: { widgetId: 'dashboards.attention' } },
        trend: { type: 'Chart', props: { title: 'Revenue by week', kind: 'line', query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'placedAt', granularity: 'week' } } },
      },
    }
    const { spec, notes } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed })
    expect(notes).toEqual([])
    expect(Object.keys(spec.elements).sort()).toEqual(['orders', 'queue', 'revenue', 'root', 'tiles', 'trend'])
    expect(spec.elements.root.children).toEqual(['tiles', 'trend'])
    expect(spec.elements.tiles.children).toEqual(['orders', 'revenue', 'queue'])
    expect(generativeCatalog.validate(spec).success).toBe(true)
    expect(spec.elements.trend.props).toMatchObject({ kind: 'line', query: { granularity: 'week', limit: 10, dateRangePreset: null } })
  })

  it('cuts indirect cycles and keeps the remaining canvas renderable during and after streaming', () => {
    const input = {
      root: 'root',
      elements: {
        root: grid('outer'),
        outer: { type: 'Section', props: { title: 'Sales' }, children: ['inner'] },
        inner: grid('root', 'orders'),
        orders: metric('Orders', {}),
      },
    }
    const options = { entities, allowedWidgetIds: allowed }
    const { spec, notes } = sanitizeGenerativeSpec(input, options)
    expect(spec.elements.inner.children).toEqual(['orders'])
    expect(notes).toEqual([{ kind: 'structure', elementKey: 'root', detail: 'cycle' }])
    expect(generativeCatalog.validate(spec).success).toBe(true)
    expect(sanitizeGenerativeSpec(input, { ...options, partial: true })).toEqual({ spec, notes: [] })
    expect(sanitizeGenerativeSpec(spec, options)).toEqual({ spec, notes: [] })
  })

  it('returns an empty canvas with a repair note when a cycle has no usable children or root', () => {
    const input = { elements: { a: grid('b'), b: grid('a') } }
    const { spec, notes } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed })
    expect(spec).toEqual({ root: '', elements: {} })
    expect(notes).toContainEqual({ kind: 'structure', elementKey: 'a', detail: 'cycle' })
  })

  it('keeps only the first reference to a child within a container and across parents', () => {
    const input = {
      root: 'root',
      elements: {
        root: grid('first', 'second', 'first'),
        first: grid('orders', 'orders'),
        second: grid('orders', 'other'),
        orders: metric('Orders', {}),
        other: { type: 'Text', props: { body: 'Sales' } },
      },
    }
    const { spec, notes } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed })
    expect(spec.elements.root.children).toEqual(['first', 'second'])
    expect(spec.elements.first.children).toEqual(['orders'])
    expect(spec.elements.second.children).toEqual(['other'])
    expect(notes.filter((note) => note.detail === 'duplicate_child')).toHaveLength(3)
    expect(generativeCatalog.validate(spec).success).toBe(true)
  })

  it('counts parent containers toward the element limit and preserves child order', () => {
    const children = Array.from({ length: GENERATIVE_LIMITS.maxElements + 1 }, (_, index) => `text${index}`)
    const elements = {
      root: grid(...children),
      ...Object.fromEntries(children.map((key) => [key, { type: 'Text', props: { body: key } }])),
    }
    const { spec, notes } = sanitizeGenerativeSpec({ root: 'root', elements }, { entities, allowedWidgetIds: allowed })
    expect(Object.keys(spec.elements)).toHaveLength(GENERATIVE_LIMITS.maxElements)
    expect(spec.elements.root.children).toEqual(children.slice(0, GENERATIVE_LIMITS.maxElements - 1))
    expect(notes.filter((note) => note.kind === 'element_limit')).toHaveLength(2)
  })

  it('bounds traversal depth before descending and keeps valid siblings of an overlong branch', () => {
    const elements: Record<string, unknown> = {
      root: grid('g0', 'orders'),
      orders: metric('Orders', {}),
    }
    for (let i = 0; i < 10_000; i += 1) elements[`g${i}`] = grid(`g${i + 1}`)
    const input = { root: 'root', elements }
    const options = { entities, allowedWidgetIds: allowed }
    const { spec, notes } = sanitizeGenerativeSpec(input, options)
    expect(spec.elements.root.children).toEqual(['orders'])
    expect(Object.keys(spec.elements)).toHaveLength(2)
    expect(notes).toContainEqual({ kind: 'element_limit', elementKey: `g${GENERATIVE_LIMITS.maxElements - 1}` })
    const partial = sanitizeGenerativeSpec(input, { ...options, partial: true })
    expect(Object.keys(partial.spec.elements)).toHaveLength(GENERATIVE_LIMITS.maxElements)
    expect(generativeCatalog.validate(partial.spec).success).toBe(true)
  })

  it('drops unknown blocks, foreign entities, unknown fields and disallowed widgets with a note each', () => {
    const input = {
      root: 'root',
      elements: {
        root: { type: 'Grid', props: { columns: 9 }, children: ['a', 'b', 'c', 'd', 'e'] },
        a: { type: 'Hero', props: {} },
        b: metric('Ghost', { entityType: 'crm:ghosts' }),
        c: { type: 'Chart', props: { title: 'By nothing', kind: 'bar', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'nope' } } },
        d: { type: 'Widget', props: { widgetId: 'secret.widget' } },
        e: metric('Orders', { metricField: 'status', aggregate: 'sum' }),
      },
    }
    const { spec, notes } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed })
    expect(spec.elements.root.props).toEqual({ columns: GENERATIVE_LIMITS.maxGridColumns })
    expect(spec.elements.root.children).toEqual(['e'])
    expect(spec.elements.e.props).toMatchObject({ query: { aggregate: 'count', metricField: null } })
    expect(notes.map((note) => note.kind)).toEqual(['unknown_type', 'unknown_entity', 'unknown_field', 'widget_not_allowed', 'unknown_field'])
  })

  it('caps Metric tiles, removes empty containers and orphans, and reports them', () => {
    const tiles = Array.from({ length: GENERATIVE_LIMITS.maxMetrics + 2 }, (_, index) => `m${index}`)
    const elements: Record<string, unknown> = {
      root: { type: 'Section', props: { title: 'Too many' }, children: ['grid', 'empty'] },
      grid: { type: 'Grid', props: { columns: 4 }, children: tiles },
      empty: { type: 'Grid', props: { columns: 2 }, children: [] },
      orphan: { type: 'Text', props: { body: 'Nobody points at me' } },
    }
    for (const key of tiles) elements[key] = metric(key, {})
    const { spec, notes } = sanitizeGenerativeSpec({ root: 'root', elements }, { entities, allowedWidgetIds: allowed })
    expect(spec.elements.grid.children).toHaveLength(GENERATIVE_LIMITS.maxMetrics)
    expect(spec.elements.empty).toBeUndefined()
    expect(spec.elements.orphan).toBeUndefined()
    expect(notes.filter((note) => note.kind === 'metric_limit')).toHaveLength(2)
    expect(notes).toEqual(expect.arrayContaining([
      { kind: 'structure', elementKey: 'orphan', detail: 'orphan' },
      { kind: 'structure', elementKey: 'empty', detail: 'empty_container' },
    ]))
  })

  it('keeps containers whose children have not streamed yet when partial', () => {
    const input = { root: 'root', elements: { root: { type: 'Section', props: { title: 'Loading' }, children: ['later'] } } }
    expect(sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed, partial: true }).spec.elements.root).toEqual({ type: 'Section', props: { title: 'Loading' }, children: [] })
    expect(sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed }).spec.root).toBe('')
  })

  it('accepts the analytic blocks with the right query shape and rejects a Target without a positive target', () => {
    const input = {
      root: 'grid',
      elements: {
        grid: { type: 'Grid', props: { columns: 2 }, children: ['funnel', 'target', 'badTarget', 'leader', 'strip', 'breakdown'] },
        funnel: { type: 'Funnel', props: { title: 'Orders by status', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'status' } } },
        target: { type: 'Target', props: { title: 'Revenue vs plan', target: 250000, query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'status' } } },
        badTarget: { type: 'Target', props: { title: 'No target', target: 0, query: { entityType: 'sales:orders', aggregate: 'count' } } },
        leader: { type: 'Leader', props: { title: 'Top customer', query: { entityType: 'sales:orders', metricField: 'grandTotalGrossAmount', aggregate: 'sum', groupByField: 'customerEntityId', limit: 3 } } },
        strip: { type: 'StatusStrip', props: { title: 'Statuses', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'status' } } },
        breakdown: { type: 'Breakdown', props: { title: 'Statuses', query: { entityType: 'sales:orders', aggregate: 'count' } } },
      },
    }
    const { spec, notes } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: allowed })
    expect(spec.elements.grid.children).toEqual(['funnel', 'target', 'leader', 'strip'])
    expect(spec.elements.target.props).toMatchObject({ target: 250000, query: { groupByField: null } })
    expect(notes.map((note) => `${note.kind}:${note.elementKey}`)).toEqual(['invalid_props:badTarget', 'unknown_field:breakdown'])
    expect(generativeCatalog.validate(spec).success).toBe(true)
  })

  it('picks an unreferenced element as root when the root is missing', () => {
    const input = { elements: { tile: metric('Orders', {}) } }
    const { spec } = sanitizeGenerativeSpec(input, { entities, allowedWidgetIds: null })
    expect(spec.root).toBe('tile')
  })
})

describe('toCustomMetricSettings', () => {
  it('maps a grouped chart onto the custom metric widget settings', () => {
    const settings = toCustomMetricSettings('Chart', {
      title: 'Orders by status',
      kind: 'donut',
      query: { entityType: 'sales:orders', metricField: null, aggregate: 'count', groupByField: 'status', granularity: null, limit: 6, dateRangePreset: 'last_7_days' },
    })
    expect(settings).toEqual({
      entityType: 'sales:orders',
      metricField: null,
      aggregate: 'count',
      groupByField: 'status',
      granularity: null,
      limit: 6,
      visualization: 'donut',
      title: 'Orders by status',
      dateRangeMode: 'custom',
      dateRangePreset: 'last_7_days',
    })
  })

  it('never groups a Metric and follows the dashboard range without a preset', () => {
    const settings = toCustomMetricSettings('Metric', { title: 'Orders', query: { entityType: 'sales:orders', aggregate: 'count', groupByField: 'status' } })
    expect(settings.groupByField).toBeNull()
    expect(settings.visualization).toBe('kpi')
    expect(settings.dateRangeMode).toBe('global')
  })
})
