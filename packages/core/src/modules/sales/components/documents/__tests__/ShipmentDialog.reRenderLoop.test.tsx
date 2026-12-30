/**
 * @jest-environment jsdom
 *
 * Regression test for issue #3529:
 * Opening the "Add Shipment" dialog used to trigger an infinite React re-render
 * loop ("Maximum update depth exceeded", originating from the bootstrap effect's
 * `setFormResetKey`) whenever `baseAddressOptions` received a fresh array
 * reference on every render. That happened when the parent passed a content-equal
 * but new-reference `shippingAddressSnapshot` object (exactly what happens after a
 * customer/address is added to the order), because the snapshot memos churned.
 *
 * The dialog must treat content-equal snapshots as referentially stable so the
 * on-open bootstrap effect (which bumps `formResetKey` and remounts the form) does
 * NOT re-fire on every render.
 */
import * as React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import { ShipmentDialog } from '../ShipmentDialog'

jest.setTimeout(20000)

let capturedChargeField: ((props: Record<string, unknown>) => React.ReactNode) | undefined
let capturedShipmentSubmit: ((values: Record<string, unknown>) => Promise<void>) | undefined
let crudFormMountCount = 0

const mockApiCall = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: any[]) => mockReportTelemetryError(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: any[]) => mockApiCall(...args),
  readScopedApiRequestHeaders: () => ({}),
  withScopedApiRequestHeaders: async (_headers: any, fn: any) => fn(),
}))

const mockBuildOptimisticLockHeader = jest.fn((version?: string | null) =>
  version ? { 'x-om-expected-updated-at': version } : {},
)
jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: (version?: string | null) => mockBuildOptimisticLockHeader(version),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn().mockResolvedValue({ ok: true }),
  updateCrud: jest.fn().mockResolvedValue({ ok: true }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string, fieldErrors?: Record<string, string>) => {
    const error = new Error(message) as Error & { fieldErrors?: Record<string, string> }
    if (fieldErrors && Object.keys(fieldErrors).length) error.fieldErrors = fieldErrors
    return error
  },
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../optimisticLock', () => ({
  handleSectionMutationError: jest.fn(),
  rowOptimisticVersion: () => undefined,
  salesDocumentMutationVersion: () => '2026-12-18T00:00:00.000Z',
}))

jest.mock('@open-mercato/core/modules/sales/lib/frontend/documentTotalsEvents', () => ({
  emitSalesDocumentTotalsRefresh: jest.fn(),
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
}))

jest.mock('lucide-react', () => ({
  MapPin: () => null,
  Truck: () => null,
}))

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  ...jest.requireActual('@open-mercato/ui/primitives/input'),
  Input: (props: any) => <input {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/textarea', () => ({
  Textarea: (props: any) => <textarea {...props} />,
}))

jest.mock('@open-mercato/ui/primitives/label', () => ({
  Label: ({ children, ...props }: any) => <label {...props}>{children}</label>,
}))

jest.mock('@open-mercato/ui/primitives/switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: any) => (
    <input
      type="checkbox"
      checked={!!checked}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      {...props}
    />
  ),
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: ({ value, onChange, fetchItems }: any) => {
    const ReactLib = require('react')
    const [items, setItems] = ReactLib.useState([])
    ReactLib.useEffect(() => {
      let cancelled = false
      fetchItems().then((next: any[]) => {
        if (!cancelled) setItems(next)
      })
      return () => {
        cancelled = true
      }
    }, [fetchItems])
    return (
      <select value={value ?? ''} onChange={(event) => onChange?.(event.target.value || null)}>
        <option value="">Select</option>
        {items.map((item: any) => (
          <option key={item.id} value={item.id}>{item.title}</option>
        ))}
      </select>
    )
  },
}))

