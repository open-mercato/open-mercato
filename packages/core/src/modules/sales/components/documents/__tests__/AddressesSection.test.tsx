/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AddressCustomFieldStructure } from '@open-mercato/ui/backend/detail/AddressCustomFields'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { registerEnabledModuleIds } from '@open-mercato/shared/modules/widgets/injection-loader'
import { getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { SalesDocumentAddressesSection } from '../AddressesSection'

beforeEach(() => {
  registerEnabledModuleIds(['customers', 'sales'])
})

type TabEmptyStateMockProps = Pick<
  React.ComponentProps<typeof import('@open-mercato/ui/backend/detail').TabEmptyState>,
  'action'
>

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockScopedHeaders = jest.fn()
const mockReadScopedHeaders = jest.fn((): Record<string, string> => ({}))
const mockFetchStructure = jest.fn(async (_entityId: string): Promise<Pick<AddressCustomFieldStructure, 'fields' | 'definitions'>> => ({ fields: [], definitions: [] }))
const mockConfirm = jest.fn().mockResolvedValue(true)
const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  fetchCustomFieldFormStructure: (entityId: string) => mockFetchStructure(entityId),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readScopedApiRequestHeaders: () => mockReadScopedHeaders(),
  apiCall: (...args: any[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: any[]) => mockApiCallOrThrow(...args),
  withScopedApiRequestHeaders: async (headers: unknown, operation: () => Promise<unknown>) => {
    mockScopedHeaders(headers)
    return operation()
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation, onSuccess }: { operation: () => Promise<unknown>; onSuccess?: () => Promise<void> | void }) => {
      const result = await operation()
      await onSuccess?.()
      return result
    },
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: () => null,
  LoadingMessage: () => null,
  TabEmptyState: ({ action }: TabEmptyStateMockProps) =>
    action ? (
      <button type="button" onClick={action.onClick} disabled={action.disabled}>
        {action.label}
      </button>
    ) : null,
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: any[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}))

const SelectAriaLabelContext = React.createContext<(label: string | undefined) => void>(() => {})

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children, value, onValueChange, disabled }: any) => {
    const [ariaLabel, setAriaLabel] = React.useState<string | undefined>(undefined)
    return (
      <SelectAriaLabelContext.Provider value={setAriaLabel}>
        <select
          aria-label={ariaLabel}
          value={value ?? ''}
          disabled={disabled}
          onChange={(event) => onValueChange?.(event.target.value)}
        >
          <option value="">Select address</option>
          {children}
        </select>
      </SelectAriaLabelContext.Provider>
    )
  },
  SelectTrigger: ({ 'aria-label': ariaLabel }: any) => {
    const setAriaLabel = React.useContext(SelectAriaLabelContext)
    React.useEffect(() => {
      setAriaLabel(ariaLabel)
    }, [ariaLabel, setAriaLabel])
    return null
  },
  SelectValue: () => null,
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ children, value }: any) => <option value={value}>{children}</option>,
}))

jest.mock('@open-mercato/ui/primitives/switch-field', () => ({
  SwitchField: ({ label, checked, onCheckedChange, disabled }: any) => (
    <label>
      {label}
      <input
        type="checkbox"
        checked={Boolean(checked)}
        disabled={disabled}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
    </label>
  ),
}))

jest.mock('@open-mercato/core/modules/customers/components/AddressEditor', () => ({
  AddressEditor: ({ value, onChange, disabled }: Pick<React.ComponentProps<typeof import('@open-mercato/core/modules/customers/components/AddressEditor').AddressEditor>, 'value' | 'onChange' | 'disabled'>) => (
    <>
      <span data-testid="address-editor-disabled">{String(Boolean(disabled))}</span>
      {(['name', 'addressLine1', 'city'] as const).map((field) => (
        <label key={field}>
          {field}
          <input value={value[field] ?? ''} onChange={(event) => onChange({ ...value, [field]: event.target.value })} />
        </label>
      ))}
      {/* The editor renders the contact details itself; what this section owes it is a draft that
          carries them off the snapshot, which is what these expose. */}
      <span data-testid="draft-taxId">{value?.taxId ?? ''}</span>
      <span data-testid="draft-phone">{value?.phone ?? ''}</span>
      <button
        type="button"
        onClick={() =>
          onChange(
            Object.fromEntries(
              Object.entries(value ?? {}).map(([key, fieldValue]) => [key, typeof fieldValue === 'boolean' ? false : '']),
            ),
          )
        }
      >
        Clear address fields
      </button>
      <button type="button" onClick={() => onChange({ ...value, city: '' })}>
        Clear city
      </button>
      <button type="button" onClick={() => onChange({ ...value, addressLine1: '1 Dock Road' })}>
        Fill address line
      </button>
    </>
  ),
}))

// `addressFormat` is deliberately NOT mocked: stubbing AddressView to () => null is what once let
// a contact block wired to an address path that cannot carry contact details look like a working
// feature. The real formatter is pure and cheap.

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: {}, isReady: true }),
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  Pencil: () => null,
  Plus: () => null,
  Save: () => null,
  Trash2: () => null,
}))

