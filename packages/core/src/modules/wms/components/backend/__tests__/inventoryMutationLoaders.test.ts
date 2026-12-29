jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  BalanceLookupError,
  buildCycleCountScopeQueue,
  fetchBalanceAvailable,
  fetchBalanceOnHand,
  fetchCycleCountOnHand,
  fetchCycleCountScopeEstimate,
  hasStagingLocations,
  loadAssigneeOptions,
  loadInventoryProfileForVariant,
  loadLocationOptions,
  loadLotOptions,
  loadLotOptionsForBalanceLocation,
  loadPutawayTargetLocationOptions,
  loadStagingLocationOptions,
  lookupLotIdByNumber,
  resolveAssigneeLabel,
  resolveCatalogVariantLabel,
  resolveCatalogVariantLabels,
  resolveLocationLabels,
  resolveWarehouseLabels,
} from '../inventoryMutationLoaders'

const mockApiCall = apiCall as jest.MockedFunction<typeof apiCall>

type ApiCallResult = Awaited<ReturnType<typeof apiCall>>

function listResult(items: Array<Record<string, unknown>>): ApiCallResult {
  return { ok: true, status: 200, result: { items } } as unknown as ApiCallResult
}

describe('cycle count serial numbers (issue #11339)', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('looks up the on-hand of the serial being counted', async () => {
    mockApiCall.mockResolvedValue(listResult([{ lot_id: null, serial_number: 'SN-2', quantity_on_hand: 1 }]))

    const onHand = await fetchBalanceOnHand({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
      serialNumber: ' SN-2 ',
    })

    expect(onHand).toBe(1)
    const url = String(mockApiCall.mock.calls[0][0])
    expect(new URLSearchParams(url.split('?')[1]).get('serialNumber')).toBe('SN-2')
  })

  it('reads the serial row of the selected lot only, so the shown on-hand matches the posted bucket', async () => {
    mockApiCall.mockResolvedValue(listResult([{ lot_id: 'lot-a', serial_number: 'SN-2', quantity_on_hand: 1 }]))
    const input = { warehouseId: 'wh-1', locationId: 'loc-1', catalogVariantId: 'variant-1', serialNumber: 'SN-2' }

    await expect(fetchBalanceOnHand({ ...input, lotId: 'lot-a' })).resolves.toBe(1)
  })

  it('requires the lot when the counted serial is already stored in one, instead of showing a zero on-hand preview', async () => {
    mockApiCall.mockResolvedValue(listResult([{ lot_id: 'lot-a', serial_number: 'SN-2', quantity_on_hand: 1 }]))
    const input = { warehouseId: 'wh-1', locationId: 'loc-1', catalogVariantId: 'variant-1', serialNumber: 'SN-2' }

    await expect(fetchBalanceOnHand(input)).rejects.toMatchObject({
      name: 'BalanceLookupError',
      code: 'LOT_REQUIRED',
      candidateLotIds: ['lot-a'],
    })
  })

  it('keeps the serial number of each balance row in the scope queue', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/locations')) {
        return listResult([{ id: 'loc-1', code: 'A-01', type: 'bin' }])
      }
      return listResult([
        { location_id: 'loc-1', catalog_variant_id: 'variant-1', lot_id: null, serial_number: 'SN-1', quantity_on_hand: 1 },
        { location_id: 'loc-1', catalog_variant_id: 'variant-1', lot_id: null, serial_number: null, quantity_on_hand: 3 },
      ])
    })

    const queue = await buildCycleCountScopeQueue({ warehouseId: 'wh-1', fromLocationId: 'loc-1' })

    expect(queue.map((item) => item.serialNumber)).toEqual(['SN-1', null])
  })
})

