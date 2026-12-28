/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { buildInventoryMutationReferenceId } from '../../../lib/inventoryMutationUi'
import { MoveInventoryDialog } from '../MoveInventoryDialog'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, unknown>) => {
    if (!params) return fallback
    return Object.entries(params).reduce(
      (text, [key, value]) => text.replace(`{${key}}`, String(value)),
      fallback,
    )
  },
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const mockRunMutation = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => mockRunMutation(...args),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
}))

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}))

const comboboxLoaders = new Map<string, (query?: string) => Promise<Array<{ value: string; label: string }>>>()

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
    loadSuggestions,
  }: {
    placeholder: string
    value: string
    onChange: (v: string) => void
    loadSuggestions?: (query?: string) => Promise<Array<{ value: string; label: string }>>
  }) => {
    if (loadSuggestions) comboboxLoaders.set(placeholder, loadSuggestions)
    return (
      <input
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid={`combobox-${placeholder}`}
      />
    )
  },
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ value, onValueChange }: { value?: string; onValueChange: (next: string) => void }) => (
    <select aria-label="reason" value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      <option value="" />
      <option value="transfer">transfer</option>
    </select>
  ),
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}))

jest.mock('../../../lib/inventoryMutationUi', () => ({
  buildInventoryMutationReferenceId: jest.fn(() => 'ref-001'),
  parseInventoryQuantity: (value: number) => value,
}))

const mockFetchBalanceAvailable = jest.fn()
const mockFetchLocationCapacitySnapshot = jest.fn()
const mockLoadLocationOptions = jest.fn(async () => [])

jest.mock('../inventoryMutationLoaders', () => ({
  BalanceLookupError: class BalanceLookupError extends Error {},
  fetchBalanceAvailable: (...args: unknown[]) => mockFetchBalanceAvailable(...args),
  fetchLocationCapacitySnapshot: (...args: unknown[]) => mockFetchLocationCapacitySnapshot(...args),
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadLocationOptions: (...args: unknown[]) => mockLoadLocationOptions(...args),
  loadWarehouseOptions: jest.fn(async () => []),
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveLocationLabel: jest.fn(async () => null),
  resolveWarehouseLabel: jest.fn(async () => null),
}))

const buildAccess = (overrides: Record<string, unknown> = {}) => ({
  loading: false,
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  scopeReady: true,
  canAdjust: true,
  canReceive: true,
  canCycleCount: true,
  canImport: true,
  canMove: true,
  canRelease: true,
  ...overrides,
})

describe('MoveInventoryDialog destination capacity preview', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFetchBalanceAvailable.mockResolvedValue(10)
    mockFetchLocationCapacitySnapshot.mockResolvedValue({ capacityUnits: 100, totalOnHand: 80 })
  })

  it('does not show the destination preview until a destination location is selected', () => {
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
      />,
    )
    expect(screen.queryByText('Destination current stock')).toBeNull()
  })

  it('shows destination capacity usage once a destination location is selected', async () => {
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Select destination location'), {
      target: { value: 'loc-to' },
    })

    await waitFor(() => {
      expect(mockFetchLocationCapacitySnapshot).toHaveBeenCalledWith({
        warehouseId: 'wh-1',
        locationId: 'loc-to',
      })
    })

    expect(await screen.findByText('Destination current stock')).toBeTruthy()
    expect(await screen.findByText('80 / 100 units used · 20 remaining')).toBeTruthy()
  })

  it('warns when the destination capacity would be exceeded by the move quantity', async () => {
    mockFetchLocationCapacitySnapshot.mockResolvedValue({ capacityUnits: 100, totalOnHand: 95 })

    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Select destination location'), {
      target: { value: 'loc-to' },
    })
    await screen.findByText('Destination current stock')

    const quantityInput = screen.getByDisplayValue('1')
    fireEvent.change(quantityInput, { target: { value: '8' } })

    expect(
      await screen.findByText('This move would exceed the destination capacity by 3 unit(s).'),
    ).toBeTruthy()
  })

  it('does not warn when the destination has no capacity limit configured', async () => {
    mockFetchLocationCapacitySnapshot.mockResolvedValue({ capacityUnits: null, totalOnHand: 0 })

    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Select destination location'), {
      target: { value: 'loc-to' },
    })

    expect(await screen.findByText('No capacity limit set for this location.')).toBeTruthy()
    expect(screen.queryByText(/would exceed the destination capacity/)).toBeNull()
  })
})

