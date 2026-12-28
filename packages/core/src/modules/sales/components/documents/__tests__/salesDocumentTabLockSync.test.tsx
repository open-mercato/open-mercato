/**
 * @jest-environment jsdom
 *
 * Regression tests for issue #14013:
 * All sales document tabs (Addresses, Adjustments, Items, Shipments, Payments, Returns)
 * must share the canonical `record-lock:sales.${kind}:${documentId}` guard context,
 * resolve `salesDocumentMutationVersion` for optimistic locking / conflict retries,
 * and await parent document refresh so sibling tabs never observe stale lock or
 * `updatedAt` state after a save.
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockApiCall = jest.fn()
const mockApiCallOrThrow = jest.fn()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()
const mockDeleteCrud = jest.fn()
const mockFlash = jest.fn()
const mockConfirm = jest.fn()
const mockUseGuardedMutation = jest.fn()
const mockRunMutation = jest.fn()
const mockEmitTotalsRefresh = jest.fn()
let scopedHeaders: Record<string, string> = {}
const recordedScopedHeaders: Array<Record<string, string>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  readScopedApiRequestHeaders: () => ({ ...scopedHeaders }),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, operation: () => Promise<unknown>) => {
    recordedScopedHeaders.push(headers)
    const previous = scopedHeaders
    scopedHeaders = { ...previous, ...headers }
    try {
      return await operation()
    } finally {
      scopedHeaders = previous
    }
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  updateCrud: (...args: unknown[]) => mockUpdateCrud(...args),
  deleteCrud: (...args: unknown[]) => mockDeleteCrud(...args),
  buildCrudExportUrl: () => '/export.csv',
}))

let nextMutationBlockError: Error | null = null
let capturedRetryMutation: (() => Promise<boolean>) | null = null

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: (options: unknown) => {
    mockUseGuardedMutation(options)
    return {
      runMutation: async (args: {
        operation: () => Promise<unknown>
        context?: Record<string, unknown>
        mutationPayload?: Record<string, unknown>
        onSuccess?: () => Promise<void> | void
      }) => {
        const execute = async () => {
          mockRunMutation(options, args)
          const result = await args.operation()
          await args.onSuccess?.()
          return result
        }
        capturedRetryMutation = async () => {
          try {
            await execute()
            return true
          } catch {
            return false
          }
        }
        if (nextMutationBlockError) {
          const error = nextMutationBlockError
          nextMutationBlockError = null
          throw error
        }
        return execute()
      },
      retryLastMutation: async () => (await capturedRetryMutation?.()) ?? false,
    }
  },
}))

const mockGrantedFeatures = ['sales.orders.manage', 'sales.quotes.manage', 'sales.payments.manage']
const mockChrome = { payload: { grantedFeatures: mockGrantedFeatures }, isReady: true }
const mockChromePolicy = { state: 'ready' as const, features: mockGrantedFeatures }
const mockOrgScope = { organizationId: 'org-1', tenantId: 'tenant-1' }
const mockConfirmDialog = {
  confirm: (...args: unknown[]) => mockConfirm(...args),
  ConfirmDialogElement: null,
}
const mockEmptyWidgets = { widgets: [], isLoading: false, error: null }
const mockAddressFieldStructure = { status: 'ready' as const, fields: [], definitions: [] }
const mockAddressDraftOnChange = jest.fn()
const mockAddressDraftReset = jest.fn()
const mockAddressDraftSetInitialValues = jest.fn()
const mockAddressDraftPrepare = () => ({ valid: true })
const mockAddressDraftShowErrors = () => false
const mockAddressDraft = {
  values: {},
  errors: {},
  blocked: false,
  onChange: mockAddressDraftOnChange,
  reset: mockAddressDraftReset,
  setInitialValues: mockAddressDraftSetInitialValues,
  prepare: mockAddressDraftPrepare,
  showErrors: mockAddressDraftShowErrors,
}

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => mockChrome,
  useBackendChromePolicy: () => mockChromePolicy,
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => mockOrgScope,
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
    const base = fallback ?? _key
    if (!params) return base
    return Object.entries(params).reduce(
      (acc, [name, value]) => acc.split(`{{${name}}}`).join(String(value)),
      base,
    )
  }
  return { useT: () => translate, useLocale: () => 'en' }
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => mockConfirmDialog,
}))

jest.mock('@open-mercato/core/modules/sales/lib/frontend/documentTotalsEvents', () => ({
  emitSalesDocumentTotalsRefresh: (...args: unknown[]) => mockEmitTotalsRefresh(...args),
  subscribeSalesDocumentTotalsRefresh: () => () => undefined,
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldForms', () => ({
  fetchCustomFieldFormStructure: async () => ({ fields: [], definitions: [] }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => mockEmptyWidgets,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: () => null,
  LoadingMessage: () => null,
  TabEmptyState: ({ action }: { action?: { label: string; onClick: () => void } }) =>
    action ? <button type="button" onClick={action.onClick}>{action.label}</button> : null,
}))

jest.mock('@open-mercato/ui/backend/detail/AddressCustomFields', () => ({
  AddressCustomFieldEditor: () => null,
  useAddressCustomFields: () => mockAddressFieldStructure,
  useAddressCustomValueDraft: () => mockAddressDraft,
}))

jest.mock('@open-mercato/core/modules/customers/components/AddressEditor', () => ({
  AddressEditor: ({ value, onChange }: { value: Record<string, unknown>; onChange: (next: Record<string, unknown>) => void }) => (
    <input
      aria-label="Address line 1"
      value={typeof value.addressLine1 === 'string' ? value.addressLine1 : ''}
      onChange={(event) => onChange({ ...value, addressLine1: event.target.value })}
    />
  ),
}))

jest.mock('@open-mercato/core/modules/customers/components/detail/CustomFieldValuesList', () => ({
  CustomFieldValuesList: () => null,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/icon-button', () => ({
  IconButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/primitives/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/tooltip', () => ({
  SimpleTooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/primitives/switch-field', () => ({
  SwitchField: ({ label, checked, onCheckedChange }: { label: string; checked?: boolean; onCheckedChange?: (next: boolean) => void }) => (
    <label>
      {label}
      <input type="checkbox" checked={Boolean(checked)} onChange={(event) => onCheckedChange?.(event.target.checked)} />
    </label>
  ),
}))

jest.mock('@open-mercato/ui/primitives/segmented-control', () => ({
  SegmentedControl: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SegmentedControlItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/counter-input', () => ({
  CounterInput: ({ id, value, onChange }: { id?: string; value?: number | null; onChange?: (next: number | null) => void }) => (
    <input
      data-testid={id}
      type="number"
      value={value ?? ''}
      onChange={(event) => onChange?.(event.target.value === '' ? null : Number(event.target.value))}
    />
  ),
}))

jest.mock('@open-mercato/ui/primitives/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => <label {...props}>{children}</label>,
}))

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => null,
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: () => null,
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { sales: { sales_payment: 'sales:sales_payment', sales_return: 'sales:sales_return' } },
}))

let crudFormMountCount = 0
let capturedCrudFormProps: {
  formId?: string
  resourceKind?: string
  resourceId?: string
  onSubmit?: (values: Record<string, unknown>) => Promise<void>
  onSubmitSuccess?: () => Promise<void> | void
} | null = null

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: typeof capturedCrudFormProps) => {
    capturedCrudFormProps = props
    React.useEffect(() => {
      crudFormMountCount += 1
    }, [])
    return <form id={props?.formId} />
  },
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, rowActions }: { data: Array<{ id: string }>; rowActions?: (row: { id: string }) => React.ReactNode }) => (
    <div>
      {data.map((row) => (
        <div key={row.id} data-testid={`row-${row.id}`}>
          {rowActions ? rowActions(row) : null}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id} type="button" data-testid={`action-${item.id}`} onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  ),
}))

let capturedAdjustmentSubmit: ((values: Record<string, unknown>) => Promise<void>) | null = null
let capturedAdjustmentSubmitSuccess: (() => Promise<void> | void) | null = null
let capturedAdjustmentDocumentId: string | null | undefined
jest.mock('../AdjustmentDialog', () => ({
  AdjustmentDialog: ({
    open,
    documentId,
    onSubmit,
    onSubmitSuccess,
  }: {
    open?: boolean
    documentId?: string | null
    onSubmit: (values: Record<string, unknown>) => Promise<void>
    onSubmitSuccess?: () => Promise<void> | void
  }) => {
    capturedAdjustmentDocumentId = documentId
    capturedAdjustmentSubmit = onSubmit
    capturedAdjustmentSubmitSuccess = onSubmitSuccess ?? null
    return open ? <div data-testid="adjustment-dialog-open" /> : null
  },
}))

let capturedLineSaved: (() => Promise<void>) | null = null
jest.mock('../LineItemDialog', () => ({
  LineItemDialog: ({ onSaved }: { onSaved?: () => Promise<void> }) => {
    capturedLineSaved = onSaved ?? null
    return null
  },
}))

jest.mock('../ShipmentDialog', () => ({
  ShipmentDialog: () => null,
}))

jest.mock('../ReturnEditDialog', () => ({
  ReturnEditDialog: () => null,
}))

jest.mock('../../PriceWithCurrency', () => ({
  PriceWithCurrency: () => null,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: () => null,
  createDictionaryMap: () => ({}),
  normalizeDictionaryEntries: () => [],
}))

import { SalesDocumentAddressesSection } from '../AddressesSection'
import { SalesDocumentAdjustmentsSection } from '../AdjustmentsSection'
import { SalesDocumentItemsSection } from '../ItemsSection'
import { SalesShipmentsSection } from '../ShipmentsSection'
import { SalesDocumentPaymentsSection } from '../PaymentsSection'
import { PaymentDialog } from '../PaymentDialog'
import { ReturnDialog } from '../ReturnDialog'
import { SalesReturnsSection } from '../ReturnsSection'

const ORDER_ID = 'order-14013'
const V1 = '2026-12-22T10:00:00.000Z'
const V2 = '2026-12-22T10:01:00.000Z'

describe('sales document tab lock & version synchronization (#14013)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    scopedHeaders = {}
    recordedScopedHeaders.length = 0
    crudFormMountCount = 0
    capturedCrudFormProps = null
    capturedAdjustmentSubmit = null
    capturedAdjustmentSubmitSuccess = null
    capturedAdjustmentDocumentId = undefined
    capturedLineSaved = null
    nextMutationBlockError = null
    capturedRetryMutation = null
    mockConfirm.mockResolvedValue(true)
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    mockApiCallOrThrow.mockResolvedValue({ ok: true, result: { updatedAt: V2 } })
    mockCreateCrud.mockResolvedValue({ ok: true, result: { id: 'created-1' } })
    mockUpdateCrud.mockResolvedValue({ ok: true, result: { id: 'updated-1' } })
    mockDeleteCrud.mockResolvedValue({ ok: true })
  })

  it('AddressesSection saves under canonical record-lock:sales.order:<id> and invokes both onUpdated and awaited onReload', async () => {
    const onUpdated = jest.fn()
    let finishReload: () => void = () => {}
    const onReload = jest.fn(() => new Promise<void>((resolve) => { finishReload = resolve }))

    render(
      <SalesDocumentAddressesSection
        documentId={ORDER_ID}
        kind="order"
        customerId="cust-1"
        documentUpdatedAt={V1}
        shippingAddressSnapshot={{ addressLine1: 'Old Street 1', city: 'Warsaw' }}
        onUpdated={onUpdated}
        onReload={onReload}
      />,
    )

    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: 'New Street 2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    expect(mockRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: `record-lock:sales.order:${ORDER_ID}` }),
      expect.objectContaining({
        context: expect.objectContaining({
          formId: `record-lock:sales.order:${ORDER_ID}`,
          resourceKind: 'sales.order',
          resourceId: ORDER_ID,
        }),
      }),
    )
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ updatedAt: V2 }))
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(mockFlash).not.toHaveBeenCalledWith('Document updated.', 'success')

    await act(async () => { finishReload() })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Document updated.', 'success'))
  })

  it('AddressesSection still runs onUpdated and onReload after a Keep my changes conflict retry', async () => {
    const onUpdated = jest.fn()
    const onReload = jest.fn().mockResolvedValue(undefined)
    nextMutationBlockError = new Error('Record conflict detected')

    render(
      <SalesDocumentAddressesSection
        documentId={ORDER_ID}
        kind="order"
        customerId="cust-1"
        documentUpdatedAt={V1}
        shippingAddressSnapshot={{ addressLine1: 'Old Street 1', city: 'Warsaw' }}
        onUpdated={onUpdated}
        onReload={onReload}
      />,
    )

    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: 'Retried Street 3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(capturedRetryMutation).not.toBeNull())
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
    expect(onUpdated).not.toHaveBeenCalled()
    expect(onReload).not.toHaveBeenCalled()

    await act(async () => {
      const ok = await capturedRetryMutation?.()
      expect(ok).toBe(true)
    })

    expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1)
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ updatedAt: V2 }))
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(mockFlash).toHaveBeenCalledWith('Document updated.', 'success')
  })

  it('AdjustmentsSection awaits onDocumentChanged before closing dialog and honors reviewed conflict version', async () => {
    let finishRefresh: () => void = () => {}
    const onDocumentChanged = jest.fn(() => new Promise<void>((resolve) => { finishRefresh = resolve }))
    scopedHeaders = {
      'x-om-record-lock-resolution': 'accept_mine',
      'x-om-record-lock-kind': 'sales.order',
      'x-om-record-lock-resource-id': ORDER_ID,
      'x-om-record-lock-conflict-id': 'conflict-1',
      [OPTIMISTIC_LOCK_HEADER_NAME]: V2,
    }

    render(
      <SalesDocumentAdjustmentsSection
        documentId={ORDER_ID}
        kind="order"
        currencyCode="PLN"
        documentUpdatedAt={V1}
        onDocumentChanged={onDocumentChanged}
      />,
    )

    await waitFor(() => expect(capturedAdjustmentSubmit).not.toBeNull())
    expect(capturedAdjustmentDocumentId).toBe(ORDER_ID)
    let submitDone = false
    let pending: Promise<void> = Promise.resolve()
    await act(async () => {
      await capturedAdjustmentSubmit?.({ kind: 'custom', label: 'Handling', amountNet: 10, amountGross: 12.3 })
      pending = Promise.resolve(capturedAdjustmentSubmitSuccess?.()).then(() => {
        submitDone = true
      })
      await Promise.resolve()
    })

    await waitFor(() => expect(onDocumentChanged).toHaveBeenCalledTimes(1))
    expect(recordedScopedHeaders).toContainEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: V2 })
    expect(submitDone).toBe(false)

    await act(async () => {
      finishRefresh()
      await pending
    })
    expect(submitDone).toBe(true)
  })

  it('keeps quote tabs (Addresses, Adjustments, Items) bound to canonical record-lock:sales.quote:<id>', async () => {
    const QUOTE_ID = 'quote-14013'
    const onUpdated = jest.fn()
    const onReload = jest.fn().mockResolvedValue(undefined)
    render(
      <SalesDocumentAddressesSection
        documentId={QUOTE_ID}
        kind="quote"
        customerId="cust-1"
        documentUpdatedAt={V1}
        shippingAddressSnapshot={{ addressLine1: 'Quote St 1', city: 'Warsaw' }}
        onUpdated={onUpdated}
        onReload={onReload}
      />,
    )

    fireEvent.change(screen.getByLabelText('Address line 1'), { target: { value: 'Quote St 2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Update addresses' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    expect(mockRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: `record-lock:sales.quote:${QUOTE_ID}` }),
      expect.objectContaining({
        context: expect.objectContaining({
          formId: `record-lock:sales.quote:${QUOTE_ID}`,
          resourceKind: 'sales.quote',
          resourceId: QUOTE_ID,
        }),
      }),
    )
    expect(onUpdated).toHaveBeenCalledWith(expect.objectContaining({ updatedAt: V2 }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('AddressesSection additional address delete passes the address row id (not parent documentId) as resourceId', async () => {
    const EXTRA_ADDR_ID = 'doc-addr-99'
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses')) {
        return {
          ok: true,
          result: {
            items: [
              {
                id: EXTRA_ADDR_ID,
                name: 'Warehouse',
                address_line1: 'Dock 5',
                city: 'Gdansk',
                updated_at: V1,
              },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    render(
      <SalesDocumentAddressesSection
        documentId={ORDER_ID}
        kind="order"
        customerId="cust-1"
        documentUpdatedAt={V1}
      />,
    )

    await waitFor(() => expect(screen.getByText('Warehouse')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Remove address' }))

    await waitFor(() =>
      expect(mockRunMutation).toHaveBeenCalledWith(
        expect.objectContaining({ contextId: `sales-document-addresses:order:${ORDER_ID}` }),
        expect.objectContaining({
          context: expect.objectContaining({
            resourceKind: 'sales.document_address',
            resourceId: EXTRA_ADDR_ID,
          }),
        }),
      ),
    )
  })

  it('ItemsSection awaits onDocumentChanged on line save and delete', async () => {
    const onDocumentChanged = jest.fn().mockResolvedValue(undefined)
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/order-lines')) {
        return {
          ok: true,
          result: {
            items: [
              { id: 'line-1', name: 'Item A', quantity: 1, unit_price_gross: 10, currency_code: 'PLN' },
              { id: 'line-2', name: 'Item B', quantity: 1, unit_price_gross: 20, currency_code: 'PLN' },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    render(
      <SalesDocumentItemsSection
        documentId={ORDER_ID}
        kind="order"
        currencyCode="PLN"
        documentUpdatedAt={V1}
        onDocumentChanged={onDocumentChanged}
      />,
    )

    await waitFor(() => expect(screen.getByText('Item A')).toBeInTheDocument())
    await act(async () => {
      await capturedLineSaved?.()
    })
    expect(onDocumentChanged).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0])
    await waitFor(() => expect(mockDeleteCrud).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onDocumentChanged).toHaveBeenCalledTimes(2))
    expect(mockRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: `record-lock:sales.order:${ORDER_ID}` }),
      expect.objectContaining({
        context: expect.objectContaining({
          formId: `record-lock:sales.order:${ORDER_ID}`,
          resourceKind: 'sales.order',
          resourceId: ORDER_ID,
        }),
      }),
    )
  })

  it('ShipmentsSection guards shipment delete under canonical record-lock:sales.order:<id> and awaits onDocumentChanged', async () => {
    const onDocumentChanged = jest.fn().mockResolvedValue(undefined)
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/shipments')) {
        return {
          ok: true,
          result: {
            items: [
              { id: 'ship-1', shipment_number: 'SHP-1', status: 'packed', items: [{ id: 'si-1', order_line_id: 'line-1', quantity: 1 }] },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    const { container } = render(
      <SalesShipmentsSection
        orderId={ORDER_ID}
        currencyCode="PLN"
        documentUpdatedAt={V1}
        onDocumentChanged={onDocumentChanged}
      />,
    )

    await waitFor(() => expect(screen.getByText(/SHP-1/)).toBeInTheDocument())
    const deleteButtons = Array.from(container.querySelectorAll('button')).filter((btn) =>
      btn.className.includes('text-destructive'),
    )
    expect(deleteButtons.length).toBeGreaterThan(0)
    fireEvent.click(deleteButtons[0])

    await waitFor(() => expect(mockDeleteCrud).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onDocumentChanged).toHaveBeenCalledTimes(1))
    expect(mockRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: `record-lock:sales.order:${ORDER_ID}` }),
      expect.objectContaining({
        context: expect.objectContaining({
          formId: `record-lock:sales.order:${ORDER_ID}`,
          resourceKind: 'sales.order',
          resourceId: ORDER_ID,
        }),
      }),
    )
  })

  it('PaymentDialog binds canonical record-lock formId/resourceKind and calls onSaved + closes only in onSubmitSuccess', async () => {
    const onSaved = jest.fn().mockResolvedValue(undefined)
    const onOpenChange = jest.fn()

    render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="PLN"
        orderId={ORDER_ID}
        organizationId="org-1"
        tenantId="tenant-1"
        documentUpdatedAt={V1}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    )

    expect(capturedCrudFormProps?.formId).toBe(`record-lock:sales.order:${ORDER_ID}`)
    expect(capturedCrudFormProps?.resourceKind).toBe('sales.order')
    expect(capturedCrudFormProps?.resourceId).toBe(ORDER_ID)

    await act(async () => {
      await capturedCrudFormProps?.onSubmit?.({ amount: '25', paymentMethodId: '', paymentReference: '', receivedAt: '', statusEntryId: '' })
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(onSaved).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()

    await act(async () => {
      await capturedCrudFormProps?.onSubmitSuccess?.()
    })
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('PaymentDialog does not remount CrudForm when lookup options finish loading asynchronously', async () => {
    let resolveMethods: ((value: unknown) => void) | null = null
    let resolvePaymentStatuses: ((value: unknown) => void) | null = null
    let resolveOrderStatuses: ((value: unknown) => void) | null = null

    mockApiCall.mockImplementation((url: string) => {
      if (url.startsWith('/api/sales/payment-methods')) {
        return new Promise((resolve) => {
          resolveMethods = resolve
        })
      }
      if (url.startsWith('/api/sales/payment-statuses')) {
        return new Promise((resolve) => {
          resolvePaymentStatuses = resolve
        })
      }
      if (url.startsWith('/api/sales/order-statuses')) {
        return new Promise((resolve) => {
          resolveOrderStatuses = resolve
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })

    render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="PLN"
        orderId={ORDER_ID}
        organizationId="org-1"
        tenantId="tenant-1"
        documentUpdatedAt={V1}
        onOpenChange={jest.fn()}
        onSaved={jest.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => {
      expect(resolveMethods).not.toBeNull()
      expect(resolvePaymentStatuses).not.toBeNull()
      expect(resolveOrderStatuses).not.toBeNull()
    })
    const mountsBeforeLookups = crudFormMountCount

    await act(async () => {
      resolveMethods?.({ ok: true, result: { items: [{ id: 'pm-1', name: 'Card', code: 'card' }] } })
      resolvePaymentStatuses?.({ ok: true, result: { items: [{ id: 'ps-1', value: 'paid', label: 'Paid' }] } })
      resolveOrderStatuses?.({ ok: true, result: { items: [{ id: 'os-1', value: 'paid', label: 'Paid' }] } })
    })

    expect(crudFormMountCount).toBe(mountsBeforeLookups)
  })

  it('PaymentsSection registers canonical record-lock:sales.order:<id> guard context', async () => {
    render(
      <SalesDocumentPaymentsSection
        orderId={ORDER_ID}
        currencyCode="PLN"
        documentUpdatedAt={V1}
        onTotalsChange={jest.fn().mockResolvedValue(undefined)}
      />,
    )

    await waitFor(() => {
      expect(mockUseGuardedMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          contextId: `record-lock:sales.order:${ORDER_ID}`,
          enabled: true,
        }),
      )
    })
  })

  it('ReturnDialog guards creation under canonical record-lock:sales.order:<id> and awaits onSaved before closing', async () => {
    let finishSaved: () => void = () => {}
    const onSaved = jest.fn(() => new Promise<void>((resolve) => { finishSaved = resolve }))
    const onClose = jest.fn()

    render(
      <ReturnDialog
        open
        orderId={ORDER_ID}
        lines={[{ id: 'line-1', title: 'Widget', lineNumber: 1, quantity: 2, returnedQuantity: 0, shippedQuantity: 2 }]}
        documentUpdatedAt={V1}
        onClose={onClose}
        onSaved={onSaved}
      />,
    )

    fireEvent.change(screen.getByTestId('return-qty-line-1'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create return' }))

    await waitFor(() => expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1))
    expect(mockRunMutation).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: `record-lock:sales.order:${ORDER_ID}` }),
      expect.objectContaining({
        context: expect.objectContaining({
          formId: `record-lock:sales.order:${ORDER_ID}`,
          resourceKind: 'sales.order',
          resourceId: ORDER_ID,
        }),
      }),
    )
    expect(onSaved).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => { finishSaved() })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('ReturnsSection awaits onDocumentChanged after deleting a return', async () => {
    const onDocumentChanged = jest.fn().mockResolvedValue(undefined)
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/returns')) {
        return {
          ok: true,
          result: {
            items: [
              { id: 'ret-1', return_number: 'RET-1', status: 'approved', updated_at: V1, total_gross_amount: 10 },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    render(
      <SalesReturnsSection
        orderId={ORDER_ID}
        currencyCode="PLN"
        documentUpdatedAt={V1}
        onDocumentChanged={onDocumentChanged}
      />,
    )

    await waitFor(() => expect(screen.getByText('RET-1')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('action-delete'))

    await waitFor(() => expect(mockDeleteCrud).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onDocumentChanged).toHaveBeenCalledTimes(1))
  })
})