describe('cycle count range pagination', () => {
  const locations = Array.from({ length: 1001 }, (_, index) => ({ id: 'loc-' + index, code: 'BIN-' + index }))
  const balances = Array.from({ length: 2001 }, (_, index) => ({
    location_id: index === 2000 ? 'loc-1000' : 'loc-0',
    catalog_variant_id: 'sku-' + index,
    quantity_on_hand: 1,
  }))
  const scope = { warehouseId: 'wh', fromLocationId: 'loc-1000', toLocationId: 'loc-1000' }

  function mockPages(failedPage?: string) {
    mockApiCall.mockReset()
    mockApiCall.mockImplementation(async (url: string) => {
      const params = new URLSearchParams(url.split('?')[1])
      const offset = (Number(params.get('page')) - 1) * 100
      const isLocation = url.startsWith('/api/wms/locations?')
      if (offset === 100 && url.includes(failedPage ?? 'never')) {
        return { ok: false, status: 500 } as ApiCallResult
      }
      return listResult((isLocation ? locations : balances).slice(offset, offset + 100))
    })
  }

  it('resolves a single bin beyond 1,000 without opening the range', async () => {
    mockPages()
    await expect(fetchCycleCountScopeEstimate(scope)).resolves.toEqual({ expectedSkus: 1, binCount: 1 })
    await expect(buildCycleCountScopeQueue(scope)).resolves.toEqual([
      expect.objectContaining({ locationId: 'loc-1000', catalogVariantId: 'sku-2000' }),
    ])
    for (const [url] of mockApiCall.mock.calls) {
      const params = new URLSearchParams(String(url).split('?')[1])
      expect(params.get('pageSize')).toBe('100')
      expect(params.get('warehouseId')).toBe('wh')
      expect(params.get('sortDir')).toBe('asc')
      if (String(url).includes('/locations?')) {
        expect(params.get('ids')).toBe('loc-1000')
      } else {
        expect(params.get('locationId')).toBe('loc-1000')
        expect(params.get('sortField')).toBe('createdAt')
      }
    }
  })

  it('uses the same complete balances for estimates and queues beyond 2,000', async () => {
    mockPages()
    const fullRange = { ...scope, fromLocationId: 'loc-0' }
    await expect(fetchCycleCountScopeEstimate(fullRange)).resolves.toEqual({ expectedSkus: 2001, binCount: 1001 })
    await expect(buildCycleCountScopeQueue(fullRange)).resolves.toHaveLength(2001)
  })

  it.each(['/locations?', '/balances?'])('rejects both views when page 2 fails on %s', async (endpoint) => {
    mockPages(endpoint)
    await expect(fetchCycleCountScopeEstimate(scope)).rejects.toMatchObject({ name: 'ScopeEstimateError' })
    await expect(buildCycleCountScopeQueue(scope)).rejects.toMatchObject({ name: 'ScopeQueueError' })
  })

  it('rejects missing endpoints before reading balances', async () => {
    mockPages()
    const missing = { ...scope, toLocationId: 'removed' }
    await expect(fetchCycleCountScopeEstimate(missing)).rejects.toMatchObject({ name: 'ScopeEstimateError' })
    await expect(buildCycleCountScopeQueue(missing)).rejects.toMatchObject({ name: 'ScopeQueueError' })
    expect(mockApiCall.mock.calls.some(([url]) => String(url).includes('/balances?'))).toBe(false)
  })

  it('rejects an incomplete page instead of interpreting it as an empty range', async () => {
    mockApiCall.mockResolvedValueOnce({ ok: true, status: 200, result: {} } as ApiCallResult)
    await expect(buildCycleCountScopeQueue(scope)).rejects.toMatchObject({ name: 'ScopeQueueError' })
  })
})

describe('optional assignee directory lookups', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('handles a directory 403 without triggering global forbidden feedback', async () => {
    mockApiCall.mockResolvedValue({
      ok: false,
      status: 403,
      response: new Response(null, { status: 403 }),
      result: null,
      cacheStatus: null,
    })

    await expect(loadAssigneeOptions(undefined, { userId: 'current-user', label: 'Me' }))
      .resolves.toEqual({ canListUsers: false, options: [{ value: 'current-user', label: 'Me' }] })
    await expect(resolveAssigneeLabel('other-user')).resolves.toBeNull()
    expect(mockApiCall.mock.calls).toEqual([
      ['/api/auth/users?page=1&pageSize=50', { headers: { 'x-om-forbidden-redirect': '0' } }],
      ['/api/auth/users?page=1&pageSize=1&id=other-user', { headers: { 'x-om-forbidden-redirect': '0' } }],
    ])
  })

  it('fails closed when the optional directory request rejects', async () => {
    mockApiCall.mockRejectedValue(new Error('[internal] Directory unavailable'))

    await expect(loadAssigneeOptions()).resolves.toEqual({ canListUsers: false, options: [] })
    await expect(resolveAssigneeLabel('other-user')).resolves.toBeNull()
  })
})

describe('resolveCatalogVariantLabel', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('uses the WMS label endpoint and silences global forbidden feedback', async () => {
    mockApiCall.mockResolvedValue({
      ok: false,
      status: 403,
      response: new Response(null, { status: 403 }),
      result: { error: 'Forbidden' },
      cacheStatus: null,
    })

    await expect(resolveCatalogVariantLabel('variant-1')).rejects.toMatchObject({ name: 'ForbiddenError' })
    expect(mockApiCall).toHaveBeenCalledWith(
      expect.stringContaining('/api/wms/catalog-variant-labels?'),
      expect.objectContaining({ headers: { 'x-om-forbidden-redirect': '0' } }),
    )
  })

  it('returns the SKU when the variant is readable', async () => {
    mockApiCall.mockResolvedValue(listResult([{ id: 'variant-1', sku: 'SKU-1', name: 'Variant' }]))
    await expect(resolveCatalogVariantLabel('variant-1')).resolves.toBe('SKU-1')
  })
})