describe('MoveInventoryDialog source lot after a variant change', () => {
  const variantA = '11111111-1111-4111-8111-111111111111'
  const variantB = '22222222-2222-4222-8222-222222222222'
  const warehouseId = '33333333-3333-4333-8333-333333333333'
  const fromLocationId = '44444444-4444-4444-8444-444444444444'
  const toLocationId = '55555555-5555-4555-8555-555555555555'
  const lotId = '66666666-6666-4666-8666-666666666666'

  beforeEach(() => {
    jest.clearAllMocks()
    mockFetchBalanceAvailable.mockResolvedValue(10)
    mockFetchLocationCapacitySnapshot.mockResolvedValue({ capacityUnits: null, totalOnHand: 0 })
    mockRunMutation.mockResolvedValue({})
  })

  const renderFromLotRow = (serialNumber?: string) =>
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId={variantA}
        initialWarehouseId={warehouseId}
        initialFromLocationId={fromLocationId}
        initialLotId={lotId}
        initialSerialNumber={serialNumber}
      />,
    )

  const submitMove = async () => {
    fireEvent.change(screen.getByPlaceholderText('Select destination location'), {
      target: { value: toLocationId },
    })
    fireEvent.change(screen.getByLabelText('reason'), { target: { value: 'transfer' } })
    fireEvent.click(screen.getByTestId('wms-inventory-move-submit'))
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    const [callArg] = mockRunMutation.mock.calls[0] as [{ mutationPayload: Record<string, unknown> }]
    return callArg.mutationPayload
  }

  it('previews and submits the selected serial, retaining it and the reference on retry', async () => {
    mockRunMutation.mockRejectedValueOnce(new Error('Response lost'))
    renderFromLotRow('SN-123')
    await waitFor(() => expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ catalogVariantId: variantA, lotId, serialNumber: 'SN-123' }),
    ))
    expect(screen.getByText(/SN-123/)).toBeInTheDocument()
    const first = await submitMove()
    expect(first).toMatchObject({ serialNumber: 'SN-123', lotId, fromLocationId, requireDistinctLocations: true })
    await waitFor(() => expect(screen.getByTestId('wms-inventory-move-submit')).toBeEnabled())
    fireEvent.click(screen.getByTestId('wms-inventory-move-submit'))
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(2))
    expect(mockRunMutation.mock.calls[1][0].mutationPayload).toEqual(first)
    expect(buildInventoryMutationReferenceId).toHaveBeenCalledTimes(1)
  })

  it('preserves a valid quantity typed before the source preview settles', async () => {
    let finishPreview!: (available: number) => void
    mockFetchBalanceAvailable.mockReturnValueOnce(new Promise<number>((resolve) => { finishPreview = resolve }))
    renderFromLotRow()
    fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '8' } })
    await act(async () => finishPreview(10))
    expect(await submitMove()).toMatchObject({ quantity: 8 })
  })

  it('blocks a stale serial selection when the source lookup fails', async () => {
    mockFetchBalanceAvailable.mockRejectedValueOnce(new Error('Missing source'))
    renderFromLotRow('SN-123')
    expect(await screen.findByText('Failed to load available quantity.')).toBeInTheDocument()
    expect(screen.getByTestId('wms-inventory-move-submit')).toBeDisabled()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('drops the serial when a different source location is selected', async () => {
    renderFromLotRow('SN-123')
    fireEvent.change(screen.getByPlaceholderText('Select source location'), { target: { value: variantB } })
    const payload = await submitMove()
    expect(payload).not.toHaveProperty('serialNumber')
    expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(expect.objectContaining({ locationId: variantB, serialNumber: null }))
  })

  it('stops previewing the lot once a different variant is selected', async () => {
    renderFromLotRow()
    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantA, lotId }),
      )
    })
    mockFetchBalanceAvailable.mockClear()

    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
      target: { value: variantB },
    })

    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantB }),
      )
    })
    expect(mockFetchBalanceAvailable.mock.calls.at(-1)?.[0]?.lotId).toBeUndefined()
  })

  it('does not submit the lot of the original variant after the variant changes', async () => {
    renderFromLotRow()
    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
      target: { value: variantB },
    })
    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantB }),
      )
    })

    const payload = await submitMove()
    expect(payload).toMatchObject({ catalogVariantId: variantB })
    expect(payload).not.toHaveProperty('lotId')
  })

  it('keeps the lot when the variant it was opened for is still selected', async () => {
    renderFromLotRow()
    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantA, lotId }),
      )
    })

    const payload = await submitMove()
    expect(payload).toMatchObject({ catalogVariantId: variantA, lotId })
  })

  it('uses the lot again when the original variant is selected back', async () => {
    renderFromLotRow()
    const variantInput = screen.getByPlaceholderText('Search variant or SKU')
    fireEvent.change(variantInput, { target: { value: variantB } })
    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantB }),
      )
    })
    mockFetchBalanceAvailable.mockClear()

    fireEvent.change(variantInput, { target: { value: variantA } })
    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ catalogVariantId: variantA, lotId }),
      )
    })

    const payload = await submitMove()
    expect(payload).toMatchObject({ catalogVariantId: variantA, lotId })
  })

  it('keeps inactive locations available as move sources while excluding them as move destinations (#12066)', async () => {
    comboboxLoaders.clear()
    mockLoadLocationOptions.mockClear()
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="11111111-1111-4111-8111-111111111111"
      />,
    )

    const loadSource = comboboxLoaders.get('Select source location')
    const loadDestination = comboboxLoaders.get('Select destination location')
    expect(loadSource).toBeDefined()
    expect(loadDestination).toBeDefined()

    await loadSource!('BIN')
    expect(mockLoadLocationOptions).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'BIN',
      { inactiveLabel: 'Inactive' },
    )

    await loadDestination!('BIN')
    expect(mockLoadLocationOptions).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'BIN',
      { activeOnly: true },
    )
  })
})

