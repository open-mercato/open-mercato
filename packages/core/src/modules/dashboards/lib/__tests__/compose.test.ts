import {
  CUSTOM_METRIC_WIDGET_ID,
  SECTION_HEADER_WIDGET_ID,
  composeHeuristically,
  heuristicViewName,
  validateComposition,
  type ComposerWidget,
} from '../compose'

const K = 'dashboards.analytics.'

function widget(partial: Partial<ComposerWidget> & Pick<ComposerWidget, 'id'>): ComposerWidget {
  return {
    title: partial.id,
    description: null,
    visualization: null,
    defaultSize: 'md',
    supportsMultipleInstances: false,
    intent: null,
    ...partial,
  }
}

const widgets: ComposerWidget[] = [
  widget({ id: K + 'revenueKpi', title: 'Revenue', visualization: 'kpi', defaultSize: 'sm', intent: { answers: ['How much revenue did we make?'], placement: 'top', maxPerView: 1 } }),
  widget({ id: K + 'ordersKpi', title: 'Orders', visualization: 'kpi', defaultSize: 'sm', intent: { answers: ['How many orders came in?'], placement: 'top', maxPerView: 1 } }),
  widget({ id: K + 'aovKpi', title: 'Average order value', visualization: 'kpi', defaultSize: 'sm', intent: { answers: ['What is the average order value?'], placement: 'top', maxPerView: 1 } }),
  widget({ id: K + 'newCustomersKpi', title: 'New customers', visualization: 'kpi', defaultSize: 'sm', intent: { answers: ['How many new customers did we win?'], placement: 'top', maxPerView: 1 } }),
  widget({ id: K + 'revenueTrend', title: 'Revenue trend', visualization: 'line', defaultSize: 'lg', intent: { answers: ['How did revenue develop over time?'], alternativeTo: [K + 'revenueKpi'], placement: 'middle', maxPerView: 1 } }),
  widget({ id: K + 'topProducts', title: 'Top products', visualization: 'bar', intent: { answers: ['Which products sell best?'], placement: 'bottom', maxPerView: 1 } }),
  widget({ id: 'sales.dashboard.newOrders', title: 'New orders', visualization: 'list', intent: { answers: ['Which orders just came in?'], placement: 'bottom', maxPerView: 1 } }),
  widget({ id: SECTION_HEADER_WIDGET_ID, title: 'Section header', visualization: 'text', defaultSize: 'full', supportsMultipleInstances: true, intent: { answers: ['Separate groups of widgets.'], placement: 'middle' } }),
  widget({ id: CUSTOM_METRIC_WIDGET_ID, title: 'Custom metric', visualization: 'kpi', supportsMultipleInstances: true, intent: { answers: ['Any metric.'], placement: 'middle' } }),
  widget({ id: 'eudr.dashboard.complianceOverview', title: 'EUDR compliance' }),
]

const allAllowed = new Set(widgets.map((entry) => entry.id))
let counter = 0
const generateId = () => `item-${++counter}`

beforeEach(() => { counter = 0 })