describe('fetchBalanceOnHand', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('returns the on-hand quantity when a single balance row matches', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: { items: [{ lot_id: null, quantity_on_hand: 12 }] },
    } as any)

    const onHand = await fetchBalanceOnHand({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
    })

    expect(onHand).toBe(12)
  })

  it('resolves the row matching the given lotId when multiple lots exist at the location', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { lot_id: 'lot-a', quantity_on_hand: 5 },
          { lot_id: 'lot-b', quantity_on_hand: 9 },
        ],
      },
    } as any)

    const onHand = await fetchBalanceOnHand({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
      lotId: 'lot-b',
    })

    expect(onHand).toBe(9)
  })

  it('throws a LOT_REQUIRED BalanceLookupError when multiple lot-bearing rows match and no lot is specified', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { lot_id: 'lot-a', quantity_on_hand: 5 },
          { lot_id: 'lot-b', quantity_on_hand: 9 },
        ],
      },
    } as any)

    await expect(
      fetchBalanceOnHand({
        warehouseId: 'wh-1',
        locationId: 'loc-1',
        catalogVariantId: 'variant-1',
        lotId: null,
      }),
    ).rejects.toMatchObject({
      name: 'BalanceLookupError',
      code: 'LOT_REQUIRED',
      candidateLotIds: ['lot-a', 'lot-b'],
    })
  })

  it('throws a LOT_NOT_FOUND BalanceLookupError when the requested lot has no matching row', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { lot_id: 'lot-a', quantity_on_hand: 5 },
          { lot_id: 'lot-b', quantity_on_hand: 9 },
        ],
      },
    } as any)

    await expect(
      fetchBalanceOnHand({
        warehouseId: 'wh-1',
        locationId: 'loc-1',
        catalogVariantId: 'variant-1',
        lotId: 'lot-c',
      }),
    ).rejects.toMatchObject({
      name: 'BalanceLookupError',
      code: 'LOT_NOT_FOUND',
    })
  })

  it('throws a default LOOKUP_FAILED BalanceLookupError when the API call fails', async () => {
    mockApiCall.mockResolvedValue({ ok: false } as any)

    const error = await fetchBalanceOnHand({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
    }).catch((err) => err)

    expect(error).toBeInstanceOf(BalanceLookupError)
    expect(error.code).toBe('LOOKUP_FAILED')
  })
})

describe('fetchCycleCountOnHand', () => {
  const scope = { warehouseId: 'wh-1', locationId: 'loc-1', catalogVariantId: 'variant-1' }

  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('uses the exact lot bucket without using a serial balance or losing decimal precision', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { lot_id: 'lot-a', serial_number: 'SERIAL-1', quantity_on_hand: '1' },
          { lot_id: 'lot-a', serial_number: null, quantity_on_hand: '999999999999.9992' },
        ],
      },
    } as Awaited<ReturnType<typeof apiCall>>)

    await expect(fetchCycleCountOnHand({ ...scope, lotId: 'lot-a' })).resolves.toBe('999999999999.9992')
  })

  it('continues past serial buckets on the first page to find the reviewed bucket', async () => {
    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        result: {
          items: Array.from({ length: 100 }, (_, index) => ({
            lot_id: 'lot-a', serial_number: `SERIAL-${index}`, quantity_on_hand: '1',
          })),
        },
      } as Awaited<ReturnType<typeof apiCall>>)
      .mockResolvedValueOnce({
        ok: true,
        result: { items: [{ lot_id: 'lot-a', serial_number: null, quantity_on_hand: '3' }] },
      } as Awaited<ReturnType<typeof apiCall>>)

    await expect(fetchCycleCountOnHand({ ...scope, lotId: 'lot-a' })).resolves.toBe('3')
    expect(mockApiCall).toHaveBeenLastCalledWith(expect.stringContaining('page=2'))
  })

  it('requires an explicit lot before reviewing a lone lot-tracked balance', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: { items: [{ lot_id: 'lot-a', serial_number: null, quantity_on_hand: '5' }] },
    } as Awaited<ReturnType<typeof apiCall>>)

    await expect(fetchCycleCountOnHand(scope)).rejects.toMatchObject({
      code: 'LOT_REQUIRED',
      candidateLotIds: ['lot-a'],
    })
  })

  it('reads the exact serial bucket and requires a lot when the serial is stored in one', async () => {
    mockApiCall.mockResolvedValueOnce(listResult([{ lot_id: null, serial_number: 'SN-2', quantity_on_hand: '1' }]))
    await expect(fetchCycleCountOnHand({ ...scope, serialNumber: ' SN-2 ' })).resolves.toBe('1')
    const firstUrl = String(mockApiCall.mock.calls[0][0])
    expect(new URLSearchParams(firstUrl.split('?')[1]).get('serialNumber')).toBe('SN-2')

    mockApiCall.mockResolvedValueOnce(listResult([{ lot_id: 'lot-a', serial_number: 'SN-2', quantity_on_hand: '1' }]))
    await expect(fetchCycleCountOnHand({ ...scope, serialNumber: 'SN-2', lotId: 'lot-a' })).resolves.toBe('1')

    mockApiCall.mockResolvedValueOnce(listResult([{ lot_id: 'lot-a', serial_number: 'SN-2', quantity_on_hand: '1' }]))
    await expect(fetchCycleCountOnHand({ ...scope, serialNumber: 'SN-2' })).rejects.toMatchObject({
      name: 'BalanceLookupError',
      code: 'LOT_REQUIRED',
      candidateLotIds: ['lot-a'],
    })

    mockApiCall.mockResolvedValueOnce(listResult([]))
    await expect(fetchCycleCountOnHand({ ...scope, serialNumber: 'SN-NEW' })).resolves.toBe('0')
  })
})