function mockDefaultApi() {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/customers/addresses?')) {
      return {
        ok: true,
        result: {
          items: [{
            id: 'customer-address-1',
            name: 'Main warehouse',
            address_line1: '12 Market Street',
            city: 'London',
            postal_code: 'SW1A 1AA',
            country: 'GB',
          }],
        },
      }
    }
    if (url === '/api/customers/settings/address-format') {
      return { ok: true, result: { addressFormat: 'line_first' } }
    }
    return { ok: true, result: { items: [] } }
  })
}

describe('SalesDocumentAddressesSection', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDefaultApi()
  })

  it('holds a source copy until its definitions can be loaded', async () => {
    const field = { key: 'memo', kind: 'text' }
    let sourceFailed = true
    mockFetchStructure.mockImplementation(async (entityId) => {
      if (entityId === 'customers:customer_address' && sourceFailed) throw new Error('Unavailable')
      return { fields: [{ id: 'memo', type: 'text', label: 'Memo' }], definitions: [field] }
    })
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: { items: url.startsWith('/api/customers/addresses?') ? [{
        id: 'crm-address', address_line1: '12 Market Street', customValues: { memo: 'North gate' },
      }] : [] },
    }))
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })
    try {
      render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
      await screen.findByRole('option', { name: /12 Market Street/ })
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'crm-address' } })
      const save = screen.getByRole('button', { name: 'Update addresses' })
      expect(save).toBeDisabled()
      sourceFailed = false
      fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Memo' })).toHaveValue('North gate'))
      fireEvent.click(save)
      await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
      expect(JSON.parse(mockApiCallOrThrow.mock.calls[0][1].body)).toMatchObject({
        copyShippingAddressCustomValues: true, copyBillingAddressCustomValues: true,
      })
    } finally {
      mockFetchStructure.mockImplementation(async () => ({ fields: [], definitions: [] }))
    }
  })

  it('validates required destination fields when the selected address has no matching values', async () => {
    mockFetchStructure.mockImplementation(async (entityId) => entityId === 'sales:sales_document_address'
      ? { fields: [{ id: 'memo', type: 'text', label: 'Memo' }], definitions: [{
        key: 'memo', kind: 'text', validation: [{ rule: 'required', message: 'Enter delivery instructions' }],
      }] }
      : { fields: [], definitions: [] })
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })
    try {
      render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
      await screen.findByRole('option', { name: /Main warehouse/ })
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'customer-address-1' } })
      const memo = await screen.findByRole('textbox', { name: 'Memo' })
      fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))
      expect(mockApiCallOrThrow).not.toHaveBeenCalled()
      expect(screen.getByText('Enter delivery instructions')).toBeInTheDocument()
      fireEvent.change(memo, { target: { value: 'North gate' } })
      fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))
      await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
      expect(JSON.parse(mockApiCallOrThrow.mock.calls[0][1].body)).toMatchObject({
        shippingAddressCustomValues: { memo: 'North gate' }, billingAddressCustomValues: { memo: 'North gate' },
      })
    } finally {
      mockFetchStructure.mockImplementation(async () => ({ fields: [], definitions: [] }))
    }
  })

  it('omits null snapshots for a saved address and adopts the server-resolved snapshot', async () => {
    const resolvedSnapshot = {
      id: 'customer-address-1',
      addressLine1: '12 Market Street',
      city: 'London',
      postalCode: 'SW1A 1AA',
      country: 'GB',
    }
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      result: {
        shippingAddressId: 'customer-address-1',
        billingAddressId: 'customer-address-1',
        shippingAddressSnapshot: resolvedSnapshot,
        billingAddressSnapshot: resolvedSnapshot,
      },
    })
    const onUpdated = jest.fn()

    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        onUpdated={onUpdated}
      />,
    )

    await screen.findByRole('combobox')
    await waitFor(() => expect(screen.getByRole('option', { name: /Main warehouse/ })).toBeTruthy())
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'customer-address-1' } })
    await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue('customer-address-1'))
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload).toMatchObject({
      id: 'order-1',
      shippingAddressId: 'customer-address-1',
      billingAddressId: 'customer-address-1',
    })
    expect(payload).not.toHaveProperty('shippingAddressSnapshot')
    expect(payload).not.toHaveProperty('billingAddressSnapshot')
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({
      shippingAddressId: 'customer-address-1',
      shippingAddressSnapshot: resolvedSnapshot,
    }))
  })

  it('keeps a saved address linked after reload and a second save (no silent detach)', async () => {
    const savedSnapshot = {
      id: 'customer-address-1',
      addressLine1: '12 Market Street',
      city: 'London',
      postalCode: 'SW1A 1AA',
      country: 'GB',
    }
    mockApiCallOrThrow.mockResolvedValue({
      ok: true,
      result: {
        shippingAddressId: 'customer-address-1',
        billingAddressId: 'customer-address-1',
        shippingAddressSnapshot: savedSnapshot,
        billingAddressSnapshot: savedSnapshot,
      },
    })
    const onUpdated = jest.fn()

    // Reopening the tab passes both the linked address id and the server-denormalized
    // snapshot — the state after the first correct save. Custom mode must stay off.
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressId="customer-address-1"
        billingAddressId="customer-address-1"
        shippingAddressSnapshot={savedSnapshot}
        billingAddressSnapshot={savedSnapshot}
        onUpdated={onUpdated}
      />,
    )

    const combobox = await screen.findByRole('combobox')
    await waitFor(() => expect(combobox).toHaveValue('customer-address-1'))
    expect(screen.getByLabelText('Define new address')).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload).toMatchObject({
      id: 'order-1',
      shippingAddressId: 'customer-address-1',
      billingAddressId: 'customer-address-1',
    })
    expect(payload.shippingAddressId).not.toBeNull()
    expect(payload.billingAddressId).not.toBeNull()
    expect(payload).not.toHaveProperty('shippingAddressSnapshot')
    expect(payload).not.toHaveProperty('billingAddressSnapshot')
  })

  it('keeps snapshot keys the editor has no field for when the address is saved', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })

    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          postalCode: 'SW1A 1AA',
          country: 'GB',
          taxId: 'PL1234567890',
          phone: '+48 600 100 200',
        }}
      />,
    )

    await screen.findByRole('button', { name: 'Update addresses' })
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload.shippingAddressSnapshot).toMatchObject({
      addressLine1: '12 Market Street',
      taxId: 'PL1234567890',
      phone: '+48 600 100 200',
    })
  })

  it('round-trips the tax id type the picker holds, rather than dropping it', async () => {
    // `taxIdType` is an editable key now, so the unowned-key merge-back no longer carries it: the
    // draft has to seed it from the snapshot and the assign list has to write it back. Miss either
    // and a save silently clears the scheme off an address nobody touched.
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })

    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'Warszawa',
          country: 'PL',
          taxId: '1234567890',
          taxIdType: 'pl_nip',
        }}
      />,
    )

    await screen.findByRole('button', { name: 'Update addresses' })
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload.shippingAddressSnapshot).toMatchObject({ taxId: '1234567890', taxIdType: 'pl_nip' })
  })

  it('clears the whole snapshot when every editable field is emptied, keeping no unowned keys', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })

    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          postalCode: 'SW1A 1AA',
          country: 'GB',
          taxId: 'PL1234567890',
          phone: '+48 600 100 200',
        }}
      />,
    )

    await screen.findByRole('button', { name: 'Update addresses' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear address fields' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload.shippingAddressSnapshot).toBeNull()
  })

  it('lets a cleared editable field stay cleared while unowned keys survive', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })

    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          taxId: 'PL1234567890',
        }}
      />,
    )

    await screen.findByRole('button', { name: 'Update addresses' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear city' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, request] = mockApiCallOrThrow.mock.calls[0]
    const payload = JSON.parse(request.body)
    expect(payload.shippingAddressSnapshot).not.toHaveProperty('city')
    expect(payload.shippingAddressSnapshot).toMatchObject({
      addressLine1: '12 Market Street',
      taxId: 'PL1234567890',
    })
  })

  it('hands the editor the tax id and phone the snapshot carries', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        billingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          postalCode: 'SW1A 1AA',
          country: 'GB',
          taxId: 'PL1234567890',
          taxIdType: 'eu_vat',
          phone: '+48 600 100 200',
        }}
      />,
    )

    await screen.findByRole('combobox')
    expect(screen.getByTestId('draft-taxId').textContent).toBe('PL1234567890')
    expect(screen.getByTestId('draft-phone').textContent).toBe('+48 600 100 200')
    // The type interprets the value; it is never a displayed line of its own.
    expect(screen.queryByText(/eu_vat/)).toBeNull()
  })

  it('hands the editor empty fields when the snapshot carries neither', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        billingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          postalCode: 'SW1A 1AA',
          country: 'GB',
        }}
      />,
    )

    await screen.findByRole('combobox')
    expect(screen.getByTestId('draft-taxId').textContent).toBe('')
    expect(screen.getByTestId('draft-phone').textContent).toBe('')
  })

  it('renders a disabled editor on a locked document, instead of an editable form the API will refuse', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        lockedReason="Document is closed"
        shippingAddressSnapshot={{ addressLine1: '12 Market Street', city: 'London' }}
      />,
    )
    await screen.findByRole('combobox')
    for (const marker of screen.getAllByTestId('address-editor-disabled')) {
      expect(marker.textContent).toBe('true')
    }
  })

  it('keeps the editor editable while the document is not locked', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressSnapshot={{ addressLine1: '12 Market Street', city: 'London' }}
      />,
    )
    await screen.findByRole('combobox')
    for (const marker of screen.getAllByTestId('address-editor-disabled')) {
      expect(marker.textContent).toBe('false')
    }
  })

  it('shows a domestic tax id — the same as any other field on the address', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        billingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          taxId: '1234567890',
          taxIdType: 'pl_nip',
        }}
      />,
    )
    await screen.findByRole('combobox')
    expect(screen.getByTestId('draft-taxId').textContent).toBe('1234567890')
  })

  it('renders an EU VAT number', async () => {
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        billingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          taxId: 'PL1234567890',
          taxIdType: 'eu_vat',
        }}
      />,
    )
    await screen.findByRole('combobox')
    expect(screen.getByTestId('draft-taxId').textContent).toBe('PL1234567890')
  })

  it('shows no snapshot tax id once a saved address is selected, so it cannot show stale details', async () => {
    // The block renders the FROZEN snapshot. With a saved address chosen the tile shows that address
    // while the snapshot still describes the previous one, so the pairing would be a lie until save.
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId="customer-1"
        shippingAddressId="address-1"
        shippingAddressSnapshot={{
          addressLine1: '12 Market Street',
          city: 'London',
          taxId: '1234567890',
          taxIdType: 'pl_nip',
        }}
      />,
    )
    await screen.findAllByRole('combobox')
    expect(screen.queryByText(/1234567890/)).toBeNull()
  })
})

