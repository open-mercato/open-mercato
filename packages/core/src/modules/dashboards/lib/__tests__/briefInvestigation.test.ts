import { asksForOrders, buildInvestigationSpec, classifyRevenue, investigationSchema, placedOrdersHref, type BriefInvestigation } from '../briefInvestigation'

function example(orders: number, orderValue: number): BriefInvestigation {
  return {
    focus: 'revenue', from: '2026-11-01', to: '2026-11-07', compare: 'previous_period',
    facts: [
      { key: 'revenue', value: orders * orderValue, previousValue: 1000, currency: 'PLN' },
      { key: 'orders', value: orders, previousValue: 10, currency: null },
      { key: 'aov', value: orderValue, previousValue: 100, currency: 'PLN' },
    ],
  }
}

describe('a revenue investigation', () => {
  it.each([
    [5, 100, 'orders'], [10, 50, 'aov'], [8, 80, 'both'], [0, 0, 'orders'], [10, 100, 'noDrop'],
  ] as const)('compares %i orders at %i to the same baseline', (orders, value, expected) => {
    expect(classifyRevenue(example(orders, value))).toBe(expected)
  })

  it('puts different trends first for two equal drops in revenue', () => {
    const orders = buildInvestigationSpec(example(5, 100), (key) => key)
    const aov = buildInvestigationSpec(example(10, 50), (key) => key)
    expect(orders.elements.root.children).toEqual(['grid'])
    expect(orders.elements.grid.props).toEqual({ columns: 3 })
    expect(orders.elements.grid.children?.[0]).toBe('orders')
    expect(aov.elements.grid.children?.[0]).toBe('aov')
    expect(orders.elements.orders.props.query).toMatchObject({ groupByField: 'placedAt', aggregate: 'count' })
    expect(aov.elements.aov.props.query).toMatchObject({ groupByField: 'placedAt', aggregate: 'avg' })
  })

  it('keeps mixed currency, absent metrics and disabled comparisons inconclusive', () => {
    const context = example(5, 100)
    expect(classifyRevenue({ ...context, compare: 'none' })).toBe('insufficient')
    expect(classifyRevenue({ ...context, facts: context.facts.slice(0, 1) })).toBe('insufficient')
    expect(classifyRevenue({ ...context, facts: context.facts.map((fact) => ({ ...fact, currency: null })) })).toBe('insufficient')
    expect(investigationSchema.safeParse({ ...context, facts: [] }).success).toBe(false)
  })

  it('drills into orders placed in the captured period', () => {
    expect(asksForOrders('Które zamówienia?')).toBe(true)
    expect(placedOrdersHref(example(5, 100))).toBe('/backend/sales/orders?placedAtFrom=2026-11-01&placedAtTo=2026-11-07')
  })
})
