import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { E } from '#generated/entities.ids.generated'
import interceptors from '../interceptors'
import {
  WMS_CATALOG_PROFILE_HEADER,
  encodeCatalogInventoryProfileIntent,
} from '../../lib/catalogInventoryProfileIntent'
import type { InterceptorContext, InterceptorRequest, InterceptorResponse } from '@open-mercato/shared/lib/crud/api-interceptor'
import { syncCatalogInventoryProfile } from '../../lib/catalogInventoryProfileSync'

const mockLoggerError = jest.fn()
jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: (...args: unknown[]) => mockLoggerError(...args),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
}))

jest.mock('../../lib/catalogInventoryProfileSync', () => ({
  ...jest.requireActual('../../lib/catalogInventoryProfileSync'),
  syncCatalogInventoryProfile: jest.fn(),
}))

const syncCatalogInventoryProfileMock = jest.mocked(syncCatalogInventoryProfile)

const [productInterceptor, variantInterceptor] = interceptors

function contextWithFeatures(allowed: boolean) {
  const userHasAllFeatures = jest.fn(async () => allowed)
  const container = createContainer().register('rbacService', asValue({ userHasAllFeatures }))
  const context: InterceptorContext = {
    userId: 'catalog-user',
    tenantId: 'tenant',
    organizationId: 'selected-organization',
    em: {} as EntityManager,
    container,
  }
  return { context, userHasAllFeatures }
}

function requestWithIntent(sourceEntityId: string): InterceptorRequest {
  return {
    method: 'POST',
    url: '/api/catalog/variants',
    body: {},
    headers: {
      [WMS_CATALOG_PROFILE_HEADER]: encodeCatalogInventoryProfileIntent({
        sourceEntityId,
        manageInventory: true,
        defaultUom: 'pcs',
        defaultStrategy: 'fifo',
      }),
    },
  }
}

describe('wms catalog inventory-profile interceptors (#7434)', () => {
  it.each([
    { interceptor: productInterceptor, entityId: E.catalog.catalog_product },
    { interceptor: variantInterceptor, entityId: E.catalog.catalog_product_variant },
  ])('refuses a recognized intent without inventory access', async ({ interceptor, entityId }) => {
    const { context, userHasAllFeatures } = contextWithFeatures(false)

    const result = await interceptor.before!(requestWithIntent(entityId), context)

    expect(result).toMatchObject({ ok: false, statusCode: 403 })
    expect(result.metadata).toBeUndefined()
    expect(userHasAllFeatures).toHaveBeenCalledWith(context.userId, ['wms.manage_inventory'], {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    })
  })

  it('product interceptor honors an intent computed by the product form', async () => {
    const result = await productInterceptor.before!(
      requestWithIntent(E.catalog.catalog_product),
      contextWithFeatures(true).context,
    )
    expect(result.metadata?.intent).toBeTruthy()
  })

  it('product interceptor ignores an intent leaked from a different host form', async () => {
    const result = await productInterceptor.before!(
      requestWithIntent(E.catalog.catalog_product_variant),
      contextWithFeatures(true).context,
    )
    expect(result.metadata).toBeUndefined()
  })

  it('variant interceptor honors an intent computed by the variant form', async () => {
    const result = await variantInterceptor.before!(
      requestWithIntent(E.catalog.catalog_product_variant),
      contextWithFeatures(true).context,
    )
    expect(result.metadata?.intent).toBeTruthy()
  })

  it('variant interceptor ignores an intent leaked from the product form (the duplicate-profile bug, #7434)', async () => {
    const result = await variantInterceptor.before!(
      requestWithIntent(E.catalog.catalog_product),
      contextWithFeatures(true).context,
    )
    expect(result.metadata).toBeUndefined()
  })

  it.each([
    { interceptor: productInterceptor, entityId: E.catalog.catalog_product, target: 'product' },
    { interceptor: variantInterceptor, entityId: E.catalog.catalog_product_variant, target: 'variant' },
  ])('keeps the committed $target write successful when the profile sync fails afterwards', async ({ interceptor, entityId, target }) => {
    const failure = new Error('numeric field overflow')
    syncCatalogInventoryProfileMock.mockClear()
    mockReportError.mockClear()
    mockLoggerError.mockClear()
    syncCatalogInventoryProfileMock.mockRejectedValueOnce(failure)
    const { context } = contextWithFeatures(true)
    const request = requestWithIntent(entityId)
    const before = await interceptor.before!(request, context)
    const response: InterceptorResponse = { statusCode: 201, body: { id: 'catalog-record-1' }, headers: {} }

    await expect(
      interceptor.after!(request, response, { ...context, metadata: before.metadata }),
    ).resolves.toEqual({})

    expect(syncCatalogInventoryProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ target, recordId: 'catalog-record-1' }),
    )
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ target, recordId: 'catalog-record-1', err: failure }),
    )
    expect(mockReportError).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        module: 'wms',
        code: 'wms.catalog_inventory_profile_sync_failed',
        attributes: { target },
      }),
    )
  })

  it.each([
    { interceptor: productInterceptor, entityId: E.catalog.catalog_product, target: 'product' },
    { interceptor: variantInterceptor, entityId: E.catalog.catalog_product_variant, target: 'variant' },
  ])('reports nothing when the $target profile sync succeeds', async ({ interceptor, entityId, target }) => {
    syncCatalogInventoryProfileMock.mockClear()
    mockReportError.mockClear()
    mockLoggerError.mockClear()
    syncCatalogInventoryProfileMock.mockResolvedValueOnce(undefined)
    const { context } = contextWithFeatures(true)
    const request = requestWithIntent(entityId)
    const before = await interceptor.before!(request, context)
    const response: InterceptorResponse = { statusCode: 200, body: { id: 'catalog-record-2' }, headers: {} }

    await expect(
      interceptor.after!(request, response, { ...context, metadata: before.metadata }),
    ).resolves.toEqual({})

    expect(syncCatalogInventoryProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ target, recordId: 'catalog-record-2' }),
    )
    expect(mockLoggerError).not.toHaveBeenCalled()
    expect(mockReportError).not.toHaveBeenCalled()
  })
})