describe('validateComposition', () => {
  it('drops unknown and disallowed widgets and reports each drop', () => {
    const allowed = new Set(allAllowed)
    allowed.delete('eudr.dashboard.complianceOverview')
    const { view, notes } = validateComposition(
      { name: 'Test', summary: '', items: [{ widgetId: 'nope' }, { widgetId: 'eudr.dashboard.complianceOverview' }, { widgetId: K + 'revenueKpi' }] },
      { widgets, allowedWidgetIds: allowed, generateId },
    )
    expect(view.items.map((item) => item.layout.widgetId)).toEqual([K + 'revenueKpi'])
    expect(notes).toEqual([
      { kind: 'unknown_widget', widgetId: 'nope' },
      { kind: 'not_allowed', widgetId: 'eudr.dashboard.complianceOverview' },
    ])
  })

  it('keeps one of two alternatives and caps KPI tiles at four', () => {
    const { view, notes } = validateComposition(
      {
        name: 'Test',
        summary: '',
        items: [
          { widgetId: K + 'revenueKpi' },
          { widgetId: K + 'revenueTrend' },
          { widgetId: K + 'ordersKpi' },
          { widgetId: K + 'aovKpi' },
          { widgetId: K + 'newCustomersKpi' },
          { widgetId: K + 'revenueKpi' },
        ],
      },
      { widgets, allowedWidgetIds: allAllowed, generateId },
    )
    expect(view.items.map((item) => item.layout.widgetId)).toEqual([K + 'revenueKpi', K + 'ordersKpi', K + 'aovKpi', K + 'newCustomersKpi'])
    expect(notes).toEqual([
      { kind: 'alternative_conflict', widgetId: K + 'revenueTrend', keptWidgetId: K + 'revenueKpi' },
      { kind: 'duplicate', widgetId: K + 'revenueKpi' },
    ])
  })

  it('orders glanceable widgets first while keeping the composer order inside a band', () => {
    const { view } = validateComposition(
      { name: 'Test', summary: '', items: [{ widgetId: 'sales.dashboard.newOrders' }, { widgetId: K + 'topProducts' }, { widgetId: K + 'ordersKpi' }] },
      { widgets, allowedWidgetIds: allAllowed, generateId },
    )
    expect(view.items.map((item) => item.layout.widgetId)).toEqual([K + 'ordersKpi', 'sales.dashboard.newOrders', K + 'topProducts'])
    expect(view.items.map((item) => item.layout.order)).toEqual([0, 1, 2])
    expect(view.items[0].layout.size).toBe('sm')
  })

  it('removes a section header that does not introduce at least two widgets', () => {
    const { view, notes } = validateComposition(
      {
        name: 'Test',
        summary: '',
        items: [
          { widgetId: SECTION_HEADER_WIDGET_ID, settings: { title: 'Sales' } },
          { widgetId: K + 'topProducts' },
          { widgetId: 'sales.dashboard.newOrders' },
          { widgetId: SECTION_HEADER_WIDGET_ID, settings: { title: 'Lonely' } },
        ],
      },
      { widgets, allowedWidgetIds: allAllowed, generateId, sanitizeSettings: (id, settings) => (id === SECTION_HEADER_WIDGET_ID ? { ok: true, settings } : { ok: true, settings: null }) },
    )
    expect(view.items.map((item) => item.layout.widgetId)).toEqual([SECTION_HEADER_WIDGET_ID, K + 'topProducts', 'sales.dashboard.newOrders'])
    expect(view.items[0].layout.settings).toEqual({ title: 'Sales' })
    expect(notes).toEqual([{ kind: 'orphan_section_header' }])
  })

  it('drops a configurable widget whose settings fail sanitization and keeps rationales', () => {
    const { view, notes } = validateComposition(
      {
        name: 'Test',
        summary: 'Why',
        items: [
          { widgetId: CUSTOM_METRIC_WIDGET_ID, settings: { entityType: 'ghost' }, rationale: 'bad' },
          { widgetId: K + 'revenueKpi', rationale: ' Money first. ' },
        ],
      },
      { widgets, allowedWidgetIds: allAllowed, generateId, sanitizeSettings: (id) => (id === CUSTOM_METRIC_WIDGET_ID ? { ok: false } : { ok: true, settings: null }) },
    )
    expect(view.items).toHaveLength(1)
    expect(view.items[0].rationale).toBe('Money first.')
    expect(notes).toEqual([{ kind: 'invalid_settings', widgetId: CUSTOM_METRIC_WIDGET_ID }])
  })
})

describe('composeHeuristically', () => {
  it('ranks widgets whose intent overlaps the goal', () => {
    const proposal = composeHeuristically('Which products sell best and how did revenue develop over time?', widgets)
    const ids = proposal.items.map((item) => item.widgetId)
    expect(ids).toEqual(expect.arrayContaining([K + 'topProducts', K + 'revenueTrend']))
    expect(ids).not.toContain(SECTION_HEADER_WIDGET_ID)
    expect(ids).not.toContain(CUSTOM_METRIC_WIDGET_ID)
  })

  it('falls back to the KPI tiles when nothing matches', () => {
    const proposal = composeHeuristically('zzzz qqqq', widgets)
    expect(proposal.items.map((item) => item.widgetId)).toEqual([K + 'revenueKpi', K + 'ordersKpi', K + 'aovKpi', K + 'newCustomersKpi'])
  })

  it('names the view after the lead clause of the goal', () => {
    expect(heuristicViewName('Operations today: stuck orders, fulfilment status and new orders')).toBe('Operations today')
    expect(heuristicViewName('Show me how the sales team is doing against the plan for this quarter please')).toBe('Show me how the sales team is doing against the…')
    expect(heuristicViewName('   ')).toBe('View')
  })
})
