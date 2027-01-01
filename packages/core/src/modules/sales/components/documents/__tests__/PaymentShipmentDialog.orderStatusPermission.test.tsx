/**
 * @jest-environment jsdom
 *
 * Regression test for issue #14656: PaymentDialog and ShipmentDialog must hide
 * order/line status-change fields (and avoid fetching those status dictionaries
 * or sending those fields on submit) whenever the signed-in user does not hold
 * `sales.orders.manage`.
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import type { CrudField, CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'

type ChromePolicy = { state: 'pending' | 'failed' | 'ready'; features?: readonly string[] }

let mockChromePolicy: ChromePolicy = { state: 'ready', features: [] }
let capturedFields: CrudField[] = []
let capturedGroups: CrudFormGroup[] = []
let capturedSubmit: ((values: Record<string, unknown>) => Promise<void>) | null = null

const mockApiCall = jest.fn()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChromePolicy: () => mockChromePolicy,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (_headers: unknown, operation: () => Promise<unknown>) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  updateCrud: (...args: unknown[]) => mockUpdateCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string) => new Error(message),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../optimisticLock', () => ({
  handleSectionMutationError: () => false,
  salesDocumentMutationVersion: () => '2026-12-29T00:00:00.000Z',
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
}))

jest.mock('lucide-react', () => ({
  __esModule: true,
  CreditCard: () => null,
  MapPin: () => null,
  Truck: () => null,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => <label {...props}>{children}</label>,
}))

jest.mock('@open-mercato/ui/primitives/switch', () => ({
  Switch: () => null,
}))

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => null,
}))

jest.mock('@open-mercato/ui/primitives/amount-input', () => ({
  AmountInput: () => null,
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: () => null,
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_payment: 'sales:sales_payment',
      sales_shipment: 'sales:sales_shipment',
    },
  },
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  __esModule: true,
  CrudForm: ({
    fields = [],
    groups = [],
    onSubmit,
  }: {
    fields?: CrudField[]
    groups?: CrudFormGroup[]
    onSubmit: (values: Record<string, unknown>) => Promise<void>
  }) => {
    capturedFields = fields
    capturedGroups = groups
    capturedSubmit = onSubmit
    return <form />
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en-US',
}))

import { PaymentDialog } from '../PaymentDialog'
import { ShipmentDialog } from '../ShipmentDialog'

const baseLines = [{ id: 'line-1', title: 'Product A', lineNumber: 1, quantity: 2, thumbnail: null }]
const baseAddress = { addressLine1: '1 Main Street', city: 'Townsville', postalCode: '12345', country: 'US' }

describe('PaymentDialog & ShipmentDialog order-status permission gating (issue #14656)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedFields = []
    capturedGroups = []
    capturedSubmit = null
    mockChromePolicy = { state: 'ready', features: [] }
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    mockCreateCrud.mockResolvedValue({ ok: true, result: { id: 'created-id' } })
    mockUpdateCrud.mockResolvedValue({ ok: true })
  })

  it('hides documentStatusEntryId and skips /api/sales/order-statuses in PaymentDialog without sales.orders.manage', async () => {
    mockChromePolicy = { state: 'ready', features: ['sales.orders.view', 'sales.payments.manage'] }

    render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )

    await act(async () => {})

    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')
    expect(
      mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-statuses')),
    ).toBe(false)

    await act(async () => {
      await capturedSubmit?.({
        amount: '15',
        documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
      })
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(mockCreateCrud.mock.calls[0][1]).not.toHaveProperty('documentStatusEntryId')
  })

  it('shows documentStatusEntryId and loads /api/sales/order-statuses in PaymentDialog with sales.orders.manage', async () => {
    mockChromePolicy = { state: 'ready', features: ['sales.orders.manage', 'sales.payments.manage'] }

    render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )

    await waitFor(() => {
      expect(
        mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-statuses')),
      ).toBe(true)
    })

    expect(capturedFields.map((field) => field.id)).toContain('documentStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).toContain('statusChanges')

    await act(async () => {
      await capturedSubmit?.({
        amount: '15',
        documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
      })
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(mockCreateCrud.mock.calls[0][1]).toMatchObject({
      documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
    })
  })

  it('hides status fields fail-closed while chrome policy is pending and reveals them once sales.orders.manage resolves', async () => {
    mockChromePolicy = { state: 'pending' }

    const { rerender } = render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )

    await act(async () => {})
    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(
      mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-statuses')),
    ).toBe(false)

    mockChromePolicy = { state: 'ready', features: ['sales.*'] }
    rerender(
      <PaymentDialog
        open
        mode="create"
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )

    await waitFor(() => {
      expect(
        mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-statuses')),
      ).toBe(true)
    })
    expect(capturedFields.map((field) => field.id)).toContain('documentStatusEntryId')
  })

  it('hides documentStatusEntryId and lineStatusEntryId and skips status fetches in ShipmentDialog without sales.orders.manage', async () => {
    mockChromePolicy = { state: 'ready', features: ['sales.orders.view', 'sales.shipments.manage'] }

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-1"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={() => 2}
        shippingAddressSnapshot={baseAddress}
        onClose={() => {}}
        onSaved={async () => {}}
      />,
    )

    await act(async () => {})

    const fieldIds = capturedFields.map((field) => field.id)
    expect(fieldIds).not.toContain('documentStatusEntryId')
    expect(fieldIds).not.toContain('lineStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')
    expect(
      mockApiCall.mock.calls.some(
        ([url]) =>
          String(url).startsWith('/api/sales/order-statuses') ||
          String(url).startsWith('/api/sales/order-line-statuses'),
      ),
    ).toBe(false)

    await act(async () => {
      await capturedSubmit?.({
        shipmentNumber: 'SHP-1',
        shippingMethodId: 'method-1',
        items: { 'line-1': 1 },
        addShippingAdjustment: false,
        documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
        lineStatusEntryId: '88888888-8888-4888-8888-888888888888',
      })
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(mockCreateCrud.mock.calls[0][1]).not.toHaveProperty('documentStatusEntryId')
    expect(mockCreateCrud.mock.calls[0][1]).not.toHaveProperty('lineStatusEntryId')
  })

  it('shows documentStatusEntryId and lineStatusEntryId and loads statuses in ShipmentDialog with sales.orders.manage', async () => {
    mockChromePolicy = { state: 'ready', features: ['sales.orders.manage', 'sales.shipments.manage'] }

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-1"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={() => 2}
        shippingAddressSnapshot={baseAddress}
        onClose={() => {}}
        onSaved={async () => {}}
      />,
    )

    await waitFor(() => {
      expect(
        mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-statuses')),
      ).toBe(true)
      expect(
        mockApiCall.mock.calls.some(([url]) => String(url).startsWith('/api/sales/order-line-statuses')),
      ).toBe(true)
    })

    const fieldIds = capturedFields.map((field) => field.id)
    expect(fieldIds).toContain('documentStatusEntryId')
    expect(fieldIds).toContain('lineStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).toContain('statusChanges')

    await act(async () => {
      await capturedSubmit?.({
        shipmentNumber: 'SHP-2',
        shippingMethodId: 'method-1',
        items: { 'line-1': 1 },
        addShippingAdjustment: false,
        documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
        lineStatusEntryId: '88888888-8888-4888-8888-888888888888',
      })
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
    expect(mockCreateCrud.mock.calls[0][1]).toMatchObject({
      documentStatusEntryId: '99999999-9999-4999-8999-999999999999',
      lineStatusEntryId: '88888888-8888-4888-8888-888888888888',
    })
  })

  it('fails closed when chrome policy is failed and in edit mode even with sales.orders.manage', async () => {
    mockChromePolicy = { state: 'failed' }
    const { unmount } = render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )
    await act(async () => {})
    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')
    unmount()

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-1"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={() => 2}
        shippingAddressSnapshot={baseAddress}
        onClose={() => {}}
        onSaved={async () => {}}
      />,
    )
    await act(async () => {})
    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(capturedFields.map((field) => field.id)).not.toContain('lineStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')

    mockApiCall.mockClear()
    mockChromePolicy = { state: 'ready', features: ['sales.orders.manage', 'sales.payments.manage', 'sales.shipments.manage'] }

    render(
      <PaymentDialog
        open
        mode="edit"
        payment={{ id: 'pay-1', amount: '10', currencyCode: 'USD' }}
        currencyCode="USD"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )
    await act(async () => {})
    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')

    render(
      <ShipmentDialog
        open
        mode="edit"
        shipment={{ id: 'shp-1', shipmentNumber: 'SHP-1', items: [{ id: 'si-1', orderLineId: 'line-1', quantity: 1 }] }}
        lines={baseLines}
        orderId="order-1"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={() => 2}
        shippingAddressSnapshot={baseAddress}
        onClose={() => {}}
        onSaved={async () => {}}
      />,
    )
    await act(async () => {})
    expect(capturedFields.map((field) => field.id)).not.toContain('documentStatusEntryId')
    expect(capturedFields.map((field) => field.id)).not.toContain('lineStatusEntryId')
    expect(capturedGroups.map((group) => group.id)).not.toContain('statusChanges')
    expect(
      mockApiCall.mock.calls.some(
        ([url]) =>
          String(url).startsWith('/api/sales/order-statuses') ||
          String(url).startsWith('/api/sales/order-line-statuses'),
      ),
    ).toBe(false)
  })

  it('fetches /api/sales/order-statuses and /api/sales/order-line-statuses only once when ShipmentDialog opens', async () => {
    mockChromePolicy = { state: 'ready', features: ['sales.orders.manage', 'sales.shipments.manage'] }
    let resolveLineStatuses: ((value: unknown) => void) | null = null
    mockApiCall.mockImplementation((url: unknown) => {
      const target = String(url)
      if (target.startsWith('/api/sales/order-statuses')) {
        return Promise.resolve({
          ok: true,
          result: { items: [{ id: 'order-status-1', value: 'confirmed', label: 'Confirmed' }] },
        })
      }
      if (target.startsWith('/api/sales/order-line-statuses')) {
        return new Promise((resolve) => {
          resolveLineStatuses = resolve
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-1"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={() => 2}
        shippingAddressSnapshot={baseAddress}
        onClose={() => {}}
        onSaved={async () => {}}
      />,
    )

    await waitFor(() => {
      expect(
        mockApiCall.mock.calls.filter(([url]) => String(url).startsWith('/api/sales/order-statuses')),
      ).toHaveLength(1)
    })
    await act(async () => {
      resolveLineStatuses?.({
        ok: true,
        result: { items: [{ id: 'line-status-1', value: 'packed', label: 'Packed' }] },
      })
    })
    await waitFor(() => {
      expect(
        mockApiCall.mock.calls.filter(([url]) => String(url).startsWith('/api/sales/order-line-statuses')),
      ).toHaveLength(1)
    })
    expect(
      mockApiCall.mock.calls.filter(([url]) => String(url).startsWith('/api/sales/order-statuses')),
    ).toHaveLength(1)
  })
})
