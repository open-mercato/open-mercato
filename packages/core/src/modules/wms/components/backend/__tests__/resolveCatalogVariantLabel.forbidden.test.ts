/**
 * @jest-environment jsdom
 */
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { resolveCatalogVariantLabel } from '../inventoryMutationLoaders'

type FetchMock = jest.Mock<Promise<Response>, [RequestInfo | URL, RequestInit | undefined]>

function createMockResponse(status: number, body: unknown): Response {
  const serializedBody = JSON.stringify(body ?? {})
  const build = () =>
    ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => JSON.parse(serializedBody),
      text: async () => serializedBody,
      clone: () => build(),
    }) as unknown as Response
  return build()
}

function installFetch(status: number, body: unknown): FetchMock {
  const fetchMock: FetchMock = jest.fn(async () => createMockResponse(status, body))
  ;(window as unknown as Record<string, unknown>).__omOriginalFetch = fetchMock
  return fetchMock
}

function readRequestHeader(fetchMock: FetchMock, name: string): string | null {
  const init = fetchMock.mock.calls[0]?.[1]
  return new Headers(init?.headers).get(name)
}

describe('resolveCatalogVariantLabel', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    window.history.pushState({}, '', '/backend/wms/putaway')
  })

  afterEach(() => {
    ;(window as unknown as Record<string, unknown>).__omOriginalFetch = undefined
    jest.restoreAllMocks()
  })

  it('opts out of the global access-denied notice because the lookup is optional', async () => {
    const fetchMock = installFetch(200, { items: [{ id: 'variant-1', sku: 'SKU-1', name: 'Blue shirt' }] })

    await expect(resolveCatalogVariantLabel('variant-1')).resolves.toBe('SKU-1')

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/catalog/variants?')
    expect(readRequestHeader(fetchMock, 'x-om-forbidden-redirect')).toBe('0')
  })

  it('rejects with a ForbiddenError on 403 without raising the access-denied flash', async () => {
    installFetch(403, { error: 'Forbidden', requiredFeatures: ['catalog.products.view'] })

    const outcome = resolveCatalogVariantLabel('variant-1')

    await expect(outcome).rejects.toBeInstanceOf(ForbiddenError)
    await expect(outcome).rejects.toMatchObject({
      status: 403,
      requiredFeatures: ['catalog.products.view'],
    })
    expect(flash).not.toHaveBeenCalled()
  })

  it('returns null without a flash when the lookup fails for a reason other than permissions', async () => {
    installFetch(500, { error: 'Internal error' })

    await expect(resolveCatalogVariantLabel('variant-1')).resolves.toBeNull()
    expect(flash).not.toHaveBeenCalled()
  })

  it('falls back to the variant name, then to the id, when the SKU is empty', async () => {
    installFetch(200, { items: [{ id: 'variant-1', sku: '  ', name: 'Blue shirt' }] })
    await expect(resolveCatalogVariantLabel('variant-1')).resolves.toBe('Blue shirt')

    installFetch(200, { items: [{ id: 'variant-1', sku: null, name: null }] })
    await expect(resolveCatalogVariantLabel(' variant-1 ')).resolves.toBe('variant-1')
  })
})
