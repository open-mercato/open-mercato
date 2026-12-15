/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ReceiveInventoryDialog } from '../ReceiveInventoryDialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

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

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: mockRunMutation,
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

jest.mock('../../../lib/inventoryMutationUi', () => ({
  buildInventoryMutationReferenceId: jest.fn(() => 'ref-001'),
}))

const mockLoadLocationOptions = jest.fn(async () => [])

jest.mock('../inventoryMutationLoaders', () => ({
  loadCatalogVariantOptions: jest.fn(async () => []),
  loadInventoryProfileForVariant: jest.fn(async () => null),
  loadLocationOptions: (...args: unknown[]) => mockLoadLocationOptions(...args),
  loadLotNumberOptions: jest.fn(async () => []),
  loadWarehouseOptions: jest.fn(async () => []),
  resolveCatalogVariantLabel: jest.fn(async () => null),
  resolveLocationLabel: jest.fn(async () => null),
  resolveLotNumberFromId: jest.fn(async () => null),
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

describe('ReceiveInventoryDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders without crashing when open', () => {
    const { container } = render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )
    expect(container).toBeTruthy()
  })

  it('shows the dialog title', () => {
    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )
    expect(screen.getByText('Receive inventory (no ASN)')).toBeTruthy()
  })

  it('does not render when closed', () => {
    render(
      <ReceiveInventoryDialog
        open={false}
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )
    expect(screen.queryByText('Receive inventory (no ASN)')).toBeNull()
  })

  it('shows the quantity label and defaults to 1', () => {
    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )
    expect(screen.getByText('Quantity received')).toBeTruthy()
    const textboxes = screen.getAllByRole('textbox')
    const quantityTextbox = textboxes.find(
      (el) => (el as HTMLInputElement).value === '1',
    )
    expect(quantityTextbox).toBeTruthy()
  })

  it('shows the submit button', () => {
    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )
    expect(screen.getByRole('button', { name: 'Receive' })).toBeTruthy()
  })

  it('accepts initialCatalogVariantId prop without crashing', () => {
    const { container } = render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialCatalogVariantId="variant-uuid-1"
        initialWarehouseId="wh-uuid-1"
      />,
    )
    expect(container).toBeTruthy()
  })

  // Regression coverage for #4103: a failed save must surface a visible
  // flash error instead of failing silently.
  it('shows a flash error when the receive mutation rejects', async () => {
    mockRunMutation.mockRejectedValue(new Error('Failed to receive inventory.'))

    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
      target: { value: '11111111-1111-4111-8111-111111111111' },
    })
    fireEvent.change(screen.getByPlaceholderText('Select warehouse'), {
      target: { value: '22222222-2222-4222-8222-222222222222' },
    })
    fireEvent.change(screen.getByPlaceholderText('Select location'), {
      target: { value: '33333333-3333-4333-8333-333333333333' },
    })
    const form = document.querySelector('form')
    expect(form).toBeTruthy()
    fireEvent.submit(form!)

    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(flash).toHaveBeenCalledWith('Failed to receive inventory.', 'error'),
    )
  })

  it('passes the recorded lot, serial and quantity to onSuccess', async () => {
    mockRunMutation.mockResolvedValue({ ok: true, movementId: 'movement-1', lotId: 'lot-1', serialNumber: 'SN-1', quantity: 0.5 })
    const onSuccess = jest.fn()

    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        onSuccess={onSuccess}
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), {
      target: { value: '11111111-1111-4111-8111-111111111111' },
    })
    fireEvent.change(screen.getByPlaceholderText('Select warehouse'), {
      target: { value: '22222222-2222-4222-8222-222222222222' },
    })
    fireEvent.change(screen.getByPlaceholderText('Select location'), {
      target: { value: '33333333-3333-4333-8333-333333333333' },
    })
    fireEvent.submit(document.querySelector('form')!)

    await waitFor(() =>
      expect(onSuccess).toHaveBeenCalledWith(expect.objectContaining({ lotId: 'lot-1', serialNumber: 'SN-1', quantity: 0.5 })),
    )
  })

  it('requests only active locations for the receive destination picker (#12066)', async () => {
    comboboxLoaders.clear()
    render(
      <ReceiveInventoryDialog
        open
        onOpenChange={jest.fn()}
        access={buildAccess()}
        initialWarehouseId="wh-uuid-1"
      />,
    )

    const loadLocationSuggestions = comboboxLoaders.get('Select location')
    expect(loadLocationSuggestions).toBeDefined()
    await loadLocationSuggestions!('BIN')

    expect(mockLoadLocationOptions).toHaveBeenCalledWith('wh-uuid-1', 'BIN', { activeOnly: true })
  })
})