describe('loadInventoryProfileForVariant', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('returns the profile set directly on the variant without checking the product', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory-profiles')) {
        return listResult([{ track_lot: false, track_serial: true }])
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const profile = await loadInventoryProfileForVariant('variant-1')

    expect(profile).toEqual({ track_lot: false, track_serial: true })
    expect(mockApiCall).toHaveBeenCalledTimes(1)
  })

  it('falls back to the product-level profile when the variant has none of its own', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory-profiles?') && url.includes('catalogVariantId=')) {
        return listResult([])
      }
      if (url.startsWith('/api/catalog/variants')) {
        return listResult([{ id: 'variant-1', product_id: 'product-1' }])
      }
      if (url.startsWith('/api/wms/inventory-profiles?') && url.includes('catalogProductId=')) {
        return listResult([{ track_lot: false, track_serial: true }])
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const profile = await loadInventoryProfileForVariant('variant-1')

    expect(profile).toEqual({ track_lot: false, track_serial: true })
  })

  it('returns null when neither the variant nor its product has a profile', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory-profiles')) {
        return listResult([])
      }
      if (url.startsWith('/api/catalog/variants')) {
        return listResult([{ id: 'variant-1', product_id: 'product-1' }])
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const profile = await loadInventoryProfileForVariant('variant-1')

    expect(profile).toBeNull()
  })
})

describe('fetchBalanceAvailable', () => {
  const source = { warehouseId: 'wh-1', locationId: 'bin-1', catalogVariantId: 'variant-1', lotId: 'lot-a' }

  it.each([false, true])('selects the exact serial with unnumbered stock present = %s', async (mixed) => {
    const unnumbered = { lot_id: 'lot-a', serial_number: null, quantity_available: 3 }
    mockApiCall.mockResolvedValue(listResult([
      ...(mixed ? [unnumbered] : []),
      { lot_id: 'lot-a', serial_number: 'SN-123', quantity_available: 1 },
    ]))
    await expect(fetchBalanceAvailable({ ...source, serialNumber: 'SN-123' })).resolves.toBe(1)
    expect(mockApiCall).toHaveBeenCalledWith(expect.stringContaining('serialNumber=SN-123'))
    if (mixed) await expect(fetchBalanceAvailable({ ...source, serialNumber: null })).resolves.toBe(3)
  })

  it('finds unnumbered stock behind a full page of serials without using the first serial', async () => {
    mockApiCall
      .mockResolvedValueOnce(listResult(Array.from({ length: 100 }, (_, index) => ({
        lot_id: 'lot-a', serial_number: 'SN-' + index, quantity_available: 1,
      }))))
      .mockResolvedValueOnce(listResult([{ lot_id: 'lot-a', serial_number: null, quantity_available: 3 }]))
    await expect(fetchBalanceAvailable({ ...source, serialNumber: null })).resolves.toBe(3)
    expect(mockApiCall).toHaveBeenLastCalledWith(expect.stringContaining('page=2'))
  })

  it('refuses to fall back to another serial in the same lot', async () => {
    mockApiCall.mockResolvedValue(listResult([{ lot_id: 'lot-a', serial_number: 'SN-2', quantity_available: 1 }]))
    await expect(fetchBalanceAvailable({ ...source, serialNumber: 'SN-123' })).rejects.toBeInstanceOf(BalanceLookupError)
  })

  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('throws a LOT_REQUIRED BalanceLookupError when multiple lot-bearing rows match and no lot is specified', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { lot_id: 'lot-a', quantity_available: 3 },
          { lot_id: 'lot-b', quantity_available: 4 },
        ],
      },
    } as any)

    await expect(
      fetchBalanceAvailable({
        warehouseId: 'wh-1',
        locationId: 'loc-1',
        catalogVariantId: 'variant-1',
      }),
    ).rejects.toMatchObject({
      name: 'BalanceLookupError',
      code: 'LOT_REQUIRED',
    })
  })
})

