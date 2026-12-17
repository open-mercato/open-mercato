import { expect } from '@playwright/test'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv'
import { managerFeatures, test } from './helpers/response-boundary'
import type { WebhookTestDeliveryResponse } from './helpers/fixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

for (const surface of [
  { endpoints: '/api/webhooks', deliveries: '/api/webhooks/deliveries' },
  { endpoints: '/api/webhooks/webhooks', deliveries: '/api/webhooks/webhook-deliveries' },
]) {
  test(`TC-WEBHOOK-021: ${surface.endpoints} refuses foreign-tenant and empty-organization reads and actions`, async ({ request, boundary }) => {
    test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The local receiver requires private URLs')
    const home = await boundary.organization()
    const foreign = await boundary.organization(true)
    const owner = await boundary.actor(home, [...managerFeatures, 'webhooks.secrets'])
    const manager = await boundary.actor(home, managerFeatures)
    const viewer = await boundary.actor(home, ['webhooks.view'])
    const denied = await boundary.actor(home, managerFeatures, [])
    const foreignOwner = await boundary.actor(foreign, [...managerFeatures, 'webhooks.secrets'])
    const ownEndpoint = await boundary.endpoint(owner)
    const foreignEndpoint = await boundary.endpoint(foreignOwner)
    const call = (token: string, method: string, path: string, data?: unknown) => (
      apiRequestWithSelectedOrg(request, method, path, { token, selectedOrgId: '__all__', data })
    )

    const deliveryIds: string[] = []
    for (const [actor, endpoint] of [[owner, ownEndpoint], [foreignOwner, foreignEndpoint]] as const) {
      const sent = await call(actor.token, 'POST', `${surface.endpoints}/${endpoint.id}/test`, { payload: { synthetic: true } })
      expect(sent.status()).toBe(200)
      const body = await readJsonSafe<WebhookTestDeliveryResponse>(sent)
      expect(body?.delivery).toMatchObject({
        webhookId: endpoint.id, status: 'expired', targetUrl: endpoint.url,
        responseBody: boundary.responseBody,
        responseHeaders: { 'x-response-fixture': boundary.responseTrace },
      })
      if (!body?.delivery.id) throw new Error('[internal] Test delivery ID missing')
      deliveryIds.push(body.delivery.id)
    }
    const [ownDeliveryId, foreignDeliveryId] = deliveryIds
    expect(boundary.received).toHaveLength(2)

    const visible = await call(viewer.token, 'GET', `${surface.endpoints}/${ownEndpoint.id}`)
    expect(visible.status()).toBe(200)
    expect(await readJsonSafe(visible)).toMatchObject({
      id: ownEndpoint.id, url: 'about:blank', strategyConfig: null,
      customHeaders: { Authorization: '••••••••' },
    })

    for (const [actor, endpoint, deliveryId, expectedStatus] of [
      [manager, foreignEndpoint, foreignDeliveryId, 404],
      [denied, ownEndpoint, ownDeliveryId, 403],
    ] as const) {
      for (const [method, path, data] of [
        ['GET', `${surface.endpoints}/${endpoint.id}`, undefined],
        ['PUT', `${surface.endpoints}/${endpoint.id}`, { description: 'Must not persist' }],
        ['POST', `${surface.endpoints}/${endpoint.id}/test`, {}],
        ['GET', `${surface.deliveries}/${deliveryId}`, undefined],
        ['POST', `${surface.deliveries}/${deliveryId}/retry`, {}],
      ] as const) {
        const response = await call(actor.token, method, path, data)
        expect(response.status(), `${method} ${path}`).toBe(expectedStatus)
        const body = await response.text()
        const denial = JSON.parse(body) as Record<string, unknown>
        expect(denial).toMatchObject({ error: expect.any(String) })
        expect(Object.keys(denial).every((key) => key === 'error' || key === 'requiredFeatures')).toBe(true)
        expect(body).not.toContain(endpoint.url)
        expect(body).not.toContain(boundary.responseTrace)
      }
    }
    expect(boundary.received).toHaveLength(2)

    const ownList = await call(manager.token, 'GET', `${surface.endpoints}?search=${encodeURIComponent(ownEndpoint.name.replace(/ \d+$/, ''))}`)
    expect(ownList.status()).toBe(200)
    expect(await readJsonSafe(ownList)).toMatchObject({ items: [expect.objectContaining({ id: ownEndpoint.id, url: 'about:blank' })] })
    const foreignList = await call(manager.token, 'GET', `${surface.deliveries}?webhookId=${foreignEndpoint.id}`)
    expect(foreignList.status()).toBe(200)
    expect(await readJsonSafe(foreignList)).toMatchObject({ items: [], total: 0 })
    const deniedList = await call(denied.token, 'GET', surface.endpoints)
    expect(deniedList.status()).toBe(403)

    const restrictedDelivery = await call(manager.token, 'GET', `${surface.deliveries}/${ownDeliveryId}`)
    expect(restrictedDelivery.status()).toBe(200)
    expect(await readJsonSafe(restrictedDelivery)).toMatchObject({
      targetUrl: 'about:blank', responseBody: null, responseHeaders: null, errorMessage: null,
    })
    const baseline = await boundary.detail(foreignOwner, foreignEndpoint)
    expect(baseline.description).toBe('Synthetic boundary fixture')
    const sent = await call(manager.token, 'POST', `${surface.endpoints}/${ownEndpoint.id}/test`, { payload: { synthetic: true } })
    expect(sent.status()).toBe(200)
    expect(await readJsonSafe(sent)).toMatchObject({
      delivery: { targetUrl: 'about:blank', responseBody: null, responseHeaders: null, errorMessage: null },
    })
    const retried = await call(manager.token, 'POST', `${surface.deliveries}/${ownDeliveryId}/retry`, {})
    expect(retried.status()).toBe(200)
    expect(await readJsonSafe(retried)).toMatchObject({
      delivery: { id: ownDeliveryId, targetUrl: 'about:blank', responseBody: null, responseHeaders: null, errorMessage: null },
    })
    await expect.poll(async () => {
      const result = await call(owner.token, 'GET', `${surface.deliveries}/${ownDeliveryId}`)
      return (await readJsonSafe<{ status: string }>(result))?.status
    }).toBe('delivered')
    expect(boundary.received).toHaveLength(4)
    expect(await boundary.detail(foreignOwner, foreignEndpoint)).toEqual(baseline)
  })
}

test('TC-WEBHOOK-021: the browser accepts an owned record and refuses a foreign-tenant UUID', async ({ page, boundary }) => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The local receiver requires private URLs')
  const home = await boundary.organization()
  const foreign = await boundary.organization(true)
  const manager = await boundary.actor(home, managerFeatures)
  const foreignOwner = await boundary.actor(foreign, [...managerFeatures, 'webhooks.secrets'])
  const owned = await boundary.endpoint(manager)
  const inaccessible = await boundary.endpoint(foreignOwner)
  await boundary.authenticate(page, manager)
  await page.goto(`/backend/webhooks/${owned.id}`)
  await expect(page.getByRole('heading', { name: owned.name, exact: true })).toBeVisible()
  await page.goto(`/backend/webhooks/${inaccessible.id}`)
  await expect(page.getByText('Webhook not found.', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: inaccessible.name, exact: true })).toHaveCount(0)
  await expect(page.getByText(inaccessible.url, { exact: true })).toHaveCount(0)
  expect(boundary.received).toEqual([])
})
