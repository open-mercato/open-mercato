import { expect, test } from '@playwright/test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { mergeInjectionEventParticipants } from '@open-mercato/ui/backend/injection/injectionEventParticipants'
import { useInjectionSpotEvents } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { isConfigurableProductType } from '../components/products/productForm'
import { productCreateSchema, productUpdateSchema } from '../data/validators'
import { extensionPoints } from '../extension-points'
import widget, { mapKind } from './productKindPreset'

function productFormEvents() {
  const spot = extensionPoints.hosts.productForm.spotId
  const participants = mergeInjectionEventParticipants([], [{ ...widget, key: 'kind', moduleId: 'shop' }])
  let dispatch: ReturnType<typeof useInjectionSpotEvents>['triggerEvent'] | undefined
  function Host() {
    dispatch = useInjectionSpotEvents(spot, participants).triggerEvent
    return null
  }
  renderToStaticMarkup(createElement(Host))
  if (!dispatch) throw new Error('[internal] Missing product form dispatcher')
  return dispatch
}

test('product presets change native variant behavior on create and edit', async () => {
  const dispatch = productFormEvents()
  const scope = { tenantId: randomUUID(), organizationId: randomUUID(), id: randomUUID(), title: 'Preset' }
  for (const [kind, productType, hasVariants] of [
    ['subscription', 'configurable', true],
    ['gift_card', 'simple', false],
  ] as const) {
    const result = await dispatch('onFieldChange', {}, {}, { fieldId: 'shop.kind', fieldValue: kind })
    expect(result.fieldChange?.sideEffects).toEqual({ productType, hasVariants })
    expect(result.ok).toBe(true)
    expect(mapKind(kind)).toEqual({ productType, isConfigurable: isConfigurableProductType(productType) })
    for (const schema of [productCreateSchema, productUpdateSchema]) {
      expect(schema.parse({ ...scope, ...mapKind(kind) })).toMatchObject({ productType, isConfigurable: hasVariants })
      expect(schema.safeParse({ ...scope, productType: kind }).success).toBe(false)
    }
  }
  for (const fieldId of ['productType', 'hasVariants']) {
    const override = await dispatch('onFieldChange', { 'shop.kind': 'subscription' }, {}, { fieldId })
    expect(override.fieldChange?.sideEffects).toEqual({ 'shop.kind': '' })
  }
  const unknown = await dispatch('onFieldChange', {}, {}, { fieldId: 'shop.kind', fieldValue: 'unknown' })
  expect(unknown.fieldChange?.sideEffects).toBeUndefined()
  expect(mapKind('unknown')).toBeUndefined()
})

test('mapped product behavior survives API create and update', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const path = '/api/catalog/products'
  let productId: string | null = null
  async function readProduct() {
    const response = await apiRequest(request, 'GET', path + '?id=' + productId, { token })
    expect(response.status()).toBe(200)
    const body = await response.json() as { items: Array<{ id: string; updated_at: string }> }
    expect(body.items[0]?.id).toBe(productId)
    return body.items[0]
  }
  try {
    const created = await apiRequest(request, 'POST', path, {
      token, data: { title: 'Preset ' + randomUUID(), ...mapKind('gift_card') },
    })
    expect(created.status()).toBe(201)
    productId = (await created.json() as { id: string }).id
    const initial = await readProduct()
    expect(initial).toMatchObject({ product_type: 'simple', is_configurable: false })
    expect(initial.updated_at).toBeTruthy()
    const updated = await apiRequest(request, 'PUT', path, {
      token, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: initial.updated_at },
      data: { id: productId, ...mapKind('subscription') },
    })
    expect(updated.status()).toBe(200)
    expect(await readProduct()).toMatchObject({ product_type: 'configurable', is_configurable: true })
  } finally {
    await deleteCatalogProductIfExists(request, token, productId)
  }
})