describe('loadLotOptionsForBalanceLocation', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('resolves only the lot options actually present at the given location', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory/balances')) {
        return {
          ok: true,
          result: {
            items: [
              { lot_id: 'lot-a', quantity_on_hand: 5 },
              { lot_id: 'lot-b', quantity_on_hand: 9 },
            ],
          },
        } as any
      }
      if (url.startsWith('/api/wms/lots')) {
        return {
          ok: true,
          result: {
            items: [
              { id: 'lot-a', lot_number: 'LOT-A' },
              { id: 'lot-b', lot_number: 'LOT-B' },
            ],
          },
        } as any
      }
      throw new Error(`unexpected url: ${url}`)
    })

    const options = await loadLotOptionsForBalanceLocation({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
    })

    expect(options).toEqual([
      { value: 'lot-a', label: 'LOT-A' },
      { value: 'lot-b', label: 'LOT-B' },
    ])
  })

  it('filters resolved options by the search query', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/inventory/balances')) {
        return {
          ok: true,
          result: {
            items: [
              { lot_id: 'lot-a', quantity_on_hand: 5 },
              { lot_id: 'lot-b', quantity_on_hand: 9 },
            ],
          },
        } as any
      }
      return {
        ok: true,
        result: {
          items: [
            { id: 'lot-a', lot_number: 'LOT-A' },
            { id: 'lot-b', lot_number: 'LOT-B' },
          ],
        },
      } as any
    })

    const options = await loadLotOptionsForBalanceLocation({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
      query: 'lot-b',
    })

    expect(options).toEqual([{ value: 'lot-b', label: 'LOT-B' }])
  })

  it('returns no options when the location has no lot-bearing balances', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: { items: [{ lot_id: null, quantity_on_hand: 12 }] },
    } as any)

    const options = await loadLotOptionsForBalanceLocation({
      warehouseId: 'wh-1',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
    })

    expect(options).toEqual([])
  })

  it('returns no options when a required scope field is missing', async () => {
    const options = await loadLotOptionsForBalanceLocation({
      warehouseId: '',
      locationId: 'loc-1',
      catalogVariantId: 'variant-1',
    })

    expect(options).toEqual([])
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})

describe('loadLotOptions', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('uses the lot ID as the option value and the lot number with expiry as the label', async () => {
    const response: Partial<Awaited<ReturnType<typeof apiCall>>> = {
      ok: true,
      result: {
        items: [
          {
            id: '4b5a7a52-6f0c-4c55-9f0e-1f6f3c2d9a10',
            lot_number: 'LOT-A',
            expires_at: '2099-12-31T12:00:00.000Z',
          },
        ],
      },
    }
    mockApiCall.mockResolvedValue(response as Awaited<ReturnType<typeof apiCall>>)

    await expect(loadLotOptions('variant-1')).resolves.toEqual([
      { value: '4b5a7a52-6f0c-4c55-9f0e-1f6f3c2d9a10', label: 'LOT-A · exp 2099-12-31' },
    ])
  })
})

describe('loadPutawayTargetLocationOptions', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('suggests every location type the server accepts as a putaway target, not just bins', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'loc-bin', code: 'B1', type: 'bin' },
          { id: 'loc-rack', code: 'R2', type: 'rack' },
          { id: 'loc-aisle', code: 'A1', type: 'aisle' },
          { id: 'loc-staging', code: 'STAGING-1', type: 'staging' },
          { id: 'loc-dock', code: 'DOCK-01', type: 'dock' },
        ],
      },
      status: 200,
      response: new Response(),
      cacheStatus: null,
    })

    const options = await loadPutawayTargetLocationOptions('wh-1', 'R2')

    expect(options).toEqual([
      { value: 'loc-bin', label: 'B1' },
      { value: 'loc-rack', label: 'R2' },
      { value: 'loc-aisle', label: 'A1' },
    ])
    const [url] = mockApiCall.mock.calls[0]
    expect(String(url)).not.toContain('type=')
  })

  it('returns no options when the warehouse id is missing', async () => {
    const options = await loadPutawayTargetLocationOptions('', 'R2')

    expect(options).toEqual([])
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('rejects when the API call fails', async () => {
    mockApiCall.mockResolvedValue({ ok: false, status: 500, result: null, response: new Response(), cacheStatus: null })

    await expect(loadPutawayTargetLocationOptions('wh-1', 'R2')).rejects.toBeInstanceOf(BalanceLookupError)
  })

  it('propagates transport failures rather than returning an empty warehouse', async () => {
    const failure = new Error('network unavailable')
    mockApiCall.mockRejectedValue(failure)
    await expect(loadPutawayTargetLocationOptions('wh-1')).rejects.toBe(failure)
  })

  it('keeps a successful empty result distinct from a failed lookup', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: { items: [] }, response: new Response(), cacheStatus: null })
    await expect(loadPutawayTargetLocationOptions('wh-1')).resolves.toEqual([])
  })

  it('rejects a malformed successful response instead of reporting an empty warehouse', async () => {
    mockApiCall.mockResolvedValue({ ok: true, status: 200, result: null, response: new Response(), cacheStatus: null })
    await expect(loadPutawayTargetLocationOptions('wh-1')).rejects.toBeInstanceOf(BalanceLookupError)
  })

  it('excludes inactive locations from putaway targets (#12066)', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'loc-active', code: 'B1', type: 'bin', is_active: true },
          { id: 'loc-inactive', code: 'B2', type: 'bin', is_active: false },
        ],
      },
      status: 200,
      response: new Response(),
      cacheStatus: null,
    })

    const options = await loadPutawayTargetLocationOptions('wh-1')
    expect(options).toEqual([{ value: 'loc-active', label: 'B1' }])
    expect(String(mockApiCall.mock.calls[0][0])).toContain('isActive=true')
  })
})

