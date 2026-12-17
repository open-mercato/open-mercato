import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['dashboards', 'sales'] }

const widgetGrants = ['dashboards.view', 'sales.widgets.new-orders', 'sales.widgets.new-quotes']
const widgetCases = [
  { document: 'orders', visibleWidget: 'sales.dashboard.newOrders', hiddenWidget: 'sales.dashboard.newQuotes', deniedDocument: 'quotes' },
  { document: 'quotes', visibleWidget: 'sales.dashboard.newQuotes', hiddenWidget: 'sales.dashboard.newOrders', deniedDocument: 'orders' },
] as const

for (const { document, visibleWidget, hiddenWidget, deniedDocument } of widgetCases) {
  test(`TC-SALES-WIDGET-ACCESS: sales ${document} permission grants only the corresponding widget`, async ({ request }) => {
    const actor = await createMinimalRoleUser(request, {
      label: `sales-widget-${document}`,
      features: [...widgetGrants, `sales.${document}.view`],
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

test('TC-SALES-WIDGET-ACCESS: an explicit organization uses its own document grants', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const homeFeatures = [...widgetGrants, 'sales.orders.view', 'sales.quotes.view']
  const actor = await createMultiOrgAdmin(request, { label: 'sales-widget-organizations', features: homeFeatures })
  let siblingRoleId: string | null = null

  try {
    const siblingOrgId = expectId(actor.otherOrgId, 'Sibling organization')
    siblingRoleId = await createRoleFixture(request, superadminToken, {
      tenantId: actor.tenantId,
      name: `qa-sales-widget-sibling-${randomUUID()}`,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: siblingRoleId,
      organizations: [siblingOrgId],
      features: [...widgetGrants, 'sales.quotes.view'],
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: actor.roleId,
      organizations: [actor.homeOrgId],
      features: homeFeatures,
    })
    const assignment = await apiRequest(request, 'PUT', '/api/auth/users', {
      token: superadminToken,
      data: { id: actor.userId, roles: [actor.roleId, siblingRoleId] },
    })
    expect(assignment.status()).toBe(200)

    const token = await getAuthToken(request, actor.email, actor.password)
    const options = { token, selectedOrgId: actor.homeOrgId }
    const orders = '/api/sales/dashboard/widgets/new-orders'
    const quotes = '/api/sales/dashboard/widgets/new-quotes'
    const siblingScope = `?organizationId=${encodeURIComponent(siblingOrgId)}`

    expect((await apiRequestWithSelectedOrg(request, 'GET', orders, options)).status()).toBe(200)
    expect((await apiRequestWithSelectedOrg(request, 'GET', `${orders}${siblingScope}`, options)).status()).toBe(403)
    expect((await apiRequestWithSelectedOrg(request, 'GET', `${quotes}${siblingScope}`, options)).status()).toBe(200)
  } finally {
    await actor.cleanup()
    await deleteRoleIfExists(request, superadminToken, siblingRoleId)
  }
})
