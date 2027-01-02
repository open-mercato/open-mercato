import { expect, test as base, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { getCustomFieldValue } from '@open-mercato/core/helpers/integration/crudFormFields'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { undoOk, undoTestsDisabled } from '@open-mercato/core/helpers/integration/undoHarness'
import type { CatalogPriceBatchRequest, CatalogPriceBatchResponse, CatalogPriceBatchResult } from '../lib/priceBatchProtocol'
import { createPriceKindFixture, fetchPriceHistory, PRICE_KINDS_PATH, PRICES_PATH, PRODUCTS_PATH, uniqueStamp } from './omnibusHelpers'

export const integrationMeta = { dependsOnModules: ['catalog', 'entities', 'audit_logs'] }

const BATCH_PATH = `${PRICES_PATH}/batch`
const DEFINITIONS_PATH = '/api/entities/definitions'
const PRICE_ENTITY_ID = 'catalog:catalog_product_price'

type RequestScope = { token: string; headers?: Record<string, string> }
type PriceRow = Record<string, unknown> & {
  id: string
  updated_at?: string
  updatedAt?: string
  unit_price_gross: string
}
type PriceFixture = {
  token: string
  stamp: string
  input: { productId: string; priceKindId: string; currencyCode: string; taxRate: number; unitPriceGross: string }
}

const test = base.extend<{ priceFixture: PriceFixture }>({
  priceFixture: async ({ request }, provideFixture) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = uniqueStamp()
    let productId: string | null = null
    let priceKindId: string | null = null
    try {
      productId = await createProductFixture(request, token, { title: `Batch prices ${stamp}`, sku: `QA-BATCH-${stamp}` })
      priceKindId = await createPriceKindFixture(request, token, { stamp, suffix: 'batch' })
      await provideFixture({
        token,
        stamp,
        input: { productId, priceKindId, currencyCode: 'EUR', taxRate: 0, unitPriceGross: '10' },
      })
    } finally {
      await deleteCatalogProductIfExists(request, token, productId)
      await deleteGeneralEntityIfExists(request, token, PRICE_KINDS_PATH, priceKindId)
    }
  },
})

async function createRow(request: APIRequestContext, path: string, scope: RequestScope, data: Record<string, unknown>) {
  const response = await apiRequest(request, 'POST', path, { ...scope, data, retryTransport: false })
  expect(response.status(), `POST ${path}: ${await response.text()}`).toBe(201)
  return expectId((await readJsonSafe<{ id?: string }>(response))?.id, `${path} returned id`)
}

async function listPrices(request: APIRequestContext, scope: RequestScope, productId: string): Promise<PriceRow[]> {
  const query = new URLSearchParams({ productId, pageSize: '50' })
  const response = await apiRequest(request, 'GET', `${PRICES_PATH}?${query}`, scope)
  expect(response.status(), `GET ${PRICES_PATH}: ${await response.text()}`).toBe(200)
  const body = await readJsonSafe<{ items: PriceRow[] }>(response)
  expect(body?.items).toBeInstanceOf(Array)
  return body!.items
}

function priceById(rows: PriceRow[], id: string): PriceRow {
  const row = rows.find((item) => item.id === id)
  expect(row, `price ${id} should exist`).toBeDefined()
  return row!
}

function priceVersion(row: PriceRow): string {
  const value = row.updatedAt ?? row.updated_at
  expect(typeof value, `price ${row.id} should expose its version`).toBe('string')
  return new Date(value!).toISOString()
}

async function postBatch(request: APIRequestContext, scope: RequestScope, data: CatalogPriceBatchRequest) {
  const response = await apiRequest(request, 'POST', BATCH_PATH, { ...scope, data, retryTransport: false })
  expect(response.status(), `POST ${BATCH_PATH}: ${await response.text()}`).toBe(200)
  const body = await readJsonSafe<CatalogPriceBatchResponse>(response)
  expect(body?.results).toBeInstanceOf(Array)
  return body!.results
}

function successfulRow(result: CatalogPriceBatchResult | undefined) {
  expect(result?.ok, JSON.stringify(result)).toBe(true)
  if (result?.ok !== true) throw new Error('[internal] Expected a successful batch price result')
  return result
}