// CrudForm receives `key={formResetKey}` from ShipmentDialog, so every time the
// dialog bumps `formResetKey` (which happens inside the address-bootstrapping
// effect) this mock unmounts and remounts, incrementing the counter. A stable
// dialog must NOT remount the form when only the snapshot *reference* changes.
// The tripwire converts a re-introduced infinite loop into a fast, clear failure
// instead of an out-of-memory crash.
jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactLib = require('react')
  return {
    CrudForm: ({ fields = [], onSubmit }: any) => {
      capturedShipmentSubmit = onSubmit
      capturedChargeField = fields.find((field: { id: string }) => field.id === 'shippingChargeNet')?.component
      ReactLib.useEffect(() => {
        crudFormMountCount += 1
        if (crudFormMountCount > 50) {
          throw new Error('[test] ShipmentDialog bootstrap effect re-render loop detected')
        }
      }, [])
      const addressField = fields.find((field: any) => field.id === 'shipmentAddressId')
      const AddressField = addressField?.component
      return (
        <form>
          {AddressField ? <AddressField value="" setValue={() => {}} /> : null}
        </form>
      )
    },
  }
})

// Stable translator reference (mirrors the production I18nProvider, whose `t` is
// memoized on [locale, dict]) so the test isolates the snapshot-reference bug.
const translate = (key: string, fallback?: unknown, params?: Record<string, unknown>) => {
  const template = typeof fallback === 'string' ? fallback : key
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}/g, (_, token) =>
    params[token] === undefined ? `{{${token}}}` : String(params[token]),
  )
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  // ShipmentDialog formats money in the app locale, so the mock pins it rather than letting the
  // component fall back to the runner's default (#5105).
  useLocale: () => 'en-US',
}))

const baseLines = [
  { id: 'line-1', title: 'Product A', lineNumber: 1, quantity: 2, thumbnail: null },
]

const computeAvailable = () => 5
const noop = () => {}
const noopAsync = async () => {}

// Content-equal snapshot, but a brand-new object reference on every call —
// simulating an unmemoized prop handed down by the order detail page.
const makeSnapshot = () => ({
  addressLine1: '1 Main Street',
  city: 'Townsville',
  postalCode: '12345',
  country: 'US',
})

const renderDialog = () => (
  <ShipmentDialog
    open
    mode="create"
    shipment={null}
    lines={baseLines}
    orderId="order-1"
    currencyCode="USD"
    organizationId="org-1"
    tenantId="tenant-1"
    computeAvailable={computeAvailable}
    shippingAddressSnapshot={makeSnapshot()}
    onClose={noop}
    onSaved={noopAsync}
  />
)