describe('loadLocationOptions and loadStagingLocationOptions inactive handling (#12066)', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('requests isActive=true and excludes inactive locations when activeOnly is true', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'loc-active', code: 'BIN-A', is_active: true },
          { id: 'loc-inactive', code: 'BIN-OLD', is_active: false },
        ],
      },
      status: 200,
      response: new Response(),
      cacheStatus: null,
    })

    const options = await loadLocationOptions('wh-1', 'BIN', { activeOnly: true })

    expect(String(mockApiCall.mock.calls[0][0])).toContain('isActive=true')
    expect(options).toEqual([{ value: 'loc-active', label: 'BIN-A' }])
  })

  it('keeps inactive locations available for source/bidirectional pickers and marks them when inactiveLabel is given', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'loc-active', code: 'BIN-A', is_active: true },
          { id: 'loc-inactive', code: 'BIN-OLD', is_active: false },
        ],
      },
      status: 200,
      response: new Response(),
      cacheStatus: null,
    })

    const options = await loadLocationOptions('wh-1', undefined, { inactiveLabel: 'Inactive' })

    expect(String(mockApiCall.mock.calls[0][0])).not.toContain('isActive=')
    expect(options).toEqual([
      { value: 'loc-active', label: 'BIN-A' },
      { value: 'loc-inactive', label: 'BIN-OLD (Inactive)' },
    ])
  })

  it('filters staging/dock options to active locations only', async () => {
    mockApiCall
      .mockResolvedValueOnce({
        ok: true,
        result: {
          items: [
            { id: 'stg-1', code: 'STG-1', type: 'staging', is_active: true },
            { id: 'stg-old', code: 'STG-OLD', type: 'staging', is_active: false },
          ],
        },
        status: 200,
        response: new Response(),
        cacheStatus: null,
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { items: [{ id: 'dock-1', code: 'DOCK-1', type: 'dock', is_active: true }] },
        status: 200,
        response: new Response(),
        cacheStatus: null,
      })

    const options = await loadStagingLocationOptions('wh-1')

    expect(String(mockApiCall.mock.calls[0][0])).toContain('isActive=true')
    expect(String(mockApiCall.mock.calls[1][0])).toContain('isActive=true')
    expect(options).toEqual([
      { value: 'stg-1', label: 'STG-1' },
      { value: 'dock-1', label: 'DOCK-1' },
    ])
  })
})

describe('hasStagingLocations', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  function respondWithLocations(byType: Record<string, unknown[]>) {
    mockApiCall.mockImplementation(async (url: string) => {
      const type = new URLSearchParams(String(url).split('?')[1]).get('type') ?? ''
      return { ok: true, result: { items: byType[type] ?? [], total: 0, totalPages: 0 } } as any
    })
  }

  it('returns false when the warehouse has neither Staging nor Dock locations', async () => {
    respondWithLocations({})

    await expect(hasStagingLocations('wh-1')).resolves.toBe(false)

    const requestedTypes = mockApiCall.mock.calls
      .map(([url]) => new URLSearchParams(String(url).split('?')[1]))
      .map((params) => `${params.get('type')}:${params.get('warehouseId')}:${params.get('pageSize')}:${params.get('isActive')}`)
      .sort()
    expect(requestedTypes).toEqual(['dock:wh-1:1:true', 'staging:wh-1:1:true'])
  })

  it('returns true when only a Dock location exists', async () => {
    respondWithLocations({ dock: [{ id: 'loc-dock', code: 'DOCK-01' }] })

    await expect(hasStagingLocations('wh-1')).resolves.toBe(true)
  })

  it('returns false when the only Staging or Dock locations are inactive', async () => {
    respondWithLocations({
      staging: [{ id: 'loc-staging', code: 'STG-01', is_active: false }],
      dock: [{ id: 'loc-dock', code: 'DOCK-01', isActive: false }],
    })

    await expect(hasStagingLocations('wh-1')).resolves.toBe(false)
  })

  it('rejects instead of reporting no locations when the lookup fails', async () => {
    mockApiCall.mockResolvedValue({ ok: false, result: null } as any)

    await expect(hasStagingLocations('wh-1')).rejects.toBeInstanceOf(BalanceLookupError)
  })
})

