/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor } from '@testing-library/react'
import { useWmsInventoryMutationAccess } from '../useWmsInventoryMutationAccess'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1', tenantId: 'tenant-1' }),
}))

const mockApiCall = apiCall as jest.Mock

describe('useWmsInventoryMutationAccess', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
  })

  it('requests wms.manage_locations so canManageLocations can ever be true', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: ['wms.manage_locations'], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))

    const [, options] = mockApiCall.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body.features).toContain('wms.manage_locations')

    // Regression check for #4106: canManageLocations must be derivable from the
    // feature check response — it was always false before because the feature
    // was never included in the request payload above.
    expect(result.current.canManageLocations).toBe(true)
  })

  it('resolves canManageLocations to false when the feature is not granted', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: [], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.canManageLocations).toBe(false)
  })

  it('requests wms.manage_warehouses so canManageWarehouses can ever be true', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: ['wms.manage_warehouses'], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))

    const [, options] = mockApiCall.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body.features).toContain('wms.manage_warehouses')

    // canManageWarehouses had the same latent bug as #4106's canManageLocations:
    // it was always false because the feature was never requested above.
    expect(result.current.canManageWarehouses).toBe(true)
  })

  it('resolves canManageWarehouses to false when the feature is not granted', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: [], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.canManageWarehouses).toBe(false)
  })

  it('requests wms.manage_zones so canManageZones can ever be true (#4102 follow-up)', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: ['wms.manage_zones'], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))

    const [, options] = mockApiCall.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body.features).toContain('wms.manage_zones')
    expect(result.current.canManageZones).toBe(true)
  })

  it('resolves canManageZones to false when the feature is not granted', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { granted: [], userId: 'user-1' } })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.canManageZones).toBe(false)
  })

  it('requests manage_asn and manage_putaway for inbound UI gates', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: { granted: ['wms.manage_asn', 'wms.manage_putaway'], userId: 'user-1' },
    })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))

    const [, options] = mockApiCall.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body.features).toContain('wms.manage_asn')
    expect(body.features).toContain('wms.manage_putaway')
    expect(result.current.canManageAsn).toBe(true)
    expect(result.current.canManagePutaway).toBe(true)
  })

  it('requests pick and pack features for the fulfillment queues', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        granted: ['wms.execute_picks', 'wms.manage_packing', 'wms.print_labels', 'wms.manage_pick_waves'],
        userId: 'user-1',
      },
    })
    const { result } = renderHook(() => useWmsInventoryMutationAccess())

    await waitFor(() => expect(result.current.loading).toBe(false))

    const [, options] = mockApiCall.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body.features).toEqual(expect.arrayContaining([
      'wms.manage_pick_waves',
      'wms.execute_picks',
      'wms.manage_packing',
      'wms.print_labels',
    ]))
    expect(result.current.canExecutePicks).toBe(true)
    expect(result.current.canManagePacking).toBe(true)
    expect(result.current.canPrintLabels).toBe(true)
    expect(result.current.canManagePickWaves).toBe(true)
  })
})
