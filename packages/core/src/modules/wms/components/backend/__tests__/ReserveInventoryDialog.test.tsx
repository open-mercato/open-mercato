/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { buildInventoryMutationReferenceId } from '../../../lib/inventoryMutationUi'
import { ReserveInventoryDialog } from '../ReserveInventoryDialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import {
  loadInventoryProfileForVariant,
  lookupLotIdByNumber,
  resolveLotNumberFromId,
} from '../inventoryMutationLoaders'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

const mockRunMutation = jest.fn()
const mockRetryLastMutation = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
    retryLastMutation: mockRetryLastMutation,
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(),
  readJsonSafe: jest.fn(async () => null),
}))

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}))

type CapturedComboboxProps = {
  loadSuggestions?: (query?: string) => Promise<unknown>
  resolveLabel?: (value: string) => unknown
  allowCustomValues?: boolean
}

// Keyed by placeholder so tests can assert that the `loadSuggestions`/
// `resolveLabel` callbacks a given combobox receives stay referentially
// stable across re-renders that shouldn't affect them (regression coverage
// for the infinite suggestion-refetch loop fixed alongside this test).
const mockComboboxCaptures: Record<string, CapturedComboboxProps> = {}

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({
    placeholder,
    value,
    onChange,
    loadSuggestions,
    resolveLabel,
    allowCustomValues,
  }: {
    placeholder: string
    value: string
    onChange: (v: string) => void
  } & CapturedComboboxProps) => {
    mockComboboxCaptures[placeholder] = { loadSuggestions, resolveLabel, allowCustomValues }
    return (
      <>
        <input
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          data-testid={`combobox-${placeholder}`}
        />
        <input aria-label={`uncommitted ${placeholder}`} />
      </>
    )
  },
}))

jest.mock('../../../lib/inventoryMutationUi', () => ({
  buildInventoryMutationReferenceId: jest.fn(() => 'ref-uuid-001'),
}))

jest.mock('../inventoryMutationLoaders', () => ({
  lookupLotIdByNumber: jest.fn(async () => ({ status: 'not_found' })),
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadInventoryProfileForVariant: jest.fn(async () => null),
  loadLotNumberOptions: jest.fn(async () => [
    { value: 'LOT-A', label: 'LOT-A · exp 2026-12-31' },
  ]),
  loadLotOptions: jest.fn(async () => [
    { value: '4b5a7a52-6f0c-4c55-9f0e-1f6f3c2d9a10', label: 'LOT-A · exp 2026-12-31' },
  ]),
  loadWarehouseOptions: jest.fn(async () => []),
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveLotNumberFromId: jest.fn(async () => null),
  resolveWarehouseLabel: jest.fn(async () => null),
}))

const mockedLoadInventoryProfileForVariant = loadInventoryProfileForVariant as jest.MockedFunction<
  typeof loadInventoryProfileForVariant
>
const mockedRaiseCrudError = raiseCrudError as jest.MockedFunction<typeof raiseCrudError>
const mockedLookupLotIdByNumber = lookupLotIdByNumber as jest.MockedFunction<
  typeof lookupLotIdByNumber
>
const mockedResolveLotNumberFromId = resolveLotNumberFromId as jest.MockedFunction<
  typeof resolveLotNumberFromId
>

const buildAccess = (overrides: Record<string, unknown> = {}) => ({
  loading: false,
  organizationId: 'org-uuid-1',
  tenantId: 'tenant-uuid-1',
  userId: 'user-uuid-1',
  scopeReady: true,
  canAdjust: true,
  canReceive: true,
  canReserve: true,
  canCycleCount: true,
  canImport: true,
  canMove: true,
  canRelease: true,
  ...overrides,
})

