/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor } from '@testing-library/react'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { useAsnDetailLabelCache } from '../asnReceivingLinesLoader'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))

const resolveCatalogVariantLabels = jest.fn()
const resolveWarehouseLabel = jest.fn()
const resolveLocationLabels = jest.fn()

jest.mock('../inventoryMutationLoaders', () => ({
  resolveCatalogVariantLabels: (...args: unknown[]) => resolveCatalogVariantLabels(...args),
  resolveWarehouseLabel: (...args: unknown[]) => resolveWarehouseLabel(...args),
  resolveLocationLabels: (...args: unknown[]) => resolveLocationLabels(...args),
}))

const VARIANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VARIANT_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LOCATION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const LOCATION_ID_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

describe('useAsnDetailLabelCache', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveWarehouseLabel.mockResolvedValue(null)
    resolveLocationLabels.mockResolvedValue({})
    resolveCatalogVariantLabels.mockResolvedValue({})
  })

  it('looks up a missing variant once when the catalog returns an empty result', async () => {
    const line = { catalog_variant_id: VARIANT_ID, target_staging_location_id: null }
    const { rerender } = renderHook(
      ({ lines }) => useAsnDetailLabelCache({ warehouseId: null, lines }),
      { initialProps: { lines: [line] } },
    )

    await waitFor(() => expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1))

    for (let attempt = 0; attempt < 5; attempt += 1) {
      rerender({ lines: [{ ...line }] })
    }

    await waitFor(() => expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1))
    expect(resolveCatalogVariantLabels).toHaveBeenCalledWith([VARIANT_ID], { throwOnFailure: true })
    expect(resolveLocationLabels).not.toHaveBeenCalled()
    expect(resolveWarehouseLabel).not.toHaveBeenCalled()
  })

  it('treats a catalog permission error as a resolved miss', async () => {
    resolveCatalogVariantLabels.mockRejectedValue(new ForbiddenError('Forbidden'))
    const line = { catalog_variant_id: VARIANT_ID, target_staging_location_id: null }
    const { result, rerender } = renderHook(
      ({ lines }) => useAsnDetailLabelCache({ warehouseId: null, lines }),
      { initialProps: { lines: [line] } },
    )

    await waitFor(() => expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1))
    rerender({ lines: [{ ...line }] })
    await waitFor(() => expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1))
    expect(result.current[VARIANT_ID]).toBeUndefined()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('reports a rejected lookup and retries only the failed batch when lines refetch', async () => {
    const failure = new Error('[internal] Location labels unavailable')
    resolveCatalogVariantLabels.mockResolvedValue({
      [VARIANT_ID]: 'SKU-1',
      [VARIANT_ID_2]: 'SKU-2',
    })
    resolveLocationLabels
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ [LOCATION_ID]: 'DOCK-01', [LOCATION_ID_2]: 'STG-02' })
    const lines = [
      { catalog_variant_id: VARIANT_ID, target_staging_location_id: LOCATION_ID },
      { catalog_variant_id: VARIANT_ID_2, target_staging_location_id: LOCATION_ID_2 },
    ]
    const { result, rerender } = renderHook(
      ({ linesUpdatedAt }) => useAsnDetailLabelCache({ lines, linesUpdatedAt }),
      { initialProps: { linesUpdatedAt: 1 } },
    )

    await waitFor(() => expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'wms', code: 'wms.asn_label_lookup_failed',
    }))
    expect(result.current[VARIANT_ID]).toBe('SKU-1')
    expect(result.current[VARIANT_ID_2]).toBe('SKU-2')
    expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1)
    expect(resolveCatalogVariantLabels).toHaveBeenCalledWith([VARIANT_ID, VARIANT_ID_2], { throwOnFailure: true })
    expect(resolveLocationLabels).toHaveBeenCalledTimes(1)
    expect(resolveLocationLabels).toHaveBeenCalledWith([LOCATION_ID, LOCATION_ID_2], { throwOnFailure: true })

    rerender({ linesUpdatedAt: 2 })
    await waitFor(() => expect(result.current[LOCATION_ID]).toBe('DOCK-01'))
    expect(result.current[LOCATION_ID_2]).toBe('STG-02')
    expect(resolveCatalogVariantLabels).toHaveBeenCalledTimes(1)
    expect(resolveLocationLabels).toHaveBeenCalledTimes(2)
  })
})