describe('SalesDocumentAddressesSection additional addresses (#6194)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDefaultApi()
  })

  function renderSection() {
    return render(
      <SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />,
    )
  }

  // The empty state unmounts while the document addresses load and mounts again after, so the
  // click is retried until the form title shows instead of targeting a node from the first paint.
  async function openAdditionalForm() {
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Add address' }))
      expect(screen.getByText('Add a new address')).toBeInTheDocument()
    })
  }

  it('discards the stale child draft when refreshing a conflict and reopens the current row', async () => {
    const originalVersion = '2026-11-17T01:00:00.000Z'
    const freshVersion = '2026-11-17T01:05:00.000Z'
    let refreshed = false
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: { items: url.startsWith('/api/sales/document-addresses?') ? [{
        id: 'additional-1', address_line1: refreshed ? 'New street' : 'Old street', updated_at: refreshed ? freshVersion : originalVersion,
      }] : [] },
    }))
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(new Error('Conflict'), {
      status: 409,
      body: { code: 'optimistic_lock_conflict', currentUpdatedAt: freshVersion, expectedUpdatedAt: originalVersion },
    }))
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit address' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe(freshVersion))
    expect(mockScopedHeaders).toHaveBeenCalledWith({ [OPTIMISTIC_LOCK_HEADER_NAME]: originalVersion })
    refreshed = true
    act(() => getRecordConflictForTest()?.onRefresh?.())
    await screen.findAllByText('New street')
    expect(screen.queryByRole('button', { name: 'Save address' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Edit address' }))
    mockApiCallOrThrow.mockResolvedValueOnce({ ok: true, result: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(2))
    expect(mockScopedHeaders).toHaveBeenLastCalledWith({ [OPTIMISTIC_LOCK_HEADER_NAME]: freshVersion })
    expect(JSON.parse(mockApiCallOrThrow.mock.calls[1][1].body)).toMatchObject({ addressLine1: 'New street' })
  })

  it('opens straight on the address fields when the customer has no saved addresses', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
    renderSection()

    await openAdditionalForm()

    expect(screen.getByTestId('address-editor-disabled')).toHaveTextContent('false')
    expect(screen.queryByRole('radiogroup', { name: 'Address source' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save address' })).toBeInTheDocument()
  })

  it('offers saved or new with the saved address first when the customer has one', async () => {
    renderSection()

    await openAdditionalForm()

    const source = await screen.findByRole('radiogroup', { name: 'Address source' })
    expect(source).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Saved address' })).toBeChecked())
    expect(screen.queryByTestId('address-editor-disabled')).toBeNull()

    fireEvent.click(screen.getByRole('radio', { name: 'New address' }))
    expect(screen.getByTestId('address-editor-disabled')).toHaveTextContent('false')
    expect(screen.getByRole('button', { name: 'Save address' })).toBeInTheDocument()
  })

  it('hides the header entry point while the empty state offers the only one', async () => {
    renderSection()
    await screen.findByRole('button', { name: 'Add address' })
    expect(screen.getAllByRole('button', { name: 'Add address' })).toHaveLength(1)
  })

  describe.each(['order', 'quote'] as const)('%s custom address validation', (kind) => {
    it.each([
      { field: 'addressLine1', value: '' },
      { field: 'addressLine1', value: '   ' },
      { field: 'name', value: 'Warehouse' },
      { field: 'city', value: 'London' },
    ])('requires a street line when $field contains "$value"', async ({ field, value }) => {
      const onUpdated = jest.fn()
      render(<SalesDocumentAddressesSection documentId="document-1" kind={kind} customerId="customer-1" onUpdated={onUpdated} />)
      await openAdditionalForm()
      fireEvent.click(await screen.findByRole('radio', { name: 'New address' }))
      fireEvent.change(screen.getByRole('textbox', { name: field, exact: true }), { target: { value } })
      fireEvent.click(screen.getByRole('button', { name: 'Save address' }))

      await waitFor(() => expect(flash).toHaveBeenCalledWith('Add address line 1 to continue.', 'error'))
      expect(mockApiCallOrThrow).not.toHaveBeenCalled()
      expect(onUpdated).not.toHaveBeenCalled()
      expect(flash).not.toHaveBeenCalledWith(expect.anything(), 'success')
      expect(screen.getByRole('textbox', { name: field, exact: true })).toHaveValue(value)
      expect(screen.getByRole('button', { name: 'Save address' })).toBeEnabled()
    })

    it('trims a real street line and sends it instead of the label', async () => {
      mockApiCallOrThrow.mockResolvedValue({ ok: true, result: { id: 'address-1' } })
      render(<SalesDocumentAddressesSection documentId="document-1" kind={kind} customerId="customer-1" />)
      await openAdditionalForm()
      fireEvent.click(await screen.findByRole('radio', { name: 'New address' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'name', exact: true }), { target: { value: 'Warehouse' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'addressLine1', exact: true }), { target: { value: '  12 Market Street  ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save address' }))

      await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
      const [url, options] = mockApiCallOrThrow.mock.calls[0]
      expect(url).toBe('/api/sales/document-addresses')
      expect(JSON.parse(options.body)).toMatchObject({ documentId: 'document-1', documentKind: kind, name: 'Warehouse', addressLine1: '12 Market Street' })
      await waitFor(() => expect(flash).toHaveBeenCalledWith('Document updated.', 'success'))
    })
  })

  it('keeps adding an existing customer address without a custom draft', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: { id: 'address-1' } })
    renderSection()
    await openAdditionalForm()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Saved address' })).toBeChecked())
    fireEvent.change(screen.getAllByRole('combobox').at(-1)!, { target: { value: 'customer-address-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [, options] = mockApiCallOrThrow.mock.calls[0]
    expect(JSON.parse(options.body)).toMatchObject({ customerAddressId: 'customer-address-1', addressLine1: '12 Market Street' })
  })
})

describe('SalesDocumentAddressesSection on a document with no customer (#3531)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
  })

  it('lets the shipping address be defined while saving it to a customer stays unavailable', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId={null} />)

    const defineNew = await screen.findByLabelText('Define new address')
    expect(defineNew).not.toBeDisabled()
    fireEvent.click(defineNew)
    fireEvent.click(await screen.findByRole('button', { name: 'Fill address line' }))
    expect(screen.getByLabelText('Save this address to the customer')).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [url, request] = mockApiCallOrThrow.mock.calls[0]
    expect(url).toBe('/api/sales/orders')
    expect(JSON.parse(request.body)).toMatchObject({
      id: 'order-1',
      shippingAddressId: null,
      shippingAddressSnapshot: expect.objectContaining({ addressLine1: '1 Dock Road' }),
    })
  })

  it('keeps saving to the customer available once a customer is linked', async () => {
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)

    fireEvent.click(await screen.findByLabelText('Define new address'))
    expect(await screen.findByLabelText('Save this address to the customer')).not.toBeDisabled()
  })

  it('saves an additional address for the document without a customer address behind it', async () => {
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: { id: 'document-address-1' } })
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId={null} />)

    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Add address' }))
      expect(screen.getByText('Add a new address')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Fill address line' }))
    const save = screen.getByRole('button', { name: 'Save address' })
    expect(save).not.toBeDisabled()
    fireEvent.click(save)

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    const [url, request] = mockApiCallOrThrow.mock.calls[0]
    expect(url).toBe('/api/sales/document-addresses')
    const payload = JSON.parse(request.body)
    expect(payload).toMatchObject({ documentId: 'order-1', documentKind: 'order', addressLine1: '1 Dock Road' })
    expect(payload).not.toHaveProperty('customerAddressId')
  })
})

