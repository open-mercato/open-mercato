jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  BalanceLookupError,
  buildCycleCountScopeQueue,
  fetchBalanceAvailable,
  fetchBalanceOnHand,
  loadInventoryProfileForVariant,
  loadLotOptionsForBalanceLocation,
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

describe('fetchBalanceAvailable', () => {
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
