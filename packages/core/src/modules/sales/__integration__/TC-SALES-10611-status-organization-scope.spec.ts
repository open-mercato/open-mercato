import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createSalesOrderFixture, deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

export const integrationMeta = { dependsOnModules: ['sales'] }

const statusesPath = '/api/sales/order-statuses'

test('TC-SALES-10611: an order accepts only status entries from its own organization', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId } = getTokenContext(token)
  const stamp = randomUUID()
  const scopeHeaders = (orgId: string) => ({
    Cookie: `om_selected_org=${orgId}; om_selected_tenant=${tenantId}`,
  })
  let siblingId: string | null = null
  let orderId: string | null = null
  const createdStatuses: Array<{ id: string; orgId: string }> = []

  async function createStatus(orgId: string, label: string) {
    const response = await apiRequest(request, 'POST', statusesPath, {
      token,
      headers: scopeHeaders(orgId),
      data: { value: `qa_${stamp}_${label}`, label },
    })
    expect(response.status()).toBe(201)
    const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'Expected a status fixture ID')
    createdStatuses.push({ id, orgId })
    return id
  }

  try {
    siblingId = await createOrganizationFixture(request, token, { tenantId, name: `QA status scope ${stamp}` })
    const siblingStatus = await createStatus(siblingId, 'Sibling')
    const localStatus = await createStatus(organizationId, 'Local')
    orderId = await createSalesOrderFixture(request, token)

    const local = await apiRequest(request, 'PUT', '/api/sales/orders', {
      token, headers: scopeHeaders(organizationId), data: { id: orderId, statusEntryId: localStatus },
    })
    expect(local.ok()).toBe(true)
    const outsideOrganization = await apiRequest(request, 'PUT', '/api/sales/orders', {
      token, headers: scopeHeaders(organizationId), data: { id: orderId, statusEntryId: siblingStatus },
    })
    expect(outsideOrganization.status()).toBe(400)

    const readback = await apiRequest(request, 'GET', `/api/sales/orders?id=${orderId}`, {
      token, headers: scopeHeaders(organizationId),
    })
    expect(readback.ok()).toBe(true)
    const body = await readJsonSafe<{ items?: Array<{ statusEntryId?: string; status_entry_id?: string }> }>(readback)
    expect(body?.items?.[0]?.statusEntryId ?? body?.items?.[0]?.status_entry_id).toBe(localStatus)
  } finally {
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    for (const { id, orgId } of createdStatuses) {
      await apiRequest(request, 'DELETE', `${statusesPath}?id=${id}`, { token, headers: scopeHeaders(orgId) })
    }
    await deleteOrganizationIfExists(request, token, siblingId)
  }
})
