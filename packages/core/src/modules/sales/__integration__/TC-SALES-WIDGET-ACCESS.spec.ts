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

test('TC-SALES-WIDGET-ACCESS: an explicit organization uses its own document grants', async ({ request }, testInfo) => {
  const fixtureFrom = new Date().toISOString()
  const superadminToken = await getAuthToken(request, 'superadmin')
  const homeFeatures = [...widgetGrants, 'sales.orders.view', 'sales.quotes.view']
  const actor = await createMultiOrgAdmin(request, { label: 'sales-widget-organizations', features: homeFeatures })
  let siblingRoleId: string | null = null
  let visibilityRoleId: string | null = null
  const documents: Array<{ kind: 'orders' | 'quotes'; id: string; organizationId: string }> = []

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
    visibilityRoleId = await createRoleFixture(request, superadminToken, {
      tenantId: actor.tenantId, name: `qa-sales-widget-visibility-${randomUUID()}`,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: visibilityRoleId, organizations: null, features: widgetGrants,
    })
    const assignment = await apiRequest(request, 'PUT', '/api/auth/users', {
      token: superadminToken,
      data: { id: actor.userId, roles: [actor.roleId, siblingRoleId, visibilityRoleId] },
    })
    expect(assignment.status()).toBe(200)

    const token = await getAuthToken(request, actor.email, actor.password)
    const options = { token, selectedOrgId: actor.homeOrgId }
    for (const organizationId of [actor.homeOrgId, siblingOrgId]) {
      for (const kind of ['orders', 'quotes'] as const) {
        const created = await apiRequestWithSelectedOrg(request, 'POST', `/api/sales/${kind}`, {
          token: superadminToken, selectedOrgId: organizationId,
          data: {
            currencyCode: 'USD',
            lines: [{ currencyCode: 'USD', quantity: 1, name: `Scope ${randomUUID()}`, unitPriceNet: 0, unitPriceGross: 0 }],
          },
        })
        expect(created.ok(), `Create ${kind}: ${created.status()}`).toBe(true)
        const body = await readJsonSafe<{ id: string }>(created)
        documents.push({ kind, id: expectId(body?.id, 'Created sales document'), organizationId })
      }
    }
    const allOptions = { token, selectedOrgId: '__all__' }
    const fixtureTo = new Date(Date.now() + 60_000).toISOString()
    const widgetQuery = new URLSearchParams({
      limit: '20',
      datePeriod: 'custom',
      customFrom: fixtureFrom,
      customTo: fixtureTo,
    })
    const orders = `/api/sales/dashboard/widgets/new-orders?${widgetQuery.toString()}`
    const quotes = `/api/sales/dashboard/widgets/new-quotes?${widgetQuery.toString()}`
    const siblingScope = `&organizationId=${encodeURIComponent(siblingOrgId)}`
    const widgetResponses: Array<{ kind: string; body: unknown }> = []

    expect((await apiRequestWithSelectedOrg(request, 'GET', orders, options)).status()).toBe(200)
    expect((await apiRequestWithSelectedOrg(request, 'GET', `${orders}${siblingScope}`, options)).status()).toBe(403)
    expect((await apiRequestWithSelectedOrg(request, 'GET', `${quotes}${siblingScope}`, options)).status()).toBe(200)

    for (const [kind, path] of [['orders', orders], ['quotes', quotes]] as const) {
      const response = await apiRequestWithSelectedOrg(request, 'GET', path, allOptions)
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ id: string }>; dateRange: { from: string; to: string } }>(response)
      expect(body?.dateRange).toEqual({ from: fixtureFrom, to: fixtureTo })
      widgetResponses.push({ kind, body })
      const ids = body?.items.map((item) => item.id) ?? []
      for (const document of documents.filter((candidate) => candidate.kind === kind)) {
        if (kind === 'quotes' || document.organizationId === actor.homeOrgId) expect(ids).toContain(document.id)
        else expect(ids).not.toContain(document.id)
      }
    }
    expect((await apiRequestWithSelectedOrg(request, 'GET', `${orders}${siblingScope}`, allOptions)).status()).toBe(403)
    await testInfo.attach('role-matrix-boundary', {
      contentType: 'application/json',
      body: JSON.stringify({ fixtureFrom, fixtureTo, documents, widgetResponses }, null, 2),
    })

  } finally {
    for (const document of documents.reverse()) {
      const removed = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/${document.kind}?id=${document.id}`, {
        token: superadminToken, selectedOrgId: document.organizationId,
      })
      expect([200, 404]).toContain(removed.status())
    }
    await actor.cleanup()
    await deleteRoleIfExists(request, superadminToken, siblingRoleId)
    await deleteRoleIfExists(request, superadminToken, visibilityRoleId)
  }
})
