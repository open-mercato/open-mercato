import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import type { AnalyticsExampleScope } from '@open-mercato/shared/modules/analytics'
import { SalesOrder, SalesOrderLine } from '../data/entities'

const regularBasket = [
  ['Desk pad', 78], ['Reading lamp', 122], ['Walnut tray', 128], ['Felt organizer', 72],
  ['Laptop sleeve', 84], ['Monitor riser', 116], ['Document tray', 88], ['Bookends set', 112],
  ['Cable organizer set', 62], ['Oak desk shelf', 138], ['Notebook set', 76], ['Leather folio', 124],
  ['Adjustable laptop stand', 156], ['Pen holder', 44],
] as const

const smallerBasket = [
  ['Pen holder', 44], ['Stoneware mug set', 56], ['Lap desk', 64], ['Desk calendar', 36],
  ['Insulated bottle', 58], ['Travel pouch', 42], ['Notebook duo', 38], ['Cable organizer set', 62],
  ['Felt organizer', 72], ['Pocket notebook set', 28], ['Mouse pad', 32], ['Charging stand', 68],
  ['Card holder', 48], ['Canvas desk mat', 52],
] as const

const weeks = [
  { firstDay: 1, dailyCounts: [3, 4, 5, 3, 5, 4, 4], basket: regularBasket },
  { firstDay: 8, dailyCounts: [4, 3, 2, 2, 1, 1, 1], basket: regularBasket },
  { firstDay: 15, dailyCounts: [4, 3, 5, 4, 4, 3, 5], basket: regularBasket },
  { firstDay: 22, dailyCounts: [4, 3, 5, 4, 4, 3, 5], basket: smallerBasket },
]

export async function seedRevenueScenarios(em: EntityManager, scope: AnalyticsExampleScope, currencyCode: string): Promise<number> {
  if (!await em.count(Organization, { id: scope.organizationId, tenant: scope.tenantId, deletedAt: null })) {
    throw new Error('[internal] Demo organization does not belong to this tenant')
  }
  const window = {
    ...scope,
    placedAt: { $gte: new Date('2025-09-01T00:00:00Z'), $lt: new Date('2025-09-29T00:00:00Z') },
    deletedAt: null,
  }
  const count = await em.count(SalesOrder, window)
  if (count > 0) {
    const expected = weeks.reduce((total, week) => week.dailyCounts.reduce((sum, dailyCount) => sum + dailyCount, total), 0)
    if (count === expected && count === await em.count(SalesOrder, { ...window, orderNumber: { $like: 'DEMO-REVENUE-%' } })) return 0
    throw new Error('[internal] Demo dates contain other orders. Select an empty demo organization.')
  }

  let created = 0
  for (const week of weeks) {
    let basketIndex = 0
    for (const [offset, dailyCount] of week.dailyCounts.entries()) {
      const day = week.firstDay + offset
      for (let sequence = 1; sequence <= dailyCount; sequence++) {
        const placedAt = new Date(Date.UTC(2025, 8, day, 8 + sequence * 2, (day * 13 + sequence * 7) % 60))
        const [productName, price] = week.basket[basketIndex % week.basket.length]
        basketIndex++
        const amount = price.toFixed(2)
        const orderNumber = `DEMO-REVENUE-${placedAt.toISOString().slice(0, 10)}-${sequence}`
        const order = em.create(SalesOrder, {
          ...scope, orderNumber, placedAt, currencyCode, status: 'confirmed',
          subtotalNetAmount: amount, subtotalGrossAmount: amount,
          grandTotalNetAmount: amount, grandTotalGrossAmount: amount,
          discountTotalAmount: '0', taxTotalAmount: '0', shippingNetAmount: '0', shippingGrossAmount: '0',
          surchargeTotalAmount: '0', paidTotalAmount: '0', refundedTotalAmount: '0',
          outstandingAmount: amount, lineItemCount: 1, createdAt: placedAt, updatedAt: placedAt,
        })
        const line = em.create(SalesOrderLine, {
          ...scope, order, lineNumber: 1, name: productName, quantity: '1', normalizedQuantity: '1',
          currencyCode, unitPriceNet: amount, unitPriceGross: amount,
          kind: 'product', reservedQuantity: '0', fulfilledQuantity: '0', invoicedQuantity: '0',
          returnedQuantity: '0', discountAmount: '0', discountPercent: '0', taxRate: '0', taxAmount: '0',
          totalNetAmount: amount, totalGrossAmount: amount, createdAt: placedAt, updatedAt: placedAt,
        })
        em.persist([order, line])
        created++
      }
    }
  }
  return created
}
