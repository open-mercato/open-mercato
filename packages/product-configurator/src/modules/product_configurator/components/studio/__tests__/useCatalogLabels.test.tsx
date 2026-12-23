/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'

const apiCallMock = jest.fn()

let mockCanViewCatalog = true
jest.mock('../useCanViewCatalog', () => ({ useCanViewCatalog: () => mockCanViewCatalog }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string) => apiCallMock(url),
}))

import { useCatalogLabels } from '../useCatalogLabels'

const productCalls = () => apiCallMock.mock.calls.filter(([url]) => String(url).startsWith('/api/catalog/products')).length

function titled(id: string, title: string) {
  return { ok: true, result: { items: [{ id, title }] } }
}

describe('useCatalogLabels', () => {
  beforeEach(() => {
    mockCanViewCatalog = true
    apiCallMock.mockReset()
    jest.restoreAllMocks()
  })

  it('shares one request per URL between mounts', async () => {
    apiCallMock.mockImplementation(async () => titled('product-shared', 'Pump'))
    const first = renderHook(() => useCatalogLabels('product-shared', null))
    const second = renderHook(() => useCatalogLabels('product-shared', null))
    await waitFor(() => expect(first.result.current.product).toBe('Pump'))
    await waitFor(() => expect(second.result.current.product).toBe('Pump'))
    expect(productCalls()).toBe(1)
  })

  it('reads the price kind title from the product configurator price kinds route', async () => {
    const priceKindId = '2f1c7c1e-5b7a-4f0e-9a3d-0c6f1b2a3d4e'
    apiCallMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/product_configurator/price-kinds')
        ? { ok: true, result: { items: [{ id: priceKindId, code: 'regular', title: 'Regular', isActive: true }] } }
        : titled('product-price-kind', 'Pump'),
    )
    const { result } = renderHook(() => useCatalogLabels('product-price-kind', priceKindId))
    await waitFor(() => expect(result.current.priceKind).toBe('Regular'))
    expect(apiCallMock).toHaveBeenCalledWith(`/api/product_configurator/price-kinds?ids=${priceKindId}&pageSize=1`)
  })

  it('reads no product title without catalog.products.view', async () => {
    mockCanViewCatalog = false
    const priceKindId = '6a1f2c3d-4b5e-4f60-8a7b-9c0d1e2f3a4b'
    apiCallMock.mockImplementation(async () => ({ ok: true, result: { items: [{ id: priceKindId, title: 'Regular' }] } }))
    const { result } = renderHook(() => useCatalogLabels('product-hidden', priceKindId))
    await waitFor(() => expect(result.current.priceKind).toBe('Regular'))
    expect(result.current.product).toBeNull()
    expect(apiCallMock.mock.calls.every(([url]) => !String(url).startsWith('/api/catalog/products'))).toBe(true)
  })

  it('reports that one organization must be selected when the price kind read says so', async () => {
    apiCallMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/product_configurator/price-kinds')
        ? { ok: false, status: 400, result: { error: 'Select an organization', code: 'organization_scope_required' } }
        : titled('product-all-orgs', 'Pump'),
    )
    const { result } = renderHook(() => useCatalogLabels('product-all-orgs', '7b2e3d4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'))
    await waitFor(() => expect(result.current.organizationRequired).toBe(true))
    expect(result.current.priceKind).toBeNull()
  })

  it('asks again after the organization scope changes, so "All organizations" is noticed', async () => {
    const priceKindId = '8c3f4e5a-6b7c-4d8e-9f0a-1b2c3d4e5f60'
    act(() => emitOrganizationScopeChanged({ organizationId: 'org-a', tenantId: 'tenant-1' }))
    apiCallMock.mockImplementation(async () => ({ ok: true, result: { items: [{ id: priceKindId, title: 'Regular' }] } }))
    const { result } = renderHook(() => useCatalogLabels('product-scope', priceKindId))
    await waitFor(() => expect(result.current.priceKind).toBe('Regular'))

    apiCallMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/product_configurator/price-kinds')
        ? { ok: false, status: 400, result: { code: 'organization_scope_required' } }
        : titled('product-scope', 'Pump'),
    )
    act(() => emitOrganizationScopeChanged({ organizationId: null, tenantId: 'tenant-1' }))
    await waitFor(() => expect(result.current.organizationRequired).toBe(true))
  })

  it('notices "All organizations" for a draft without a price kind', async () => {
    apiCallMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/product_configurator/price-kinds')
        ? { ok: false, status: 400, result: { code: 'organization_scope_required' } }
        : titled('product-no-kind', 'Pump'),
    )
    const { result } = renderHook(() => useCatalogLabels('product-no-kind', null))
    await waitFor(() => expect(result.current.organizationRequired).toBe(true))
    expect(apiCallMock).toHaveBeenCalledWith('/api/product_configurator/price-kinds?pageSize=1')
  })

  it('does not keep a failed read, so the next mount asks again', async () => {
    apiCallMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/catalog/products') ? { ok: false, status: 500, result: null } : { ok: true, result: { items: [] } },
    )
    const failed = renderHook(() => useCatalogLabels('product-failing', null))
    await waitFor(() => expect(productCalls()).toBe(1))
    await waitFor(() => expect(failed.result.current.product).toBeNull())
    failed.unmount()

    apiCallMock.mockImplementation(async () => titled('product-failing', 'Mixer'))
    const retried = renderHook(() => useCatalogLabels('product-failing', null))
    await waitFor(() => expect(retried.result.current.product).toBe('Mixer'))
    expect(productCalls()).toBe(2)
  })

  it('reads the title again once the cached answer is older than a minute', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
    apiCallMock.mockImplementation(async () => titled('product-ttl', 'Old title'))
    const first = renderHook(() => useCatalogLabels('product-ttl', null))
    await waitFor(() => expect(first.result.current.product).toBe('Old title'))
    first.unmount()

    now.mockReturnValue(1_000_000 + 61_000)
    apiCallMock.mockImplementation(async () => titled('product-ttl', 'New title'))
    const second = renderHook(() => useCatalogLabels('product-ttl', null))
    await waitFor(() => expect(second.result.current.product).toBe('New title'))
    expect(productCalls()).toBe(2)
  })
})
