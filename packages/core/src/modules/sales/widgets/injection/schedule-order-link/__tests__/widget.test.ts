import { resolveScheduleLinkHrefs } from '@open-mercato/core/modules/customers/components/detail/schedule/linkTypes'
import { extensionPoints } from '@open-mercato/core/modules/customers/extension-points'
import { injectionTable } from '../../../injection-table'
import widget from '../widget'

describe('schedule order link contribution', () => {
  it('is registered on the customer host behind the orders permission', () => {
    expect(injectionTable[extensionPoints.hosts.scheduleLinkTypes.spotId]).toContainEqual({
      widgetId: widget.metadata.id,
      priority: 40,
    })
    expect(widget.metadata.features).toEqual(['sales.orders.view'])
    expect(widget.metadata.requiredModules).toEqual(['customers'])
  })

  it('gives a linked order its address and offers no new link type to pick', () => {
    const hrefs = resolveScheduleLinkHrefs([widget])
    expect(hrefs['sales:order']({ id: 'order 1' })).toBe('/backend/sales/orders/order%201')
    expect(widget.linkTypes).toEqual([])
  })

  it('leaves other linked types without an address', () => {
    expect(resolveScheduleLinkHrefs([widget]).deal).toBeUndefined()
    expect(resolveScheduleLinkHrefs([])).toEqual({})
  })
})
