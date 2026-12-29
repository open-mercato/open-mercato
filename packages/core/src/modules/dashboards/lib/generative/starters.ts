import type { GenerativeSpec } from './catalog'

/**
 * Curated answers for the starter questions of the brief. A tenant without an AI provider used to get
 * these from keyword overlap, which missed the obvious widget as often as not; the starters are a fixed
 * set, so each one gets a hand-picked canvas built from the same blocks the model may use. The client
 * still validates every block against the caller's catalog and widget access before rendering.
 */
export const STARTER_KEYS = ['sales', 'stuck', 'customers', 'funnel', 'channels', 'week'] as const

export type StarterKey = (typeof STARTER_KEYS)[number]

type Translate = (key: string, fallback?: string) => string

type Node = { type: string; props: Record<string, unknown>; children?: Node[] }

const ORDERS = 'sales:orders'
const DEALS = 'customers:deals'
const REVENUE = { entityType: ORDERS, metricField: 'grandTotalGrossAmount', aggregate: 'sum' } as const
const ORDER_COUNT = { entityType: ORDERS, metricField: 'id', aggregate: 'count' } as const

const widget = (widgetId: string): Node => ({ type: 'Widget', props: { widgetId } })
const grid = (columns: number, children: Node[]): Node => ({ type: 'Grid', props: { columns }, children })

function starterNodes(key: StarterKey, title: (name: string) => string): Node[] {
  switch (key) {
    case 'sales':
      return [
        grid(3, [widget('dashboards.analytics.revenueKpi'), widget('dashboards.analytics.ordersKpi'), widget('dashboards.analytics.aovKpi')]),
        grid(2, [widget('dashboards.analytics.revenueTrend'), widget('dashboards.analytics.topProducts')]),
      ]
    case 'stuck':
      return [
        widget('dashboards.attention'),
        grid(2, [
          { type: 'Breakdown', props: { title: title('ordersByPayment'), query: { ...ORDER_COUNT, groupByField: 'paymentStatus' } } },
          { type: 'Breakdown', props: { title: title('ordersByFulfillment'), query: { ...ORDER_COUNT, groupByField: 'fulfillmentStatus' } } },
        ]),
      ]
    case 'customers':
      return [
        grid(2, [
          { type: 'Leader', props: { title: title('largestCustomer'), query: { ...REVENUE, groupByField: 'customerEntityId', limit: 10 } } },
          widget('dashboards.analytics.revenueTrend'),
        ]),
        widget('dashboards.analytics.topCustomers'),
      ]
    case 'funnel':
      return [
        { type: 'Funnel', props: { title: title('dealsByStage'), query: { entityType: DEALS, metricField: 'id', aggregate: 'count', groupByField: 'pipelineStage' } } },
        grid(2, [widget('dashboards.analytics.pipelineSummary'), widget('customers.dashboard.newDeals')]),
      ]
    case 'channels':
      return [
        grid(2, [
          { type: 'Leader', props: { title: title('leadingChannel'), query: { ...REVENUE, groupByField: 'channelId', limit: 5 } } },
          { type: 'Breakdown', props: { title: title('revenueByChannel'), query: { ...REVENUE, groupByField: 'channelId', limit: 10 } } },
        ]),
        grid(2, [
          { type: 'Breakdown', props: { title: title('ordersByPayment'), query: { ...ORDER_COUNT, groupByField: 'paymentStatus' } } },
          widget('dashboards.analytics.salesByRegion'),
        ]),
      ]
    case 'week':
      return [
        grid(2, [widget('customers.dashboard.nextInteractions'), widget('customers.dashboard.todos')]),
        widget('customers.dashboard.newDeals'),
      ]
  }
}

function normalize(text: string): string {
  return text.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
}

/** The starter whose request text (in the caller's locale) equals the goal, if any. */
export function matchStarter(goal: string, translate: Translate): StarterKey | null {
  const wanted = normalize(goal)
  if (!wanted) return null
  return STARTER_KEYS.find((key) => normalize(translate(`dashboards.widgets.ask.prompts.${key}.prompt`, '')) === wanted) ?? null
}

export function buildStarterSpec(key: StarterKey, translate: Translate): GenerativeSpec {
  const elements: GenerativeSpec['elements'] = {}
  let counter = 0
  const place = (node: Node): string => {
    counter += 1
    const id = `${node.type.toLowerCase()}-${counter}`
    elements[id] = { type: node.type, props: node.props, children: (node.children ?? []).map(place) }
    return id
  }
  const children = starterNodes(key, (name) => translate(`dashboards.starters.blocks.${name}`, name)).map(place)
  elements.root = { type: 'Section', props: { title: translate(`dashboards.widgets.ask.prompts.${key}.title`, key) }, children }
  return { root: 'root', elements }
}