test.describe('TC-CAT-8069: batch price mutations', () => {
  test('applies independent rows in request order and records history only for successful writes', async ({
    request, priceFixture: { token, input },
  }) => {
    const scope = { token }
    const staleId = await createRow(request, PRICES_PATH, scope, { ...input, startsAt: '2026-01-01T00:00:00.000Z' })
    const updatedId = await createRow(request, PRICES_PATH, scope, { ...input, startsAt: '2026-01-02T00:00:00.000Z' })
    const removedId = await createRow(request, PRICES_PATH, scope, { ...input, startsAt: '2026-01-03T00:00:00.000Z' })
    const initial = await listPrices(request, scope, input.productId)
    const staleVersion = priceVersion(priceById(initial, staleId))
    const updatedVersion = priceVersion(priceById(initial, updatedId))
    const removedVersion = priceVersion(priceById(initial, removedId))

    const intervening = await apiRequest(request, 'PUT', PRICES_PATH, {
      token,
      data: { id: staleId, unitPriceGross: '12' },
    })
    expect(intervening.status(), await intervening.text()).toBe(200)
    const newerPrice = priceById(await listPrices(request, scope, input.productId), staleId)
    const currentVersion = priceVersion(newerPrice)
    expect(currentVersion).not.toBe(staleVersion)

    const invalidEnvelope = await apiRequest(request, 'POST', BATCH_PATH, {
      token,
      data: {
        upserts: [{ id: updatedId, expectedUpdatedAt: updatedVersion, unitPriceGross: '99' }],
        deletes: [{ id: updatedId, expectedUpdatedAt: updatedVersion }],
      },
    })
    expect(invalidEnvelope.status()).toBe(400)

    const results = await postBatch(request, scope, {
      upserts: [
        { id: staleId, expectedUpdatedAt: staleVersion, unitPriceGross: '90' },
        { ...input, startsAt: '2026-01-04T00:00:00.000Z', unitPriceGross: '25.125' },
        { currencyCode: 'EUR' },
        { id: updatedId, expectedUpdatedAt: updatedVersion, unitPriceGross: '17' },
      ],
      deletes: [{ id: removedId, expectedUpdatedAt: removedVersion }],
    })
    expect(results).toMatchObject([
      {
        index: 0, action: 'update', id: staleId, ok: false, status: 409,
        code: 'optimistic_lock_conflict', currentUpdatedAt: currentVersion, expectedUpdatedAt: staleVersion,
      },
      { index: 1, action: 'create', ok: true, id: expect.any(String), updatedAt: expect.any(String) },
      { index: 2, action: 'create', ok: false, status: 400 },
      { index: 3, action: 'update', id: updatedId, ok: true, updatedAt: expect.any(String) },
      { index: 0, action: 'delete', id: removedId, ok: true },
    ])

    const created = successfulRow(results[1])
    const updated = successfulRow(results[3])
    const persisted = await listPrices(request, scope, input.productId)
    expect(persisted.map(({ id }) => id).sort()).toEqual([created.id, staleId, updatedId].sort())
    expect(priceById(persisted, staleId)).toEqual(newerPrice)
    expect(Number(priceById(persisted, created.id).unit_price_gross)).toBe(25.125)
    expect(Number(priceById(persisted, updatedId).unit_price_gross)).toBe(17)
    expect(created.updatedAt).toBe(priceVersion(priceById(persisted, created.id)))
    expect(updated.updatedAt).toBe(priceVersion(priceById(persisted, updatedId)))
    expect(updated.updatedAt).not.toBe(updatedVersion)

    const history = await fetchPriceHistory(request, token, { productId: input.productId, includeTotal: 'true' })
    expect(history.status).toBe(200)
    expect(history.body?.total).toBe(7)
    const changesFor = (id: string) => history.body?.items
      .filter((entry) => entry.priceId === id)
      .map((entry) => entry.changeType)
    expect(changesFor(created.id)).toEqual(['create'])
    expect(changesFor(updatedId)).toEqual(['update', 'create'])
    expect(changesFor(staleId)).toEqual(['update', 'create'])
    expect(changesFor(removedId)).toEqual(['delete', 'create'])
  })

  test('allows one of two concurrent updates using the same price version', async ({
    request, priceFixture: { token, input },
  }) => {
    const scope = { token }
    const id = await createRow(request, PRICES_PATH, scope, input)
    const original = priceVersion(priceById(await listPrices(request, scope, input.productId), id))
    const attempts = await Promise.all(['31', '32'].map(async (unitPriceGross) => {
      const [result] = await postBatch(request, scope, {
        upserts: [{ id, expectedUpdatedAt: original, unitPriceGross }],
      })
      return { result, unitPriceGross }
    }))
    const matchingPrice = priceById(await listPrices(request, scope, input.productId), id)
    const winner = attempts.find(({ result }) => result.ok)
    const loser = attempts.find(({ result }) => !result.ok)

    expect(winner?.result).toMatchObject({ ok: true, id, updatedAt: priceVersion(matchingPrice) })
    expect(loser?.result).toMatchObject({
      ok: false, id, status: 409, code: 'optimistic_lock_conflict',
      expectedUpdatedAt: original, currentUpdatedAt: priceVersion(matchingPrice),
    })
    expect(Number(matchingPrice.unit_price_gross)).toBe(Number(winner?.unitPriceGross))
  })

  test('sets, preserves and clears custom fields and offers the normal price undo', async ({
    request, priceFixture: { token, stamp, input },
  }) => {
    const key = `qa_batch_price_${stamp.replaceAll('-', '_')}`
    const scope = { token }
    const definition = { entityId: PRICE_ENTITY_ID, key }
    try {
      const response = await apiRequest(request, 'POST', DEFINITIONS_PATH, {
        token,
        data: { ...definition, kind: 'text', configJson: { label: `Price batch ${stamp}` } },
      })
      expect(response.status(), await response.text()).toBe(200)
      const [creation] = await postBatch(request, scope, { upserts: [{ ...input, [`cf_${key}`]: 'initial' }] })
      const created = successfulRow(creation)
      const readPrice = async () => priceById(await listPrices(request, scope, input.productId), created.id)
      expect(getCustomFieldValue(await readPrice(), key)).toBe('initial')

      const patchPrice = async (data: Record<string, unknown>, version: string | null) => {
        const [result] = await postBatch(request, scope, {
          upserts: [{ ...data, id: created.id, expectedUpdatedAt: expectId(version, 'price version') }],
        })
        return successfulRow(result)
      }
      const retained = await patchPrice({ unitPriceGross: '11' }, created.updatedAt)
      expect(getCustomFieldValue(await readPrice(), key)).toBe('initial')
      const updated = await patchPrice({ customFields: { [key]: 'changed' } }, retained.updatedAt)
      expect(getCustomFieldValue(await readPrice(), key)).toBe('changed')
      const cleared = await patchPrice({ customFields: {} }, updated.updatedAt)
      expect(getCustomFieldValue(await readPrice(), key) ?? null).toBeNull()

      if (!undoTestsDisabled()) {
        expect(cleared.operation?.commandId).toBe('catalog.prices.update')
        const undoToken = expectId(cleared.operation?.undoToken, 'price update should return an undo token')
        await undoOk(request, token, undoToken, 'batch price custom field clear')
        expect(getCustomFieldValue(await readPrice(), key)).toBe('changed')
      }
    } finally {
      await apiRequest(request, 'DELETE', DEFINITIONS_PATH, { token, data: definition })
    }
  })

  test('uses the selected organization for each row and leaves the other organization untouched', async ({
    request, priceFixture: { stamp, input },
  }) => {
    const actor = await createMultiOrgAdmin(request, {
      label: 'batch-price-8069',
      features: ['catalog.products.view', 'catalog.products.manage', 'catalog.pricing.view', 'catalog.pricing.manage'],
    })
    const home = { token: actor.token, headers: { Cookie: `om_selected_org=${actor.homeOrgId}` } }
    const selected = { token: actor.token, headers: actor.selectedOrgHeaders }
    let selectedProductId: string | null = null
    try {
      const homePriceId = await createRow(request, PRICES_PATH, home, input)
      const before = priceById(await listPrices(request, home, input.productId), homePriceId)
      selectedProductId = await createRow(request, PRODUCTS_PATH, selected, {
        title: `Batch price selected organization ${stamp}`,
        sku: `QA-BATCH-SELECTED-${stamp}`,
      })
      const results = await postBatch(request, selected, {
        upserts: [
          { id: homePriceId, expectedUpdatedAt: priceVersion(before), unitPriceGross: '99' },
          { ...input, productId: selectedProductId, unitPriceGross: '21' },
        ],
      })
      expect(results).toMatchObject([
        { index: 0, action: 'update', id: homePriceId, ok: false, status: 404 },
        { index: 1, action: 'create', ok: true, id: expect.any(String) },
      ])
      const selectedPrice = priceById(
        await listPrices(request, selected, selectedProductId),
        successfulRow(results[1]).id,
      )
      expect(Number(selectedPrice.unit_price_gross)).toBe(21)
      expect(priceById(await listPrices(request, home, input.productId), homePriceId)).toEqual(before)
    } finally {
      await deleteGeneralEntityIfExists(request, actor.token, PRODUCTS_PATH, selectedProductId, {
        headers: selected.headers,
      })
      await actor.cleanup()
    }
  })
})