describe('MoveInventoryDialog reason validation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFetchBalanceAvailable.mockResolvedValue(10)
    mockFetchLocationCapacitySnapshot.mockResolvedValue({ capacityUnits: null, totalOnHand: 0 })
  })

  it('shows a localized error instead of the raw enum message when no reason is selected', async () => {
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="11111111-1111-4111-8111-111111111111"
        initialWarehouseId="22222222-2222-4222-8222-222222222222"
        initialFromLocationId="33333333-3333-4333-8333-333333333333"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Select destination location'), {
      target: { value: '44444444-4444-4444-8444-444444444444' },
    })
    fireEvent.click(screen.getByTestId('wms-inventory-move-submit'))

    expect(await screen.findByText('Reason is required.')).toBeTruthy()
    expect(screen.queryByText(/Invalid option/)).toBeNull()
  })

  it('shows localized errors for every empty picker instead of raw zod messages', async () => {
    render(<MoveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.click(screen.getByTestId('wms-inventory-move-submit'))

    expect(await screen.findByText('Variant is required.')).toBeTruthy()
    expect(screen.getByText('Warehouse is required.')).toBeTruthy()
    expect(screen.getByText('Source location is required.')).toBeTruthy()
    expect(screen.getByText('Destination location is required.')).toBeTruthy()
    expect(screen.getByText('Reason is required.')).toBeTruthy()
    expect(screen.queryByText(/Invalid UUID/)).toBeNull()
    expect(screen.queryByText(/Invalid option/)).toBeNull()
  })
})

describe('MoveInventoryDialog initial quantity', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFetchLocationCapacitySnapshot.mockResolvedValue(null)
  })

  const renderPutaway = () =>
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
        initialLotId="lot-1"
        initialQuantity={3}
      />,
    )

  it('proposes the initial quantity and previews the lot', async () => {
    mockFetchBalanceAvailable.mockResolvedValue(10)
    renderPutaway()

    await waitFor(() =>
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(expect.objectContaining({ lotId: 'lot-1' })),
    )
    expect(screen.getByDisplayValue('3')).toBeTruthy()
  })

  it('caps the initial quantity at the available quantity', async () => {
    mockFetchBalanceAvailable.mockResolvedValue(2)
    renderPutaway()

    expect(await screen.findByDisplayValue('2')).toBeTruthy()
  })

  it('looks up the exact serial and lot bucket for the received unit', async () => {
    render(
      <MoveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-1"
        initialWarehouseId="wh-1"
        initialFromLocationId="loc-from"
        initialLotId="lot-1"
        initialSerialNumber="SN-1"
      />,
    )

    await waitFor(() => {
      expect(mockFetchBalanceAvailable).toHaveBeenCalledWith(
        expect.objectContaining({ lotId: 'lot-1', serialNumber: 'SN-1' }),
      )
    })
  })
})
