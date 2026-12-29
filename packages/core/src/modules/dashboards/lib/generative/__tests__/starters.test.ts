import { buildStarterSpec, matchStarter, STARTER_KEYS } from '../starters'

const dictionary: Record<string, string> = {
  'dashboards.widgets.ask.prompts.stuck.prompt': 'Orders unpaid or waiting for fulfilment for more than two days, grouped by status',
  'dashboards.widgets.ask.prompts.stuck.title': 'What is stuck?',
  'dashboards.widgets.ask.prompts.funnel.prompt': 'Deals by stage with the conversion between stages',
}
const translate = (key: string, fallback?: string) => dictionary[key] ?? fallback ?? key

describe('starter answers', () => {
  it('recognises a starter by its request text, ignoring case and spacing', () => {
    expect(matchStarter('  orders unpaid or waiting for fulfilment for more than two days,  grouped by status ', translate)).toBe('stuck')
    expect(matchStarter('Which orders are late?', translate)).toBeNull()
    expect(matchStarter('', translate)).toBeNull()
  })

  it('answers "what is stuck" with the attention queue first', () => {
    const spec = buildStarterSpec('stuck', translate)
    const root = spec.elements[spec.root]
    expect(root.props).toEqual({ title: 'What is stuck?' })
    expect(spec.elements[root.children?.[0] ?? ''].props).toEqual({ widgetId: 'dashboards.attention' })
  })

  it('builds a connected tree for every starter and never embeds example widgets', () => {
    for (const key of STARTER_KEYS) {
      const spec = buildStarterSpec(key, translate)
      const reachable = new Set<string>()
      const walk = (id: string) => { reachable.add(id); (spec.elements[id].children ?? []).forEach(walk) }
      walk(spec.root)
      expect(reachable.size).toBe(Object.keys(spec.elements).length)
      const widgetIds = Object.values(spec.elements).filter((element) => element.type === 'Widget').map((element) => String((element.props as { widgetId: string }).widgetId))
      expect(widgetIds.some((id) => id.startsWith('example.'))).toBe(false)
    }
  })
})