describe('SalesDocumentAddressesSection document version on save', () => {
  const loadedVersion = '2026-11-17T01:00:00.000Z'

  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
  })

  async function saveCustomShipping() {
    fireEvent.click(await screen.findByLabelText('Define new address'))
    fireEvent.click(await screen.findByRole('button', { name: 'Fill address line' }))
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))
    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
  }

  it('sends the loaded document version and adopts the fresh one', async () => {
    const freshVersion = '2026-11-17T01:05:00.000Z'
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: { updatedAt: freshVersion } })
    const onUpdated = jest.fn()
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId={null}
        documentUpdatedAt={loadedVersion}
        onUpdated={onUpdated}
      />,
    )

    await saveCustomShipping()

    expect(mockScopedHeaders).toHaveBeenCalledWith({ [OPTIMISTIC_LOCK_HEADER_NAME]: loadedVersion })
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ updatedAt: freshVersion })))
  })

  it('uses the document version reviewed for an enterprise conflict resolution', async () => {
    const reviewedVersion = '2026-11-17T01:05:00.000Z'
    mockReadScopedHeaders.mockReturnValueOnce({
      'x-om-record-lock-resolution': 'accept_mine',
      'x-om-record-lock-kind': 'sales.order',
      'x-om-record-lock-resource-id': 'order-1',
      'x-om-record-lock-conflict-id': 'conflict-1',
      [OPTIMISTIC_LOCK_HEADER_NAME]: reviewedVersion,
    })
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: {} })
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" documentUpdatedAt={loadedVersion} />)
    await saveCustomShipping()
    expect(mockScopedHeaders).toHaveBeenCalledWith({ [OPTIMISTIC_LOCK_HEADER_NAME]: reviewedVersion })
  })

  it('reloads instead of reporting success when another user saved the document first', async () => {
    mockApiCallOrThrow.mockRejectedValue(Object.assign(new Error('Conflict'), {
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-11-17T01:03:00.000Z',
        expectedUpdatedAt: loadedVersion,
      },
    }))
    const onUpdated = jest.fn()
    const onReload = jest.fn()
    render(
      <SalesDocumentAddressesSection
        documentId="order-1"
        kind="order"
        customerId={null}
        documentUpdatedAt={loadedVersion}
        onUpdated={onUpdated}
        onReload={onReload}
      />,
    )

    await saveCustomShipping()

    await waitFor(() => expect(onReload).toHaveBeenCalled())
    expect(onUpdated).not.toHaveBeenCalled()
    expect(flash).not.toHaveBeenCalledWith('Document updated.', 'success')
  })
})

