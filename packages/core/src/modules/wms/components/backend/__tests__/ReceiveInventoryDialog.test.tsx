/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { buildInventoryMutationReferenceId } from '../../../lib/inventoryMutationUi'
import { ReceiveInventoryDialog } from '../ReceiveInventoryDialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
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

function fillReceipt() {
  fireEvent.change(screen.getByPlaceholderText('Search variant or SKU'), { target: { value: '11111111-1111-4111-8111-111111111111' } })
  fireEvent.change(screen.getByPlaceholderText('Select warehouse'), { target: { value: '22222222-2222-4222-8222-222222222222' } })
  fireEvent.change(screen.getByPlaceholderText('Select location'), { target: { value: '33333333-3333-4333-8333-333333333333' } })
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Receive' }))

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

  it('keeps one receipt after response loss and starts a fresh reference on reopening', async () => {
    jest.mocked(buildInventoryMutationReferenceId).mockReturnValueOnce('ref-first').mockReturnValueOnce('ref-next')
    const receipts = new Set<string>()
    mockRunMutation.mockImplementation(async ({ mutationPayload }: { mutationPayload: { referenceId: string } }) => {
      receipts.add(mutationPayload.referenceId)
      if (mockRunMutation.mock.calls.length === 1) throw new Error('Response lost')
    })
    const onOpenChange = jest.fn()
    const dialog = (open: boolean) => <ReceiveInventoryDialog open={open} onOpenChange={onOpenChange} access={buildAccess()} />
    const { rerender } = render(dialog(true))
    fillReceipt()
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Response lost', 'error'))
    const quantity = screen.getByDisplayValue('1')
    fireEvent.change(quantity, { target: { value: '2' } })
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith(expect.stringContaining('may have succeeded'), 'error'))
    expect(mockRunMutation).toHaveBeenCalledTimes(1)
    fireEvent.change(quantity, { target: { value: '1' } })
    submit()
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(mockRunMutation.mock.calls[1][0].mutationPayload).toEqual(mockRunMutation.mock.calls[0][0].mutationPayload)
    expect([...receipts]).toEqual(['ref-first'])
    rerender(dialog(false))
    rerender(dialog(true))
    fillReceipt()
    submit()
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(3))
    expect([...receipts]).toEqual(['ref-first', 'ref-next'])
  })

  it('retains the original reference after a lost response followed by a rejected retry', async () => {
    jest.mocked(buildInventoryMutationReferenceId).mockReturnValueOnce('ref-first')
    mockRunMutation.mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
    jest.mocked(apiCall)
      .mockRejectedValueOnce(new Error('Response lost'))
      .mockResolvedValueOnce({ ok: false, status: 429, response: new Response(null, { status: 429 }), result: null, cacheStatus: null })
      .mockResolvedValueOnce({ ok: true, status: 200, response: new Response(), result: {}, cacheStatus: null })
    jest.mocked(raiseCrudError).mockRejectedValueOnce(new Error('Try later'))
    const onOpenChange = jest.fn()
    render(<ReceiveInventoryDialog open onOpenChange={onOpenChange} access={buildAccess()} />)
    fillReceipt()
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Response lost', 'error'))
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Try later', 'error'))
    fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2' } })
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith(expect.stringContaining('may have succeeded'), 'error'))
    expect(apiCall).toHaveBeenCalledTimes(2)
    fireEvent.change(screen.getByDisplayValue('2'), { target: { value: '1' } })
    submit()
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    const ids = jest.mocked(apiCall).mock.calls.map(([, options]) => JSON.parse(String(options?.body)).referenceId)
    expect(ids).toEqual(['ref-first', 'ref-first', 'ref-first'])
  })

  it.each(['1,25', '1.25', '0,1250'])('keeps the typed receipt %s through submit', async (input) => {
    const user = userEvent.setup()
    mockRunMutation.mockResolvedValueOnce({})
    render(<ReceiveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    fillReceipt()
    const field = screen.getByDisplayValue('1') as HTMLInputElement
    await user.clear(field)
    await user.type(field, input)
    expect(field.value).toBe(input)
    submit()
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockRunMutation.mock.calls[0][0].mutationPayload.quantity).toBe(Number(input.replace(',', '.')))
  })

  it.each(['', '0', '-1', '1,23456', '1..5', '1000000000000'])('never posts the previous quantity for %j', async (input) => {
    render(<ReceiveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    fillReceipt()
    const field = screen.getByDisplayValue('1')
    fireEvent.change(field, { target: { value: '3' } })
    fireEvent.change(field, { target: { value: input } })
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })
    expect(await screen.findByText('Enter a positive quantity with up to four decimal places.')).toBeTruthy()
    expect(mockRunMutation).not.toHaveBeenCalled()
  })

  it('steps down a fractional receipt without exceeding the storage scale', async () => {
    mockRunMutation.mockResolvedValueOnce({})
    render(<ReceiveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    fillReceipt()
    fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2.3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Decrease quantity' }))
    expect(screen.getByDisplayValue('1.3')).toBeTruthy()
    submit()
    await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
    expect(mockRunMutation.mock.calls[0][0].mutationPayload.quantity).toBe(1.3)
  })

  it.each([400, 409, 408, 500])('retains the reference only for uncertain HTTP %i outcomes', async (status) => {
    jest.mocked(buildInventoryMutationReferenceId).mockReturnValueOnce('ref-first')
    mockRunMutation.mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
    jest.mocked(apiCall)
      .mockResolvedValueOnce({ ok: false, status, response: new Response(null, { status }), result: null, cacheStatus: null })
      .mockResolvedValueOnce({ ok: true, status: 200, response: new Response(), result: {}, cacheStatus: null })
    jest.mocked(raiseCrudError).mockRejectedValueOnce(new Error('Receipt failed'))
    render(<ReceiveInventoryDialog open onOpenChange={jest.fn()} access={buildAccess()} />)
    fillReceipt()
    submit()
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Receipt failed', 'error'))
    const rejected = status === 400 || status === 409
    if (rejected) fireEvent.change(screen.getByDisplayValue('1'), { target: { value: '2' } })
    submit()
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2))
    const [first, retry] = jest.mocked(apiCall).mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(first.referenceId).toBe('ref-first')
    if (rejected) {
      expect(retry.quantity).toBe(2)
      expect(retry.referenceId).not.toBe(first.referenceId)
    } else {
      expect(retry).toEqual(first)
    }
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
