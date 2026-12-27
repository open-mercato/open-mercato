import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityByBody } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['dashboards', 'perspectives', 'auth', 'directory', 'catalog', 'customers'],
}

test('watched orders share an assigned CRM task only within one customer', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const stamp = randomUUID()
  const companies: string[] = []
  const orders: string[] = []
  const taskId = randomUUID()
  try {
    for (const suffix of ['A', 'B']) {
      companies.push(await createCompanyFixture(request, token, `Watch ${stamp} ${suffix}`))
    }
    for (const customerEntityId of [companies[0], companies[0], companies[1]]) {
      const created = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { customerEntityId, currencyCode: 'USD', lines: [{ name: stamp, currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 10 }] },
      })
      expect(created.status(), await created.text()).toBe(201)
      orders.push((await created.json()).id)
    }
    const endpoint = '/api/sales/order-follow-ups'
    const payload = { id: taskId, title: `Check shipments ${stamp}`, ownerUserId: getTokenScope(token).userId, dueDate: '2027-01-15', timezone: 'Europe/Warsaw' }
    const mixed = await apiRequest(request, 'POST', endpoint, { token, data: { ...payload, orderIds: [orders[0], orders[2]] } })
    expect(mixed.status(), await mixed.text()).toBe(400)
    const invalidOwner = await apiRequest(request, 'POST', endpoint, { token, data: { ...payload, ownerUserId: randomUUID(), orderIds: [orders[0]] } })
    expect(invalidOwner.status(), await invalidOwner.text()).toBe(400)
    const created = await apiRequest(request, 'POST', endpoint, { token, data: { ...payload, orderIds: orders.slice(0, 2) } })
    expect(created.status(), await created.text()).toBe(201)
    const list = await apiRequest(request, 'GET', `${endpoint}?orderIds=${orders.join(',')}`, { token })
    expect(list.status(), await list.text()).toBe(200)
    const { assignments } = await list.json() as { assignments: Array<{ orderId: string; taskId: string; owner: string; dueDate: string }> }
    expect(assignments.map(item => item.orderId).sort()).toEqual(orders.slice(0, 2).sort())
    expect(assignments.every(item => item.taskId === taskId && item.owner && item.dueDate)).toBe(true)
  } finally {
    await deleteEntityByBody(request, token, '/api/customers/interactions', taskId)
    for (const orderId of orders) await deleteEntityByBody(request, token, '/api/sales/orders', orderId)
    for (const id of companies) await deleteEntityByBody(request, token, '/api/customers/companies', id)
  }
})