describe('lookupLotIdByNumber', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  function pagedResult(
    items: Array<Record<string, unknown>>,
    totalPages: number,
  ): ApiCallResult {
    return { ok: true, status: 200, result: { items, totalPages } } as unknown as ApiCallResult
  }

  it('keeps paging until it finds the lot whose number matches exactly', async () => {
    mockApiCall
      .mockResolvedValueOnce(pagedResult([{ id: 'lot-10', lot_number: 'L10' }], 2))
      .mockResolvedValueOnce(pagedResult([{ id: 'lot-1', lot_number: 'l1' }], 2))

    await expect(lookupLotIdByNumber('variant-1', ' L1 ')).resolves.toEqual({
      status: 'found',
      lotId: 'lot-1',
    })
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    const secondUrl = String(mockApiCall.mock.calls[1][0])
    expect(secondUrl).toContain('page=2')
    expect(secondUrl).toContain('catalogVariantId=variant-1')
    expect(secondUrl).toContain('search=L1')
  })

  it('reports not_found after the last page has no exact match', async () => {
    mockApiCall.mockResolvedValueOnce(pagedResult([{ id: 'lot-10', lot_number: 'L10' }], 1))

    await expect(lookupLotIdByNumber('variant-1', 'L1')).resolves.toEqual({ status: 'not_found' })
    expect(mockApiCall).toHaveBeenCalledTimes(1)
  })

  it('stops after five pages and reports the lookup as inconclusive instead of not_found', async () => {
    mockApiCall.mockImplementation(async () =>
      pagedResult([{ id: 'lot-10', lot_number: 'L10' }], 50),
    )

    await expect(lookupLotIdByNumber('variant-1', 'L1')).resolves.toEqual({
      status: 'inconclusive',
    })
    expect(mockApiCall).toHaveBeenCalledTimes(5)
    expect(String(mockApiCall.mock.calls[4][0])).toContain('page=5')
  })

  it('reports not_found when the fifth page is the last page and has no exact match', async () => {
    mockApiCall.mockImplementation(async () =>
      pagedResult([{ id: 'lot-10', lot_number: 'L10' }], 5),
    )

    await expect(lookupLotIdByNumber('variant-1', 'L1')).resolves.toEqual({ status: 'not_found' })
    expect(mockApiCall).toHaveBeenCalledTimes(5)
  })

  it('still finds an exact match on the last page it reads', async () => {
    mockApiCall.mockImplementation(async (url) =>
      String(url).includes('page=5')
        ? pagedResult([{ id: 'lot-1', lot_number: 'L1' }], 50)
        : pagedResult([{ id: 'lot-10', lot_number: 'L10' }], 50),
    )

    await expect(lookupLotIdByNumber('variant-1', 'L1')).resolves.toEqual({
      status: 'found',
      lotId: 'lot-1',
    })
    expect(mockApiCall).toHaveBeenCalledTimes(5)
  })

  it('reports a failed request separately from a missing lot', async () => {
    const response = new Response(null, { status: 500 })
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      result: null,
      response,
    } as unknown as ApiCallResult)

    await expect(lookupLotIdByNumber('variant-1', 'L1')).resolves.toEqual({
      status: 'failed',
      response,
    })
  })
})