describe('ReserveInventoryDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedLoadInventoryProfileForVariant.mockResolvedValue(null)
    for (const key of Object.keys(mockComboboxCaptures)) delete mockComboboxCaptures[key]
  })

  it('renders without crashing when open', () => {
    const { container } = render(
      <ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />,
    )
    expect(container).toBeTruthy()
  })

  it('shows the dialog title', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.getByText('Reserve inventory')).toBeTruthy()
  })

  it('does not render content when closed', () => {
    render(
      <ReserveInventoryDialog open={false} onOpenChange={jest.fn()} access={buildAccess()} />,
    )
    expect(screen.queryByText('Reserve inventory')).toBeNull()
  })

  it('shows Warehouse and Variant comboboxes and Quantity input', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.getByPlaceholderText('Select warehouse…')).toBeTruthy()
    expect(screen.getByPlaceholderText('Search SKU or name…')).toBeTruthy()
    expect(screen.getByText('Quantity')).toBeTruthy()
  })

  it('quantity input defaults to 1', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    const input = screen.getByDisplayValue('1') as HTMLInputElement
    expect(input).toBeTruthy()
    expect(input.type).toBe('number')
  })

  it('shows the Reserve submit button', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.getByRole('button', { name: /Reserve/ })).toBeTruthy()
  })

  it('shows Cancel button', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
  })

  it('shows warehouse required error when submitted without warehouse', async () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(await screen.findByText('Select a warehouse.')).toBeTruthy()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('shows variant required error when submitted without variant but with warehouse', async () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
      target: { value: 'wh-uuid-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(await screen.findByText('Select a variant.')).toBeTruthy()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('shows quantity error when quantity is zero', async () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
      target: { value: 'wh-uuid-1' },
    })
    fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
      target: { value: 'var-uuid-1' },
    })
    fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(await screen.findByText('Enter a positive quantity.')).toBeTruthy()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('calls runMutation with correct payload when form is valid', async () => {
    mockRunMutation.mockResolvedValue(undefined)

    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
      target: { value: 'wh-uuid-1' },
    })
    fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
      target: { value: 'var-uuid-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await screen.findByRole('button', { name: /Reserve/ })

    expect(mockRunMutation).toHaveBeenCalledTimes(1)
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload).toMatchObject({
      organizationId: 'org-uuid-1',
      tenantId: 'tenant-uuid-1',
      warehouseId: 'wh-uuid-1',
      catalogVariantId: 'var-uuid-1',
      quantity: 1,
      sourceType: 'manual',
      sourceId: 'ref-uuid-001',
    })
  })

  // Regression coverage for #4103: reserving more than the available quantity
  // (409 insufficient_stock) must surface a visible error, not fail silently.
  it('shows a flash error when the reservation mutation rejects', async () => {
    mockRunMutation.mockRejectedValue(
      new Error('Not enough available stock to fulfil this reservation.'),
    )

    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
      target: { value: 'wh-uuid-1' },
    })
    fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
      target: { value: 'var-uuid-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith(
        'Not enough available stock to fulfil this reservation.',
        'error',
      ),
    )
    // Dialog stays open and re-enables the submit button so the user can retry.
    expect(screen.getByText('Reserve inventory')).toBeTruthy()
  })

  it('reuses the manual source for a retry after a lost response', async () => {
    mockRunMutation.mockRejectedValueOnce(new Error('Response lost')).mockResolvedValueOnce(undefined)
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()}
      initialWarehouseId="wh-1" initialCatalogVariantId="variant-1" />)
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Response lost', 'error'))
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(2))
    expect(mockRunMutation.mock.calls[1][0].mutationPayload).toEqual(mockRunMutation.mock.calls[0][0].mutationPayload)
    expect(buildInventoryMutationReferenceId).toHaveBeenCalledTimes(1)
  })

  it('does not include lotId in payload when lot is not selected', async () => {
    mockRunMutation.mockResolvedValue(undefined)

    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

    fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
      target: { value: 'wh-uuid-1' },
    })
    fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
      target: { value: 'var-uuid-1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await screen.findByRole('button', { name: /Reserve/ })

    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload).not.toHaveProperty('lotId')
  })

  it('submits the lot ID when a lot suggestion is selected', async () => {
    mockRunMutation.mockResolvedValue(undefined)

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    const lotField = await screen.findByPlaceholderText('Any lot (system selects)…')
    const { loadSuggestions, resolveLabel } = mockComboboxCaptures['Any lot (system selects)…']
    const [lotOption] = (await loadSuggestions?.()) as Array<{ value: string; label: string }>
    expect(lotOption.label).toBe('LOT-A · exp 2026-12-31')
    expect(await resolveLabel?.(lotOption.value)).toBe('LOT-A · exp 2026-12-31')

    fireEvent.change(lotField, { target: { value: lotOption.value } })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload.lotId).toBe('4b5a7a52-6f0c-4c55-9f0e-1f6f3c2d9a10')
    expect(mockedLookupLotIdByNumber).not.toHaveBeenCalled()
  })

  it('lets typed lot text reach the dialog instead of discarding it', () => {
    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-uuid-1"
      />,
    )
    expect(mockComboboxCaptures['Any lot (system selects)…'].allowCustomValues).not.toBe(false)
  })

  it('submits the ID of the lot whose number is typed without picking the suggestion', async () => {
    mockRunMutation.mockResolvedValue(undefined)
    mockedLookupLotIdByNumber.mockResolvedValue({
      status: 'found',
      lotId: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
    })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'LOT-B' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockedLookupLotIdByNumber).toHaveBeenCalledWith('var-uuid-1', 'LOT-B')
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload.lotId).toBe('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f')
  })

  it('shows a lot field error instead of reserving when the typed lot number does not exist', async () => {
    mockedLookupLotIdByNumber.mockResolvedValue({ status: 'not_found' })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'LOT-MISSING' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(
      await screen.findByText('No lot with this number exists for the selected variant.'),
    ).toBeTruthy()
    expect(mockedLookupLotIdByNumber).toHaveBeenCalledWith('var-uuid-1', 'LOT-MISSING')
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('submits a typed lot number that the field has not committed yet', async () => {
    mockRunMutation.mockResolvedValue(undefined)
    mockedLookupLotIdByNumber.mockResolvedValue({
      status: 'found',
      lotId: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
    })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.input(screen.getByLabelText('uncommitted Any lot (system selects)…'), {
      target: { value: 'LOT-B' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockedLookupLotIdByNumber).toHaveBeenCalledWith('var-uuid-1', 'LOT-B')
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload.lotId).toBe('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f')
  })

  it('shows a lot field error when an uncommitted typed lot number does not exist', async () => {
    mockedLookupLotIdByNumber.mockResolvedValue({ status: 'not_found' })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.input(screen.getByLabelText('uncommitted Any lot (system selects)…'), {
      target: { value: 'LOT-MISSING' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(
      await screen.findByText('No lot with this number exists for the selected variant.'),
    ).toBeTruthy()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('keeps the lot field error visible when a delayed blur commit fires for the same unknown text', async () => {
    mockedLookupLotIdByNumber.mockResolvedValue({ status: 'not_found' })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.input(screen.getByLabelText('uncommitted Any lot (system selects)…'), {
      target: { value: 'LOT-MISSING' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    expect(
      await screen.findByText('No lot with this number exists for the selected variant.'),
    ).toBeTruthy()

    // Simulate ComboboxInput's delayed blur commit firing after validation already failed
    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'LOT-MISSING' },
    })
    expect(
      screen.getByText('No lot with this number exists for the selected variant.'),
    ).toBeTruthy()

    // Editing to a different value clears the error
    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'LOT-B' },
    })
    expect(
      screen.queryByText('No lot with this number exists for the selected variant.'),
    ).toBeNull()
  })

  it('reports a failed lot lookup as a reservation failure instead of a missing lot', async () => {
    const failedResponse = new Response(null, { status: 500 })
    mockedLookupLotIdByNumber.mockResolvedValue({ status: 'failed', response: failedResponse })
    mockedRaiseCrudError.mockRejectedValue(new Error('Failed to reserve inventory.'))

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'LOT-B' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith('Failed to reserve inventory.', 'error'),
    )
    expect(mockedRaiseCrudError).toHaveBeenCalledWith(failedResponse, 'Failed to reserve inventory.')
    expect(
      screen.queryByText('No lot with this number exists for the selected variant.'),
    ).toBeNull()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('reports an inconclusive lot lookup as a reservation failure instead of a missing lot', async () => {
    mockedLookupLotIdByNumber.mockResolvedValue({ status: 'inconclusive' })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Any lot (system selects)…'), {
      target: { value: 'L1' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith('Failed to reserve inventory.', 'error'),
    )
    expect(
      screen.queryByText('No lot with this number exists for the selected variant.'),
    ).toBeNull()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('submits the suggestion ID when the uncommitted text equals that suggestion label', async () => {
    mockRunMutation.mockResolvedValue(undefined)

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    await mockComboboxCaptures['Any lot (system selects)…'].loadSuggestions?.()
    fireEvent.input(screen.getByLabelText('uncommitted Any lot (system selects)…'), {
      target: { value: 'LOT-A · exp 2026-12-31' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockedLookupLotIdByNumber).not.toHaveBeenCalled()
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload.lotId).toBe('4b5a7a52-6f0c-4c55-9f0e-1f6f3c2d9a10')
  })

  it('does not match typed text against lot labels loaded for a previous variant', async () => {
    mockRunMutation.mockResolvedValue(undefined)
    mockedLookupLotIdByNumber.mockResolvedValue({
      status: 'found',
      lotId: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
    })

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    await mockComboboxCaptures['Any lot (system selects)…'].loadSuggestions?.()
    fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
      target: { value: 'var-uuid-2' },
    })
    fireEvent.input(screen.getByLabelText('uncommitted Any lot (system selects)…'), {
      target: { value: 'LOT-A · exp 2026-12-31' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockedLookupLotIdByNumber).toHaveBeenCalledWith('var-uuid-2', 'LOT-A · exp 2026-12-31')
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload.lotId).toBe('7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f')
  })

  it('does not look up typed lot text as a lot ID when resolving its label', async () => {
    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    const { resolveLabel } = mockComboboxCaptures['Any lot (system selects)…']
    expect(await resolveLabel?.('LOT-B')).toBe('LOT-B')
    expect(mockedResolveLotNumberFromId).not.toHaveBeenCalled()
  })

  it('shows lot field after variant is selected', () => {
    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="var-uuid-1"
      />,
    )
    expect(screen.getByPlaceholderText('Any lot (system selects)…')).toBeTruthy()
  })

  it('keeps the lot optional for a lot-tracked variant so the system can allocate by strategy', async () => {
    mockedLoadInventoryProfileForVariant.mockResolvedValue({ track_lot: true, track_serial: false })
    mockRunMutation.mockResolvedValue(undefined)

    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
        initialCatalogVariantId="var-uuid-1"
      />,
    )

    await waitFor(() => expect(mockedLoadInventoryProfileForVariant).toHaveBeenCalledWith('var-uuid-1'))
    await act(async () => {
      await mockedLoadInventoryProfileForVariant.mock.results[0]?.value
    })
    const lotField = screen
      .getByPlaceholderText('Any lot (system selects)…')
      .closest('[data-slot="form-field"]')
    expect(lotField?.querySelector('label')?.textContent).toBe('Lot (optional)')

    fireEvent.click(screen.getByRole('button', { name: /Reserve/ }))

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Select a lot for this variant.')).toBeNull()
    const callArg = mockRunMutation.mock.calls[0][0] as {
      mutationPayload: Record<string, unknown>
    }
    expect(callArg.mutationPayload).toMatchObject({
      warehouseId: 'wh-uuid-1',
      catalogVariantId: 'var-uuid-1',
    })
    expect(callArg.mutationPayload).not.toHaveProperty('lotId')
  })

  it('hides lot field when no variant is selected', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.queryByPlaceholderText('Any lot (system selects)…')).toBeNull()
  })

  it('accepts initialWarehouseId and initialCatalogVariantId props', () => {
    render(
      <ReserveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-preset"
        initialCatalogVariantId="var-uuid-preset"
      />,
    )
    expect(screen.getByDisplayValue('wh-uuid-preset')).toBeTruthy()
    expect(screen.getByDisplayValue('var-uuid-preset')).toBeTruthy()
  })

  it('calls onOpenChange(false) when Cancel is clicked', () => {
    const onOpenChange = jest.fn()
    render(
      <ReserveInventoryDialog open onOpenChange={onOpenChange} access={buildAccess()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('shows Reservation type select with manual option selected by default', () => {
    render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    expect(screen.getByText('Reservation type')).toBeTruthy()
    expect(screen.getAllByText('Manual hold').length).toBeGreaterThan(0)
  })

  // Regression coverage for the infinite suggestion-refetch loop: warehouse
  // and variant suggestion/label callbacks must keep the same reference
  // across unrelated re-renders, otherwise ComboboxInput re-triggers its
  // suggestion-loading effect on every keystroke/selection.
  describe('combobox suggestion loader stability', () => {
    it('keeps the Warehouse loadSuggestions/resolveLabel stable across an unrelated re-render', () => {
      render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

      const before = mockComboboxCaptures['Select warehouse…']
      expect(before.loadSuggestions).toBeInstanceOf(Function)
      expect(before.resolveLabel).toBeInstanceOf(Function)

      fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '5' } })

      const after = mockComboboxCaptures['Select warehouse…']
      expect(after.loadSuggestions).toBe(before.loadSuggestions)
      expect(after.resolveLabel).toBe(before.resolveLabel)
    })

    it('keeps the SKU loadSuggestions/resolveLabel stable after selecting a warehouse', () => {
      render(<ReserveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)

      const before = mockComboboxCaptures['Search SKU or name…']
      expect(before.loadSuggestions).toBeInstanceOf(Function)
      expect(before.resolveLabel).toBeInstanceOf(Function)

      fireEvent.change(screen.getByPlaceholderText('Select warehouse…'), {
        target: { value: 'wh-uuid-1' },
      })

      const after = mockComboboxCaptures['Search SKU or name…']
      expect(after.loadSuggestions).toBe(before.loadSuggestions)
      expect(after.resolveLabel).toBe(before.resolveLabel)
    })

    it('reuses the Lot loadSuggestions while the variant is unchanged, but refreshes it once the variant changes', () => {
      render(
        <ReserveInventoryDialog
          open
          onOpenChange={jest.fn()}
          access={buildAccess()}
          initialCatalogVariantId="var-uuid-1"
        />,
      )

      const beforeLot = mockComboboxCaptures['Any lot (system selects)…']
      expect(beforeLot.loadSuggestions).toBeInstanceOf(Function)

      fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '3' } })
      const afterUnrelatedChange = mockComboboxCaptures['Any lot (system selects)…']
      expect(afterUnrelatedChange.loadSuggestions).toBe(beforeLot.loadSuggestions)

      fireEvent.change(screen.getByPlaceholderText('Search SKU or name…'), {
        target: { value: 'var-uuid-2' },
      })
      const afterVariantChange = mockComboboxCaptures['Any lot (system selects)…']
      expect(afterVariantChange.loadSuggestions).not.toBe(beforeLot.loadSuggestions)
    })
  })
})
