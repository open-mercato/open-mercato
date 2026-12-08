/**
 * @jest-environment node
 */
import { injectionTable } from '../injection-table'

describe('sales quote views tab injection', () => {
  it.each(['sales.document.detail.quote:tabs', 'sales.document.detail.order:tabs'])('binds the Customer views tab on %s', (spotId) => {
    const entries = injectionTable[spotId]
    const list = Array.isArray(entries) ? entries : [entries]
    expect(list).toContainEqual({
      widgetId: 'sales.injection.quote-views',
      kind: 'tab',
      groupLabel: 'sales.quotes.views.tabLabel',
      priority: 40,
    })
  })
})
