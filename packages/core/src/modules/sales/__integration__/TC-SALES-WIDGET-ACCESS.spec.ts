import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

const widgetCases = [
  { document: 'orders', visibleWidget: 'sales.dashboard.newOrders', hiddenWidget: 'sales.dashboard.newQuotes', deniedDocument: 'quotes' },
  { document: 'quotes', visibleWidget: 'sales.dashboard.newQuotes', hiddenWidget: 'sales.dashboard.newOrders', deniedDocument: 'orders' },
] as const

for (const { document, visibleWidget, hiddenWidget, deniedDocument } of widgetCases) {
  test(`TC-SALES-WIDGET-ACCESS: sales ${document} permission grants only the corresponding widget`, async ({ request }) => {
    const actor = await createMinimalRoleUser(request, {
      label: `sales-widget-${document}`,
      features: ['dashboards.view', 'sales.widgets.new-orders', 'sales.widgets.new-quotes', `sales.${document}.view`],
    })

    try {
      const options = { token: actor.token }
      const permitted = await apiRequest(request, 'GET', `/api/sales/dashboard/widgets/new-${document}`, options)
      expect(permitted.status()).toBe(200)
      const permittedBody = await readJsonSafe<{ items: unknown[] }>(permitted)
      expect(Array.isArray(permittedBody?.items)).toBe(true)

      const denied = await apiRequest(request, 'GET', `/api/sales/dashboard/widgets/new-${deniedDocument}`, options)
      expect(denied.status()).toBe(403)

      const dashboard = await apiRequest(request, 'GET', '/api/dashboards/layout', options)
      expect(dashboard.status()).toBe(200)
      const layout = await readJsonSafe<{ allowedWidgetIds: string[] }>(dashboard)
      expect(layout?.allowedWidgetIds).toContain(visibleWidget)
      expect(layout?.allowedWidgetIds).not.toContain(hiddenWidget)
    } finally {
      await actor.cleanup()
    }
  })
}