describe('ShipmentDialog re-render stability (issue #3529)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    crudFormMountCount = 0
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
  })

  it('does not remount the form when the snapshot reference changes but content does not', async () => {
    const { rerender } = render(renderDialog())

    // Let the on-open async loaders (shipping methods, addresses, statuses) settle.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const baselineMounts = crudFormMountCount

    // Simulate the parent re-rendering repeatedly, each time handing the dialog a
    // brand-new snapshot object that is content-equal to the previous one.
    for (let pass = 0; pass < 4; pass += 1) {
      rerender(renderDialog())
      await act(async () => {
        await Promise.resolve()
      })
    }

    // Before the fix, each content-equal rerender re-ran the bootstrap effect and
    // bumped `formResetKey`, remounting the form once per pass. With stable
    // `baseAddressOptions`, none of those rerenders should remount the form.
    expect(crudFormMountCount).toBe(baselineMounts)
  })

  it('loads a document address once and returns the freshly loaded option to the lookup', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/document-addresses?')) {
        return {
          ok: true,
          result: {
            items: [{
              id: 'document-address-1',
              name: 'Warehouse',
              address_line1: '10 Shipping Lane',
              city: 'Portland',
              postal_code: '97201',
              country: 'US',
            }],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-with-additional-address"
        currencyCode="USD"
        organizationId="org-1"
        tenantId="tenant-1"
        computeAvailable={computeAvailable}
        shippingAddressSnapshot={null}
        onClose={noop}
        onSaved={noopAsync}
      />,
    )

    expect(await screen.findByRole('option', { name: 'Warehouse' })).toBeInTheDocument()
    await waitFor(() => {
      const addressRequests = mockApiCall.mock.calls.filter(([url]) =>
        String(url).startsWith('/api/sales/document-addresses?'),
      )
      expect(addressRequests).toHaveLength(1)
    })
    expect(crudFormMountCount).toBe(2)
  })
  it('refuses a foreign shipping adjustment before creating a shipment', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await expect(capturedShipmentSubmit?.({ shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: true })).rejects.toMatchObject({
        message: expect.stringContaining('Enter net and gross shipping charges'),
        fieldErrors: {
          shippingChargeNet: 'Enter the net shipping charge in PLN.',
          shippingChargeGross: 'Enter the gross shipping charge in PLN.',
        },
      })
    })
    expect(createCrud).not.toHaveBeenCalled()
    await act(async () => {
      await capturedShipmentSubmit?.({ shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: false })
    })
    expect(createCrud).toHaveBeenCalledTimes(1)
    expect(createCrud).toHaveBeenCalledWith('sales/shipments', expect.objectContaining({ orderId: 'order-1', shippingMethodId: 'usd-method', items: [{ orderLineId: 'line-1', quantity: 2 }] }), expect.anything())
  })

  it.each([
    { amount: '80', currencyCode: 'PLN', succeeds: true, expectedError: null },
    { amount: '80', currencyCode: 'USD', succeeds: false, expectedError: 'Enter the shipping charge in PLN.' },
    { amount: '-1', currencyCode: 'PLN', succeeds: false, expectedError: 'Shipping charge cannot be negative.' },
    { amount: 'invalid', currencyCode: 'PLN', succeeds: false, expectedError: 'Enter a valid shipping charge in PLN.' },
    { amount: '1.001', currencyCode: 'PLN', succeeds: false, expectedError: 'Too many decimal places for PLN (max 2).' },
  ])('validates explicit document-currency charge before mutations: %j', async ({ amount, currencyCode, succeeds, expectedError }) => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('tax-rates') ? [{ id: 'tax-23', name: 'VAT', rate: '23', organizationId: 'org-1', tenantId: 'tenant-1' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    if (succeeds) {
      render(React.createElement(capturedChargeField!, { value: undefined, setValue: jest.fn(), values: { shippingMethodId: 'usd-method', addShippingAdjustment: true } }))
      expect(screen.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })).toHaveValue('')
      expect(screen.getByText('PLN')).toBeInTheDocument()
    }
    const values = { shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: true,
      shippingChargeTaxRateId: 'tax-23', shippingChargeNet: { amount, currencyCode }, shippingChargeGross: { amount: '98.40', currencyCode: 'PLN' } }
    await act(async () => {
      if (succeeds) await capturedShipmentSubmit?.(values)
      else {
        await expect(capturedShipmentSubmit?.(values)).rejects.toMatchObject({
          message: expectedError,
          fieldErrors: { shippingChargeNet: expectedError },
        })
      }
    })
    if (!succeeds) {
      expect(createCrud).not.toHaveBeenCalled()
      return
    }
    expect(createCrud).toHaveBeenCalledTimes(2)
    expect(createCrud).toHaveBeenNthCalledWith(1, 'sales/shipments', expect.objectContaining({ orderId: 'order-1' }), expect.anything())
    expect(createCrud).toHaveBeenNthCalledWith(2, 'sales/order-adjustments', expect.objectContaining({
      amountNet: '80', amountGross: '98.4', currencyCode: 'PLN', calculatorKey: 'shipping-provider:flat-rate',
      metadata: expect.objectContaining({ shipmentId: 'shipment-id', calculation: 'manual_document_currency', manualOverride: true, taxRateId: 'tax-23', taxRate: 23 }),
    }), expect.anything())
  })

  it('marks only Tax class when net and gross manual shipping charges differ without a tax class (#14994)', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    let caughtError: (Error & { fieldErrors?: Record<string, string> }) | null = null
    await act(async () => {
      try {
        await capturedShipmentSubmit?.({
          shipmentNumber: 'S-14994',
          shippingMethodId: 'usd-method',
          items: { 'line-1': 1 },
          addShippingAdjustment: true,
          shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
          shippingChargeGross: { amount: '12.30', currencyCode: 'PLN' },
          shippingChargeTaxRateId: '',
        })
      } catch (err) {
        caughtError = err as Error & { fieldErrors?: Record<string, string> }
      }
    })
    expect(caughtError).not.toBeNull()
    expect(caughtError?.message).toBe('Select a tax class when net and gross shipping charges differ.')
    expect(caughtError?.fieldErrors).toEqual({
      shippingChargeTaxRateId: 'Select a tax class when net and gross shipping charges differ.',
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('marks only Tax class when the selected tax class is invalid or from another organization', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('tax-rates') ? [{ id: 'tax-other', name: 'Other Org VAT', rate: '23', organizationId: 'other-org', tenantId: 'tenant-1' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    let caughtError: (Error & { fieldErrors?: Record<string, string> }) | null = null
    await act(async () => {
      try {
        await capturedShipmentSubmit?.({
          shipmentNumber: 'S-14994-TAX',
          shippingMethodId: 'usd-method',
          items: { 'line-1': 1 },
          addShippingAdjustment: true,
          shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
          shippingChargeGross: { amount: '12.30', currencyCode: 'PLN' },
          shippingChargeTaxRateId: 'tax-other',
        })
      } catch (err) {
        caughtError = err as Error & { fieldErrors?: Record<string, string> }
      }
    })
    expect(caughtError).not.toBeNull()
    expect(caughtError?.message).toBe('Select a valid tax class for this organization.')
    expect(caughtError?.fieldErrors).toEqual({
      shippingChargeTaxRateId: 'Select a valid tax class for this organization.',
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('marks only the missing or invalid amount field without flagging the already valid amount field', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})

    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-1',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '', currencyCode: 'PLN' },
      })).rejects.toMatchObject({
        message: 'Enter the gross shipping charge in PLN.',
        fieldErrors: { shippingChargeGross: 'Enter the gross shipping charge in PLN.' },
      })
    })

    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-1',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '-2', currencyCode: 'PLN' },
      })).rejects.toMatchObject({
        message: 'Shipping charge cannot be negative.',
        fieldErrors: { shippingChargeGross: 'Shipping charge cannot be negative.' },
      })
    })

    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-1',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12.345', currencyCode: 'PLN' },
      })).rejects.toMatchObject({
        message: 'Too many decimal places for PLN (max 2).',
        fieldErrors: { shippingChargeGross: 'Too many decimal places for PLN (max 2).' },
      })
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('allows equal net and gross manual charges (including zero) without a tax class', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await capturedShipmentSubmit?.({
        shipmentNumber: 'S-ZERO',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '0', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '0.00', currencyCode: 'PLN' },
        shippingChargeTaxRateId: '',
      })
    })
    expect(createCrud).toHaveBeenCalledTimes(2)
  })

  it('reports and marks only Tax class when tax-rate lookup fails or returns a blank rate', async () => {
    const networkFailure = new Error('network down')
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.includes('tax-rates')) throw networkFailure
      return {
        ok: true,
        result: {
          items: url.startsWith('/api/sales/orders?')
            ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }]
            : url.includes('shipping-methods')
              ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }]
              : url.includes('currencies/currencies')
                ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }]
                : [],
        },
      }
    })
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})

    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-TAX-ERR',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12.30', currencyCode: 'PLN' },
        shippingChargeTaxRateId: 'tax-23',
      })).rejects.toMatchObject({
        message: 'Could not verify the selected tax class. Try again or contact an administrator.',
        fieldErrors: {
          shippingChargeTaxRateId: 'Could not verify the selected tax class. Try again or contact an administrator.',
        },
      })
    })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(networkFailure, {
      module: 'sales',
      code: 'sales.shipment_tax_rate_lookup_failed',
    })

    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: {
        items: url.includes('shipping-methods')
          ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }]
          : url.includes('tax-rates')
            ? [{ id: 'tax-blank', name: 'Blank VAT', rate: '   ', organizationId: 'org-1', tenantId: 'tenant-1' }]
            : url.includes('currencies/currencies')
              ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }]
              : [],
      },
    }))

    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-TAX-BLANK',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12.30', currencyCode: 'PLN' },
        shippingChargeTaxRateId: 'tax-blank',
      })).rejects.toMatchObject({
        message: 'Select a valid tax class for this organization.',
        fieldErrors: {
          shippingChargeTaxRateId: 'Select a valid tax class for this organization.',
        },
      })
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('parses decimal-comma amounts, marks only missing net, sets aria-invalid on errors, and handles missing scope/currency', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: {
        items: url.startsWith('/api/sales/orders?')
          ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }]
          : url.includes('shipping-methods')
            ? [{ id: 'usd-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'USD', baseRateNet: '9.90', baseRateGross: '9.90' }]
            : url.includes('tax-rates')
              ? [{ id: 'tax-23', name: 'VAT', rate: '23', organizationId: 'org-1', tenantId: 'tenant-1' }]
              : url.includes('currencies/currencies')
                ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }]
                : [],
      },
    }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)
    const { rerender } = render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})

    // aria-invalid toggles on AmountInput when error prop is present
    const cleanRender = render(React.createElement(capturedChargeField!, { value: { amount: '10', currencyCode: 'PLN' }, setValue: jest.fn(), values: { shippingMethodId: 'usd-method', addShippingAdjustment: true } }))
    expect(screen.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })).not.toHaveAttribute('aria-invalid')
    cleanRender.unmount()
    const errorRender = render(React.createElement(capturedChargeField!, { value: { amount: '-1', currencyCode: 'PLN' }, setValue: jest.fn(), values: { shippingMethodId: 'usd-method', addShippingAdjustment: true }, error: 'Shipping charge cannot be negative.' }))
    expect(screen.getByRole('textbox', { name: 'Shipping charge (net, document currency)' })).toHaveAttribute('aria-invalid', 'true')
    errorRender.unmount()

    // Net-only missing flags only shippingChargeNet
    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-NET-MISS',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12.30', currencyCode: 'PLN' },
      })).rejects.toMatchObject({
        message: 'Enter the net shipping charge in PLN.',
        fieldErrors: { shippingChargeNet: 'Enter the net shipping charge in PLN.' },
      })
    })

    // Decimal comma over-precision flags only gross; valid decimal comma saves cleanly
    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-COMMA-ERR',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10,00', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12,345', currencyCode: 'PLN' },
        shippingChargeTaxRateId: 'tax-23',
      })).rejects.toMatchObject({
        message: 'Too many decimal places for PLN (max 2).',
        fieldErrors: { shippingChargeGross: 'Too many decimal places for PLN (max 2).' },
      })
    })

    await act(async () => {
      await capturedShipmentSubmit?.({
        shipmentNumber: 'S-COMMA-OK',
        shippingMethodId: 'usd-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
        shippingChargeNet: { amount: '10,00', currencyCode: 'PLN' },
        shippingChargeGross: { amount: '12,30', currencyCode: 'PLN' },
        shippingChargeTaxRateId: 'tax-23',
      })
    })
    expect(createCrud).toHaveBeenCalledTimes(2)

    // Missing scope returns form-level error with no fieldErrors
    rerender(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId={null} tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    let scopeErr: (Error & { fieldErrors?: Record<string, string> }) | null = null
    await act(async () => {
      try {
        await capturedShipmentSubmit?.({ shipmentNumber: 'S-SCOPE', shippingMethodId: 'usd-method', items: { 'line-1': 1 }, addShippingAdjustment: true })
      } catch (err) {
        scopeErr = err as Error & { fieldErrors?: Record<string, string> }
      }
    })
    expect(scopeErr?.message).toBe('Organization and tenant are required to add a shipping adjustment.')
    expect(scopeErr?.fieldErrors).toBeUndefined()

    // Missing document currency returns form-level error with no fieldErrors (manual fields unrendered)
    rerender(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode={null} organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    let codeErr: (Error & { fieldErrors?: Record<string, string> }) | null = null
    await act(async () => {
      try {
        await capturedShipmentSubmit?.({ shipmentNumber: 'S-CODE', shippingMethodId: 'usd-method', items: { 'line-1': 1 }, addShippingAdjustment: true })
      } catch (err) {
        codeErr = err as Error & { fieldErrors?: Record<string, string> }
      }
    })
    expect(codeErr?.message).toContain('Enter net and gross shipping charges')
    expect(codeErr?.fieldErrors).toBeUndefined()
  })

  it.each(['wrong-organization', 'denied', 'missing'] as const)('refuses manual shipping before writes when order precision is %s', async (failure) => {
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: !(url.includes('currencies/currencies') && failure === 'denied'),
      result: { items: url.includes('shipping-methods')
        ? [{ id: 'usd-method', name: 'Ground', currencyCode: 'USD', baseRateNet: '10', baseRateGross: '10' }]
        : url.includes('currencies/currencies') && failure !== 'missing'
          ? [{ code: 'PLN', decimalPlaces: 4, tenantId: 'tenant-1', organizationId: 'other-org' }]
          : [] },
    }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await expect(capturedShipmentSubmit?.({
        shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: true,
        shippingChargeNet: { amount: '80', currencyCode: 'PLN' }, shippingChargeGross: { amount: '98.40', currencyCode: 'PLN' },
      })).rejects.toMatchObject({
        message: 'Could not verify currency precision for PLN. Try again or contact an administrator.',
        fieldErrors: {
          shippingChargeNet: 'Could not verify currency precision for PLN. Try again or contact an administrator.',
          shippingChargeGross: 'Could not verify currency precision for PLN. Try again or contact an administrator.',
        },
      })
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('keeps the native same-currency per-item shipping charge unchanged', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: null }] :
      url.includes('shipping-methods') ? [{ id: 'pln-method', name: 'Ground', currencyCode: 'PLN', baseRateNet: '9.90', baseRateGross: '9.90' }] :
      url.includes('tax-rates') ? [{ id: 'tax-23', name: 'VAT', rate: '23', organizationId: 'org-1', tenantId: 'tenant-1' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await capturedShipmentSubmit?.({ shipmentNumber: 'S-1', shippingMethodId: 'pln-method', items: { 'line-1': 2 }, addShippingAdjustment: true })
    })
    expect(createCrud).toHaveBeenCalledTimes(2)
    expect(createCrud).toHaveBeenNthCalledWith(2, 'sales/order-adjustments', expect.objectContaining({ amountNet: '19.80', amountGross: '19.80', currencyCode: 'PLN', metadata: expect.objectContaining({ calculation: 'per_item_base_rate' }) }), expect.anything())
  })

  it.each([
    ['flat-rate', 'flat-rate', true],
    ['other-provider', 'flat-rate', false],
    [null, 'flat-rate', false],
    [null, null, true],
  ] as const)('checks persisted order provider before charging selected %s', async (selectedProvider, activeProvider, succeeds) => {
    const nativeQuote = { providerKey: activeProvider, currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.3' }
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: nativeQuote }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', providerKey: selectedProvider, currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.3' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 4, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    const values = { shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: true,
      shippingChargeNet: { amount: '80', currencyCode: 'PLN' }, shippingChargeGross: { amount: '80', currencyCode: 'PLN' } }
    await act(async () => {
      if (succeeds) await capturedShipmentSubmit?.(values)
      else await expect(capturedShipmentSubmit?.(values)).rejects.toThrow("Select a shipping method from the order's active provider")
    })
    expect(mockApiCall).toHaveBeenCalledWith('/api/sales/orders?id=order-1&pageSize=1')
    if (succeeds) {
      expect(createCrud).toHaveBeenCalledTimes(2)
      expect(createCrud).toHaveBeenNthCalledWith(2, 'sales/order-adjustments', expect.objectContaining({
        calculatorKey: selectedProvider ? `shipping-provider:${selectedProvider}` : undefined,
        metadata: selectedProvider ? expect.objectContaining({ manualOverride: true }) : expect.not.objectContaining({ manualOverride: true }),
      }), expect.anything())
    } else expect(createCrud).not.toHaveBeenCalled()
    expect(nativeQuote).toEqual({ providerKey: activeProvider, currencyCode: 'USD', baseRateNet: '10', baseRateGross: '12.3' })
  })

  it.each(['missing', 'wrong-organization', 'changed-currency'] as const)('rejects an unavailable or changed order snapshot before writes: %s', async (failure) => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? failure === 'missing' ? [] : [{ id: 'order-1', tenantId: 'tenant-1', organizationId: failure === 'wrong-organization' ? 'other-org' : 'org-1', currencyCode: failure === 'changed-currency' ? 'EUR' : 'PLN' }] :
      url.includes('shipping-methods') ? [{ id: 'usd-method', name: 'Ground', currencyCode: 'USD', baseRateNet: '10', baseRateGross: '10' }] :
      url.includes('currencies/currencies') ? [{ code: 'PLN', decimalPlaces: 4, tenantId: 'tenant-1', organizationId: 'org-1' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await expect(capturedShipmentSubmit?.({ shipmentNumber: 'S-1', shippingMethodId: 'usd-method', items: { 'line-1': 2 }, addShippingAdjustment: true,
        shippingChargeNet: { amount: '80', currencyCode: 'PLN' }, shippingChargeGross: { amount: '80', currencyCode: 'PLN' },
      })).rejects.toThrow('Failed to save shipment.')
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('refuses an automatic charge when the active order quote is foreign', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({ ok: true, result: { items:
      url.startsWith('/api/sales/orders?') ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', shippingMethodSnapshot: { providerKey: 'flat-rate', currencyCode: 'USD' } }] :
      url.includes('shipping-methods') ? [{ id: 'pln-method', name: 'Ground', providerKey: 'flat-rate', currencyCode: 'PLN', baseRateNet: '10', baseRateGross: '10' }] : [],
    } }))
    render(<ShipmentDialog open mode="create" shipment={null} lines={baseLines} orderId="order-1" currencyCode="PLN" organizationId="org-1" tenantId="tenant-1" computeAvailable={computeAvailable} shippingAddressSnapshot={makeSnapshot()} onClose={noop} onSaved={noopAsync} />)
    await act(async () => {})
    await act(async () => {
      await expect(capturedShipmentSubmit?.({ shipmentNumber: 'S-1', shippingMethodId: 'pln-method', items: { 'line-1': 2 }, addShippingAdjustment: true })).rejects.toThrow("Select a shipping method from the order's active provider")
    })
    expect(createCrud).not.toHaveBeenCalled()
  })

  it('refreshes the parent order version before creating the shipping adjustment so a status-updating shipment does not 409', async () => {
    const postShipmentUpdatedAt = '2026-12-22T12:34:56.000Z'
    mockBuildOptimisticLockHeader.mockClear()
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: {
        items: url.startsWith('/api/sales/orders?')
          ? [{ id: 'order-1', tenantId: 'tenant-1', organizationId: 'org-1', currencyCode: 'PLN', updated_at: postShipmentUpdatedAt }]
          : url.includes('shipping-methods')
            ? [{ id: 'pln-method', name: 'Ground', currencyCode: 'PLN', baseRateNet: '10', baseRateGross: '12.3' }]
            : url.includes('currencies/currencies')
              ? [{ code: 'PLN', decimalPlaces: 2, tenantId: 'tenant-1', organizationId: 'org-1' }]
              : [],
      },
    }))
    jest.mocked(createCrud).mockResolvedValue({ ok: true, result: { id: 'shipment-id' } } as Awaited<ReturnType<typeof createCrud>>)

    render(
      <ShipmentDialog
        open
        mode="create"
        shipment={null}
        lines={baseLines}
        orderId="order-1"
        currencyCode="PLN"
        organizationId="org-1"
        tenantId="tenant-1"
        documentUpdatedAt="2026-12-18T00:00:00.000Z"
        computeAvailable={computeAvailable}
        shippingAddressSnapshot={makeSnapshot()}
        onClose={noop}
        onSaved={noopAsync}
      />,
    )
    await act(async () => {})
    await act(async () => {
      await capturedShipmentSubmit?.({
        shipmentNumber: 'S-POST-VERSION',
        shippingMethodId: 'pln-method',
        items: { 'line-1': 1 },
        addShippingAdjustment: true,
      })
    })

    expect(createCrud).toHaveBeenCalledTimes(2)
    expect(mockBuildOptimisticLockHeader).toHaveBeenNthCalledWith(1, '2026-12-18T00:00:00.000Z')
    expect(mockBuildOptimisticLockHeader).toHaveBeenNthCalledWith(2, postShipmentUpdatedAt)
  })

})
