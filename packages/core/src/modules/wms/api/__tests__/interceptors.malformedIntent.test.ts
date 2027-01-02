import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import interceptors from '../interceptors'
import {
  WMS_CATALOG_PROFILE_HEADER,
  encodeCatalogInventoryProfileIntent,
} from '../../lib/catalogInventoryProfileIntent'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string) => key,
  }),
}))

const [productInterceptor, variantInterceptor] = interceptors

function contextWithFeatures(): InterceptorContext {
  const userHasAllFeatures = jest.fn(async () => true)
  const container = createContainer().register('rbacService', asValue({ userHasAllFeatures }))
  return {
    userId: 'catalog-user',
    tenantId: 'tenant',
    organizationId: 'selected-organization',
    em: {} as EntityManager,
    container,
  }
}

function requestWithHeader(header: string): InterceptorRequest {
  return {
    method: 'POST',
    url: '/api/catalog/products',
    body: { title: 'Valid product' },
    headers: { [WMS_CATALOG_PROFILE_HEADER]: header },
  }
}

const malformedHeaders = [
  { label: 'broken percent-encoding', header: '%E0%A4%A' },
  { label: 'text that is not JSON', header: encodeURIComponent('not json') },
  { label: 'JSON that does not match the intent schema', header: encodeURIComponent(JSON.stringify({ sourceEntityId: 123, manageInventory: false })) },
]

describe('wms catalog inventory-profile interceptors with a malformed intent header', () => {
  it.each(
    malformedHeaders.flatMap(({ label, header }) => [
      { label, header, name: 'product', interceptor: productInterceptor },
      { label, header, name: 'variant', interceptor: variantInterceptor },
    ]),
  )('$name interceptor answers 400 for $label', async ({ header, interceptor }) => {
    const result = await interceptor.before!(requestWithHeader(header), contextWithFeatures())

    expect(result).toEqual({
      ok: false,
      statusCode: 400,
      message: 'wms.widgets.catalog.inventoryProfile.errors.invalidIntent',
      code: 'invalid_inventory_profile_intent',
    })
  })

  it.each([
    { name: 'product', interceptor: productInterceptor, entityId: E.catalog.catalog_product },
    { name: 'variant', interceptor: variantInterceptor, entityId: E.catalog.catalog_product_variant },
  ])('$name interceptor answers 400 with the rule message when a managed intent has no default UOM', async ({ interceptor, entityId }) => {
    const header = encodeCatalogInventoryProfileIntent({
      sourceEntityId: entityId,
      manageInventory: true,
      defaultStrategy: 'fifo',
    })

    const result = await interceptor.before!(requestWithHeader(header), contextWithFeatures())

    expect(result).toEqual({
      ok: false,
      statusCode: 400,
      message: 'wms.widgets.catalog.inventoryProfile.errors.defaultUomRequired',
      code: 'invalid_inventory_profile_intent',
    })
  })

  it.each([
    { name: 'product', interceptor: productInterceptor, entityId: E.catalog.catalog_product },
    { name: 'variant', interceptor: variantInterceptor, entityId: E.catalog.catalog_product_variant },
  ])('$name interceptor answers 400 with the length message when the form sends a default UOM over 32 characters', async ({ interceptor, entityId }) => {
    const header = encodeCatalogInventoryProfileIntent({
      sourceEntityId: entityId,
      manageInventory: true,
      defaultUom: 'u'.repeat(33),
      defaultStrategy: 'fifo',
    })

    const result = await interceptor.before!(requestWithHeader(header), contextWithFeatures())

    expect(result).toEqual({
      ok: false,
      statusCode: 400,
      message: 'wms.widgets.catalog.inventoryProfile.errors.defaultUomTooLong',
      code: 'invalid_inventory_profile_intent',
    })
  })

  it('lets a whitespace-only header through as no intent', async () => {
    const result = await productInterceptor.before!(requestWithHeader('   '), contextWithFeatures())

    expect(result).toEqual({ ok: true })
  })
})