describe('SalesDocumentAddressesSection issue #8881 fixes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockConfirm.mockResolvedValue(true)
    mockDefaultApi()
  })

  async function openAdditionalForm() {
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Add address' }))
      expect(screen.getByTestId('additional-address-form')).toBeInTheDocument()
    })
  }

  it('stays on New address when a delayed saved-address fetch finishes after the user types', async () => {
    let resolveSaved!: (value: unknown) => void
    const savedPromise = new Promise((resolve) => {
      resolveSaved = resolve
    })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) return savedPromise
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    await openAdditionalForm()
    const line1 = await screen.findByRole('textbox', { name: 'addressLine1', exact: true })
    fireEvent.change(line1, { target: { value: 'ul. Szybka 1' } })

    await act(async () => {
      resolveSaved({
        ok: true,
        result: {
          items: [{ id: 'customer-address-1', name: 'Main warehouse', address_line1: '12 Market Street', city: 'London' }],
        },
      })
      await savedPromise
    })

    await waitFor(() => expect(screen.getByRole('radiogroup', { name: 'Address source' })).toBeInTheDocument())
    expect(screen.getByRole('radio', { name: 'New address' })).toBeChecked()
    expect(screen.getByRole('textbox', { name: 'addressLine1', exact: true })).toHaveValue('ul. Szybka 1')
  })

  it('stays on New address when a delayed saved-address fetch finishes after editing a custom field', async () => {
    let resolveSaved!: (value: unknown) => void
    const savedPromise = new Promise((resolve) => {
      resolveSaved = resolve
    })
    mockFetchStructure.mockImplementation(async (entityId) => entityId === 'sales:sales_document_address'
      ? { fields: [{ id: 'memo', type: 'text', label: 'Memo' }], definitions: [{ key: 'memo', kind: 'text' }] }
      : { fields: [], definitions: [] })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) return savedPromise
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    try {
      render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
      await openAdditionalForm()
      const memo = await screen.findByRole('textbox', { name: 'Memo' })
      fireEvent.change(memo, { target: { value: 'Back gate' } })

      await act(async () => {
        resolveSaved({
          ok: true,
          result: {
            items: [{ id: 'customer-address-1', name: 'Main warehouse', address_line1: '12 Market Street', city: 'London' }],
          },
        })
        await savedPromise
      })

      await waitFor(() => expect(screen.getByRole('radiogroup', { name: 'Address source' })).toBeInTheDocument())
      expect(screen.getByRole('radio', { name: 'New address' })).toBeChecked()
      expect(screen.getByRole('textbox', { name: 'Memo' })).toHaveValue('Back gate')
    } finally {
      mockFetchStructure.mockImplementation(async () => ({ fields: [], definitions: [] }))
    }
  })

  it('still defaults to Saved address when a delayed fetch finishes before the user edits', async () => {
    let resolveSaved!: (value: unknown) => void
    const savedPromise = new Promise((resolve) => {
      resolveSaved = resolve
    })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) return savedPromise
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    await openAdditionalForm()
    const nameInput = await screen.findByRole('textbox', { name: 'name', exact: true })
    nameInput.focus()

    await act(async () => {
      resolveSaved({
        ok: true,
        result: {
          items: [{ id: 'customer-address-1', name: 'Main warehouse', address_line1: '12 Market Street', city: 'London' }],
        },
      })
      await savedPromise
    })

    await waitFor(() => expect(screen.getByRole('radio', { name: 'Saved address' })).toBeChecked())
    expect(screen.queryByTestId('address-editor-disabled')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Saved address' }))
  })

  it('moves focus into the additional address form and restores it on Cancel for empty and non-empty lists', async () => {
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    await openAdditionalForm()
    await waitFor(() => expect(screen.getByTestId('additional-address-form').contains(document.activeElement)).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add address' })))
  })

  it('moves focus into the form and back to the header Add address button when addresses exist', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'customer-address-2', name: 'Depot North', address_line1: '5 North Road', city: 'Gdansk' }],
          },
        }
      }
      if (url.startsWith('/api/sales/document-addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'doc-addr-1', customer_address_id: 'customer-address-1', address_line1: '12 Market Street', city: 'London' }],
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    const headerAdd = await screen.findByRole('button', { name: 'Add address' })
    headerAdd.focus()
    fireEvent.click(headerAdd)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'Saved address' })))

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(headerAdd))
  })

  it('translates 404 address-not-found on PUT (raw key, code, or translated wire message), closes the edit card, and refreshes the list', async () => {
    let documentAddressLoads = 0
    let removed = false
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses?')) {
        documentAddressLoads += 1
        return {
          ok: true,
          result: {
            items: removed
              ? []
              : [{ id: 'doc-addr-1', address_line1: 'Dostawa Krakow', updated_at: '2026-11-17T01:00:00.000Z' }],
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(
      new Error('This address was removed or is no longer available. Refreshing the list.'),
      {
        status: 404,
        error: 'This address was removed or is no longer available. Refreshing the list.',
      },
    ))

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit address' }))
    removed = true
    const loadsBeforeSave = documentAddressLoads
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith(
      'This address was removed or is no longer available. Refreshing the list.',
      'error',
    ))
    expect(flash).not.toHaveBeenCalledWith('sales.document.address.not_found', 'error')
    expect(screen.queryByRole('button', { name: 'Save address' })).toBeNull()
    await waitFor(() => expect(documentAddressLoads).toBeGreaterThan(loadsBeforeSave))
  })

  it('does not mislabel a document-level or generic 404 as address-removed', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'doc-addr-1', address_line1: 'Dostawa Krakow', updated_at: '2026-11-17T01:00:00.000Z' }],
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
    mockApiCallOrThrow
      .mockRejectedValueOnce(Object.assign(new Error('sales.document.not_found'), {
        status: 404,
        error: 'sales.document.not_found',
      }))
      .mockRejectedValueOnce(Object.assign(new Error('Document not found'), {
        status: 404,
        error: 'Document not found',
      }))

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit address' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith('sales.document.not_found', 'error'))
    expect(flash).not.toHaveBeenCalledWith(
      'This address was removed or is no longer available. Refreshing the list.',
      'error',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Document not found', 'error'))
    expect(flash).not.toHaveBeenCalledWith(
      'This address was removed or is no longer available. Refreshing the list.',
      'error',
    )
  })

  it('hides saved addresses already assigned to the document and skips Saved mode when none remain', async () => {
    let assignedIds = ['customer-address-1']
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) {
        return {
          ok: true,
          result: {
            items: [
              { id: 'customer-address-1', name: 'Magazyn Gdynia', address_line1: '1 Portowa', city: 'Gdynia' },
              { id: 'customer-address-2', name: 'Magazyn Gdansk', address_line1: '2 Dluga', city: 'Gdansk' },
            ],
          },
        }
      }
      if (url.startsWith('/api/sales/document-addresses?')) {
        return {
          ok: true,
          result: {
            items: assignedIds.map((id, idx) => ({
              id: `doc-addr-${idx + 1}`,
              customer_address_id: id,
              address_line1: idx === 0 ? '1 Portowa' : '2 Dluga',
              city: idx === 0 ? 'Gdynia' : 'Gdansk',
            })),
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    const { unmount } = render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add address' }))
    const form = screen.getByTestId('additional-address-form')
    await waitFor(() => expect(form.querySelector('option[value="customer-address-2"]')).not.toBeNull())
    expect(form.querySelector('option[value="customer-address-1"]')).toBeNull()
    unmount()

    assignedIds = ['customer-address-1', 'customer-address-2']
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add address' }))
    await waitFor(() => expect(screen.getByTestId('address-editor-disabled')).toHaveTextContent('false'))
    expect(screen.queryByRole('radiogroup', { name: 'Address source' })).toBeNull()
  })

  it('passes accessible names to shipping, billing, and additional saved address selects', async () => {
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByLabelText('Same as shipping'))
    await openAdditionalForm()
    await waitFor(() => expect(screen.getByRole('radio', { name: 'Saved address' })).toBeChecked())

    expect(screen.getByRole('combobox', { name: 'Shipping address' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Billing address' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Saved address' })).toBeInTheDocument()
  })

  it('uses undo-accurate copy in the delete confirmation dialog', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'doc-addr-1', address_line1: '12 Market Street', updated_at: '2026-11-17T01:00:00.000Z' }],
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
    mockApiCallOrThrow.mockResolvedValueOnce({ ok: true, result: {} })

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove address' }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledWith({
      title: 'Remove this address from the document? You can restore it from Audit Logs.',
      variant: 'destructive',
    }))
  })

  it('translates 404 address-not-found on DELETE and refreshes the list', async () => {
    let documentAddressLoads = 0
    let removed = false
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses?')) {
        documentAddressLoads += 1
        return {
          ok: true,
          result: {
            items: removed
              ? []
              : [{ id: 'doc-addr-1', address_line1: '12 Market Street', updated_at: '2026-11-17T01:00:00.000Z' }],
          },
        }
      }
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(new Error('sales.document.address.not_found'), {
      status: 404,
      error: 'sales.document.address.not_found',
    }))

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove address' }))
    removed = true
    await waitFor(() => expect(flash).toHaveBeenCalledWith(
      'This address was removed or is no longer available. Refreshing the list.',
      'error',
    ))
    await waitFor(() => expect(documentAddressLoads).toBeGreaterThanOrEqual(2))
  })

  it('selects and focuses the other Address source radio immediately on arrow keys without timer reversion, ignoring modifier combos', async () => {
    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    await openAdditionalForm()
    const saved = await screen.findByRole('radio', { name: 'Saved address' })
    const fresh = screen.getByRole('radio', { name: 'New address' })
    await waitFor(() => expect(saved).toBeChecked())

    fireEvent.keyDown(saved, { key: 'ArrowRight', altKey: true })
    fireEvent.keyDown(saved, { key: 'ArrowRight', shiftKey: true })
    expect(saved).toBeChecked()
    expect(fresh).not.toBeChecked()

    // Rapid consecutive arrow presses toggle via ref instead of stale render closure.
    fireEvent.keyDown(saved, { key: 'ArrowRight' })
    fireEvent.keyDown(fresh, { key: 'ArrowLeft' })
    expect(saved).toBeChecked()
    expect(document.activeElement).toBe(saved)

    fireEvent.keyDown(saved, { key: 'ArrowDown' })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(fresh).toBeChecked()
    expect(document.activeElement).toBe(fresh)

    fireEvent.keyDown(fresh, { key: 'ArrowUp' })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(saved).toBeChecked()
    expect(document.activeElement).toBe(saved)
  })

  it('keeps unsaved custom-field edits in New address mode when a delayed reload reveals the previously selected saved address is now assigned', async () => {
    let resolveDocAddresses!: (value: unknown) => void
    const docAddressesPromise = new Promise((resolve) => {
      resolveDocAddresses = resolve
    })
    mockFetchStructure.mockImplementation(async (entityId) => entityId === 'sales:sales_document_address'
      ? { fields: [{ id: 'memo', type: 'text', label: 'Memo' }], definitions: [{ key: 'memo', kind: 'text' }] }
      : { fields: [], definitions: [] })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'customer-address-1', name: 'Main warehouse', address_line1: '12 Market Street', city: 'London' }],
          },
        }
      }
      if (url.startsWith('/api/sales/document-addresses?')) return docAddressesPromise
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    try {
      render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
      await openAdditionalForm()
      await waitFor(() => expect(screen.getByRole('radio', { name: 'Saved address' })).toBeChecked())
      fireEvent.change(screen.getByRole('combobox', { name: 'Saved address' }), { target: { value: 'customer-address-1' } })
      fireEvent.click(screen.getByRole('radio', { name: 'New address' }))
      const memo = await screen.findByRole('textbox', { name: 'Memo' })
      fireEvent.change(memo, { target: { value: 'Keep this note' } })

      await act(async () => {
        resolveDocAddresses({
          ok: true,
          result: {
            items: [{ id: 'doc-addr-1', customer_address_id: 'customer-address-1', address_line1: '12 Market Street' }],
          },
        })
        await docAddressesPromise
      })

      await waitFor(() => expect(screen.queryByRole('radiogroup', { name: 'Address source' })).toBeNull())
      expect(screen.getByRole('textbox', { name: 'Memo' })).toHaveValue('Keep this note')
    } finally {
      mockFetchStructure.mockImplementation(async () => ({ fields: [], definitions: [] }))
    }
  })

  it('recovers focus into AddressEditor when delayed document-address loading hides the last saved address', async () => {
    let resolveDocAddresses!: (value: unknown) => void
    const docAddressesPromise = new Promise((resolve) => {
      resolveDocAddresses = resolve
    })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/addresses?')) {
        return {
          ok: true,
          result: {
            items: [{ id: 'customer-address-1', name: 'Main warehouse', address_line1: '12 Market Street', city: 'London' }],
          },
        }
      }
      if (url.startsWith('/api/sales/document-addresses?')) return docAddressesPromise
      if (url === '/api/customers/settings/address-format') return { ok: true, result: { addressFormat: 'line_first' } }
      return { ok: true, result: { items: [] } }
    })

    render(<SalesDocumentAddressesSection documentId="order-1" kind="order" customerId="customer-1" />)
    await openAdditionalForm()
    const savedRadio = await screen.findByRole('radio', { name: 'Saved address' })
    await waitFor(() => expect(document.activeElement).toBe(savedRadio))

    await act(async () => {
      resolveDocAddresses({
        ok: true,
        result: {
          items: [{ id: 'doc-addr-1', customer_address_id: 'customer-address-1', address_line1: '12 Market Street' }],
        },
      })
      await docAddressesPromise
    })

    await waitFor(() => expect(screen.queryByRole('radiogroup', { name: 'Address source' })).toBeNull())
    expect(screen.getByTestId('additional-address-form').contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
  })
})
