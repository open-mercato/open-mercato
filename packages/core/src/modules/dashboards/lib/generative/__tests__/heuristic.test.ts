import { compileSpecStream } from '@json-render/core'
import type { ComposerWidget } from '../../compose'
import { generativeCatalog, type GenerativeSpec } from '../catalog'
import { buildHeuristicSpec, specToPatchLines } from '../heuristic'
import { sanitizeGenerativeSpec } from '../validate'

const K = 'dashboards.analytics.'

function widget(partial: Partial<ComposerWidget> & Pick<ComposerWidget, 'id'>): ComposerWidget {
  return { title: partial.id, description: null, visualization: null, defaultSize: 'md', supportsMultipleInstances: false, intent: null, ...partial }
}

const widgets: ComposerWidget[] = [
  widget({ id: K + 'revenueKpi', title: 'Revenue', visualization: 'kpi', intent: { answers: ['How much revenue did we make?'], placement: 'top' } }),
  widget({ id: K + 'ordersKpi', title: 'Orders', visualization: 'kpi', intent: { answers: ['How many orders came in?'], placement: 'top' } }),
  widget({ id: 'dashboards.attention', title: 'Needs attention', visualization: 'list', intent: { answers: ['Which orders are stuck or unpaid?'], placement: 'top' } }),
  widget({ id: K + 'topProducts', title: 'Top products', visualization: 'bar', intent: { answers: ['Which products sell best?'], placement: 'bottom' } }),
  widget({ id: 'dashboards.brief', title: 'Brief', visualization: 'text', intent: { answers: ['Give me a written summary.'], placement: 'top' } }),
]

describe('buildHeuristicSpec', () => {
  it('places KPI tiles in a wide grid and the other widgets below, under one section', () => {
    const spec = buildHeuristicSpec('How many orders came in and which products sell best? Which orders are stuck?', widgets)
    expect(spec.root).toBe('root')
    expect(spec.elements.root).toMatchObject({ type: 'Section', children: ['tiles', 'blocks'] })
    expect(spec.elements.tiles).toMatchObject({ type: 'Grid', props: { columns: 2 } })
    expect(spec.elements['tiles-1']).toEqual({ type: 'Widget', props: { widgetId: K + 'ordersKpi' }, children: [] })
    expect(Object.values(spec.elements).map((element) => element.props.widgetId)).toEqual(expect.arrayContaining(['dashboards.attention', K + 'topProducts']))
    expect(Object.values(spec.elements).map((element) => element.props.widgetId)).not.toContain('dashboards.brief')
    expect(generativeCatalog.validate(spec).success).toBe(true)
  })

  it('returns an empty spec when no widget is eligible', () => {
    expect(buildHeuristicSpec('anything', [widgets[4]])).toEqual({ root: '', elements: {} })
  })

  it('round-trips through the JSONL patch stream the client consumes', () => {
    const spec = buildHeuristicSpec('revenue and orders', widgets)
    const streamed = compileSpecStream<GenerativeSpec>(specToPatchLines(spec), { root: '', elements: {} })
    expect(streamed).toEqual(spec)
    const { spec: checked, notes } = sanitizeGenerativeSpec(streamed, { entities: [], allowedWidgetIds: new Set(widgets.map((entry) => entry.id)) })
    expect(notes).toEqual([])
    expect(checked).toEqual(spec)
  })
})
