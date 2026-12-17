import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures'

type JsonRecord = Record<string, unknown>
type Kind = 'orders' | 'quotes'

async function postDocument(request: APIRequestContext, token: string, kind: Kind, marker: string, extra: JsonRecord = {}) {
  const response = await apiRequest(request, 'POST', `/api/sales/${kind}`, {
    token,
    data: {
      currencyCode: 'USD',
      lines: [{ currencyCode: 'USD', quantity: 1, name: marker, unitPriceNet: 100, unitPriceGross: 100 }],
      ...extra,
    },
  })
  return { status: response.status(), body: await readJsonSafe<JsonRecord>(response) }
}

async function readDocument(request: APIRequestContext, token: string, kind: Kind, id: string): Promise<JsonRecord | null> {
  const response = await apiRequest(request, 'GET', `/api/sales/${kind}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<JsonRecord>(response)
  const items = Array.isArray(body?.items) ? (body.items as JsonRecord[]) : []
  return items.find((item) => item.id === id) ?? null
}

test.describe('TC-SALES-R5-SA4b: opt-in document creation key', () => {
  test('without creationKey, two orders with one externalReference are both created', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa4b-${randomUUID()}`
    const ids: string[] = []
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const created = await postDocument(request, token, 'orders', marker, { externalReference: marker })
        expect(created.status).toBe(201)
        expect(created.body).not.toHaveProperty('duplicate')
        ids.push(expectId(created.body?.id, 'order id'))
      }
      expect(new Set(ids).size).toBe(2)
    } finally {
      for (const id of ids) await deleteSalesEntityIfExists(request, token, '/api/sales/orders', id)
    }
  })

  test('a repeated creationKey returns the recorded order with duplicate: true and refuses the key for a quote', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa4b-${randomUUID()}`
    const creationKey = `checkout:${randomUUID()}:1`
    let orderId: string | null = null
    try {
      const first = await postDocument(request, token, 'orders', marker, { creationKey })
      expect(first.status).toBe(201)
      expect(first.body).not.toHaveProperty('duplicate')
      orderId = expectId(first.body?.id, 'order id')

      const replay = await postDocument(request, token, 'orders', `${marker}-replay`, { creationKey: `  ${creationKey} ` })
      expect(replay.status).toBe(201)
      expect(replay.body).toMatchObject({ id: orderId, duplicate: true })
      expect((await readDocument(request, token, 'orders', orderId))?.id).toBe(orderId)

      const otherKind = await postDocument(request, token, 'quotes', marker, { creationKey })
      expect(otherKind.status).toBe(409)
      expect(otherKind.body).toMatchObject({ code: 'document_creation_key_conflict' })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    }
  })

  test('a repeated creationKey returns the recorded quote, and PUT with creationKey leaves the key unchanged', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa4b-${randomUUID()}`
    const creationKey = `checkout:${randomUUID()}:1`
    let quoteId: string | null = null
    try {
      const first = await postDocument(request, token, 'quotes', marker, { creationKey })
      expect(first.status).toBe(201)
      quoteId = expectId(first.body?.id, 'quote id')

      const update = await apiRequest(request, 'PUT', '/api/sales/quotes', {
        token,
        data: { id: quoteId, comments: `${marker}-edited`, creationKey: `checkout:${randomUUID()}:1` },
      })
      expect(update.status(), 'update quote').toBe(200)

      const replay = await postDocument(request, token, 'quotes', marker, { creationKey })
      expect(replay.status).toBe(201)
      expect(replay.body).toMatchObject({ id: quoteId, duplicate: true })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    }
  })

  test('the key of a deleted order is never reused: a create with it answers 409', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa4b-${randomUUID()}`
    const creationKey = `checkout:${randomUUID()}:1`
    let orderId: string | null = null
    let strayId: string | null = null
    try {
      const first = await postDocument(request, token, 'orders', marker, { creationKey })
      expect(first.status).toBe(201)
      orderId = expectId(first.body?.id, 'order id')

      const removal = await apiRequest(request, 'DELETE', `/api/sales/orders?id=${encodeURIComponent(orderId)}`, { token })
      expect(removal.status(), 'delete order').toBe(200)
      expect(await readDocument(request, token, 'orders', orderId)).toBeNull()
      orderId = null

      const retry = await postDocument(request, token, 'orders', marker, { creationKey })
      if (retry.status === 201) strayId = typeof retry.body?.id === 'string' ? retry.body.id : null
      expect(retry.status).toBe(409)
      expect(retry.body).toMatchObject({ code: 'document_creation_key_retired' })
    } finally {
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
      await deleteSalesEntityIfExists(request, token, '/api/sales/orders', strayId)
    }
  })

  test('creationKey null means no key and a blank key is rejected', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `qa-sa4b-${randomUUID()}`
    const ids: string[] = []
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const created = await postDocument(request, token, 'quotes', marker, { creationKey: null })
        expect(created.status).toBe(201)
        expect(created.body).not.toHaveProperty('duplicate')
        ids.push(expectId(created.body?.id, 'quote id'))
      }
      expect(new Set(ids).size).toBe(2)
      const blank = await postDocument(request, token, 'quotes', marker, { creationKey: '   ' })
      if (blank.status === 201 && typeof blank.body?.id === 'string') ids.push(blank.body.id)
      expect(blank.status).toBe(400)
    } finally {
      for (const id of ids) await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', id)
    }
  })
})