describe('batch label lookup helpers (issue #14317)', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('returns an empty map without calling the API for empty or blank inputs', async () => {
    await expect(resolveCatalogVariantLabels([])).resolves.toEqual({})
    await expect(resolveCatalogVariantLabels(['', '   '])).resolves.toEqual({})
    await expect(resolveLocationLabels([])).resolves.toEqual({})
    await expect(resolveWarehouseLabels(['  '])).resolves.toEqual({})
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('deduplicates, trims, and batches variant, location, and warehouse lookups into single ?ids= calls', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/wms/catalog-variant-labels')) {
        return listResult([
          { id: 'v-1', sku: 'SKU-1', name: 'Name 1' },
          { id: 'v-2', sku: '  ', name: 'Name 2' },
          { id: 'v-3', sku: null, name: null },
        ])
      }
      if (url.startsWith('/api/wms/locations')) {
        return listResult([
          { id: 'l-1', code: 'DOCK-01' },
          { id: 'l-2', code: null },
        ])
      }
      if (url.startsWith('/api/wms/warehouses')) {
        return listResult([
          { id: 'w-1', name: 'Main Warehouse', code: 'WH-1' },
          { id: 'w-2', name: null, code: 'WH-2' },
          { id: 'w-3', name: null, code: null },
        ])
      }
      throw new Error(`unexpected url: ${url}`)
    })

    await expect(resolveCatalogVariantLabels([' v-1 ', 'v-2', 'v-1', 'v-3'])).resolves.toEqual({
      'v-1': 'SKU-1',
      'v-2': 'Name 2',
      'v-3': 'v-3',
    })
    await expect(resolveLocationLabels(['l-1', ' l-2 ', 'l-1'])).resolves.toEqual({
      'l-1': 'DOCK-01',
      'l-2': 'l-2',
    })
    await expect(resolveWarehouseLabels(['w-1', 'w-2', 'w-3', 'w-2'])).resolves.toEqual({
      'w-1': 'Main Warehouse',
      'w-2': 'WH-2',
      'w-3': 'w-3',
    })

    expect(mockApiCall).toHaveBeenCalledTimes(3)
    const [variantUrl, variantInit] = mockApiCall.mock.calls[0]
    expect(new URLSearchParams(String(variantUrl).split('?')[1]).get('ids')).toBe('v-1,v-2,v-3')
    expect(new URLSearchParams(String(variantUrl).split('?')[1]).get('pageSize')).toBe('3')
    expect(variantInit).toEqual({ headers: { 'x-om-forbidden-redirect': '0' } })

    const [locationUrl] = mockApiCall.mock.calls[1]
    expect(new URLSearchParams(String(locationUrl).split('?')[1]).get('ids')).toBe('l-1,l-2')
    expect(new URLSearchParams(String(locationUrl).split('?')[1]).get('pageSize')).toBe('2')

    const [warehouseUrl] = mockApiCall.mock.calls[2]
    expect(new URLSearchParams(String(warehouseUrl).split('?')[1]).get('ids')).toBe('w-1,w-2,w-3')
    expect(new URLSearchParams(String(warehouseUrl).split('?')[1]).get('pageSize')).toBe('3')
  })

  it('chunks inputs larger than 100 unique IDs into requests of at most 100 IDs', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `id-${index + 1}`)
    mockApiCall.mockImplementation(async (url: string) => {
      const params = new URLSearchParams(String(url).split('?')[1])
      const chunk = (params.get('ids') ?? '').split(',').filter(Boolean)
      if (url.startsWith('/api/wms/catalog-variant-labels')) {
        return listResult(chunk.map((id) => ({ id, sku: `SKU-${id}` })))
      }
      if (url.startsWith('/api/wms/locations')) {
        return listResult(chunk.map((id) => ({ id, code: `LOC-${id}` })))
      }
      return listResult(chunk.map((id) => ({ id, name: `WH-${id}` })))
    })

    const variantLabels = await resolveCatalogVariantLabels(ids)
    expect(Object.keys(variantLabels)).toHaveLength(205)
    expect(variantLabels['id-1']).toBe('SKU-id-1')
    expect(variantLabels['id-205']).toBe('SKU-id-205')

    const variantChunkSizes = mockApiCall.mock.calls.map(([url]) => {
      const params = new URLSearchParams(String(url).split('?')[1])
      return {
        pageSize: Number(params.get('pageSize')),
        idCount: (params.get('ids') ?? '').split(',').filter(Boolean).length,
      }
    })
    expect(variantChunkSizes).toEqual([
      { pageSize: 100, idCount: 100 },
      { pageSize: 100, idCount: 100 },
      { pageSize: 5, idCount: 5 },
    ])

    mockApiCall.mockClear()
    const locationLabels = await resolveLocationLabels(ids)
    expect(Object.keys(locationLabels)).toHaveLength(205)
    expect(mockApiCall).toHaveBeenCalledTimes(3)
    expect(
      mockApiCall.mock.calls.map(([url]) => Number(new URLSearchParams(String(url).split('?')[1]).get('pageSize'))),
    ).toEqual([100, 100, 5])

    mockApiCall.mockClear()
    const warehouseLabels = await resolveWarehouseLabels(ids)
    expect(Object.keys(warehouseLabels)).toHaveLength(205)
    expect(mockApiCall).toHaveBeenCalledTimes(3)
    expect(
      mockApiCall.mock.calls.map(([url]) => Number(new URLSearchParams(String(url).split('?')[1]).get('pageSize'))),
    ).toEqual([100, 100, 5])
  })

  it('throws ForbiddenError on 403 and respects throwOnFailure on non-403/404 errors', async () => {
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 403,
      response: new Response(null, { status: 403 }),
      result: { error: 'Forbidden', requiredFeatures: ['catalog.products.view'] },
      cacheStatus: null,
    })

    await expect(resolveCatalogVariantLabels(['v-1', 'v-2'])).rejects.toMatchObject({
      name: 'ForbiddenError',
      requiredFeatures: ['catalog.products.view'],
    })

    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      response: new Response(null, { status: 500 }),
      result: null,
      cacheStatus: null,
    })
    await expect(resolveCatalogVariantLabels(['v-1'])).resolves.toEqual({})

    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      response: new Response(null, { status: 500 }),
      result: null,
      cacheStatus: null,
    })
    await expect(resolveCatalogVariantLabels(['v-1'], { throwOnFailure: true })).rejects.toThrow(
      'WMS label lookup failed with HTTP 500',
    )

    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      response: new Response(null, { status: 500 }),
      result: null,
      cacheStatus: null,
    })
    await expect(resolveLocationLabels(['l-1'], { throwOnFailure: true })).rejects.toThrow(
      'WMS label lookup failed with HTTP 500',
    )
  })
})
