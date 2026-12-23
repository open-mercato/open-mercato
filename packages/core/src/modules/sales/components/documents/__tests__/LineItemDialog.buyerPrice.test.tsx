/**
 * @jest-environment jsdom
 *
 * Issue #12375: a new line starts at the price the document's customer buys at.
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  CrudCustomField,
  CrudCustomFieldRenderProps,
  CrudField,
} from '@open-mercato/ui/backend/CrudForm'

type FormValues = Record<string, unknown>
type SubmitHandler = (values: FormValues) => Promise<void>

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

const mockApiCall = jest.fn()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()

let capturedSubmit: SubmitHandler | null = null
let mockLatestValues: FormValues = {}

type MockLookupProps = {
  searchPlaceholder?: string
  onChange: (next: string | null) => void
  fetchItems: (query: string) => Promise<Array<{ id: string; title: string; badge?: string }>>
}
const mockLookups = new Map<string, MockLookupProps>()

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: (props: MockLookupProps) => {
    if (props.searchPlaceholder) mockLookups.set(props.searchPlaceholder, props)
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (
    _headers: unknown,
    operation: () => Promise<unknown>,
  ) => operation(),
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

jest.mock('../optimisticLock', () => ({
  ...jest.requireActual('../optimisticLock'),
  handleSectionMutationError: () => false,
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
}))

type ChildrenProps = { children?: React.ReactNode }

jest.mock('@open-mercato/ui/primitives/dialog', () => ({
  Dialog: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogContent: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogHeader: ({ children }: ChildrenProps) => <div>{children}</div>,
  DialogTitle: ({ children }: ChildrenProps) => <h3>{children}</h3>,
}))

jest.mock('@open-mercato/ui/primitives/alert', () => ({
  Alert: ({ children }: ChildrenProps) => <div role="status">{children}</div>,
  AlertDescription: ({ children }: ChildrenProps) => <div>{children}</div>,
  AlertTitle: ({ children }: ChildrenProps) => <strong>{children}</strong>,
}))

jest.mock('@open-mercato/ui/primitives/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}))

const mockSelectHandlers = new Map<string, (next: string) => void>()

jest.mock('@open-mercato/ui/primitives/select', () => {
  type TriggerProps = ChildrenProps & React.ButtonHTMLAttributes<HTMLButtonElement>
  type MockSelectProps = ChildrenProps & {
    value?: string
    onValueChange?: (next: string) => void
  }
  return {
    __esModule: true,
    Select: ({ children, value, onValueChange }: MockSelectProps) => {
      if (onValueChange) {
        mockSelectHandlers.set(value ?? '__empty__', onValueChange)
      }
      return <div>{children}</div>
    },
    SelectTrigger: ({ children, ...props }: TriggerProps) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    SelectValue: ({ placeholder, children }: { placeholder?: React.ReactNode; children?: React.ReactNode }) => (
      <span>{children ?? placeholder ?? ''}</span>
    ),
    SelectContent: ({ children }: ChildrenProps) => <div>{children}</div>,
    SelectItem: ({ children }: ChildrenProps) => <div>{children}</div>,
  }
})

// The dialog's own submit handler is what this test is about, so the form host is
// reduced to a harness that captures `onSubmit` and renders the custom fields.
jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactLib = require('react') as typeof import('react')
  type HarnessProps = {
    fields?: CrudField[]
    initialValues?: FormValues
    onSubmit: SubmitHandler
  }
  const isCustomField = (field: CrudField): field is CrudCustomField =>
    field.type === 'custom' && typeof field.component === 'function'

  const CrudFormHarness = ({ fields = [], initialValues = {}, onSubmit }: HarnessProps) => {
    const [values, setValues] = ReactLib.useState<FormValues>(initialValues)
    ReactLib.useEffect(() => {
      setValues(initialValues)
    }, [initialValues])

    capturedSubmit = onSubmit
    mockLatestValues = values

    const setFormValue = ReactLib.useCallback((id: string, next: unknown) => {
      setValues((current) => ({ ...current, [id]: next }))
    }, [])

    return (
      <form>
        {fields.filter(isCustomField).map((field) => {
          const renderProps: CrudCustomFieldRenderProps = {
            id: field.id,
            value: values[field.id],
            values,
            setValue: (next: unknown) => setFormValue(field.id, next),
            setFormValue,
          }
          return (
            <div key={field.id} data-testid={`field-${field.id}`}>
              {field.component(renderProps)}
            </div>
          )
        })}
      </form>
    )
  }

  return { __esModule: true, CrudForm: CrudFormHarness }
})

const translate = (key: string, fallback?: unknown, params?: Record<string, unknown>) => {
  const base = typeof fallback === 'string' ? fallback : key
  if (!params) return base
  return Object.entries(params).reduce(
    (acc, [name, value]) => acc.split(`{{${name}}}`).join(String(value)),
    base,
  )
}
const organizationScope = { organizationId: 'org-1', tenantId: 'tenant-1' }
let mockLocale = 'en-US'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  useLocale: () => mockLocale,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => organizationScope,
}))

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return {
    __esModule: true,
    Check: IconStub,
    DollarSign: IconStub,
    Loader2: IconStub,
    Search: IconStub,
    Settings: IconStub,
    X: IconStub,
  }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: () => null,
  renderDictionaryIcon: () => null,
  renderDictionaryColor: () => null,
}))

import { LineItemDialog } from '../LineItemDialog'

type Row = { id: string; unit_price_net: string; tax_rate?: number }
// Prices per piece, before tax. A box holds 12 pieces.
const listRow: Row = { id: 'list', unit_price_net: '100.00', tax_rate: 23 }
const contractRow: Row = { id: 'contract', unit_price_net: '85.50' }
const contractTierRow: Row = { id: 'contract-50', unit_price_net: '79.00', tax_rate: 23 }

let catalogRows: Row[] = []
let productUnit = 'pc'
let contractTax: number | undefined = 23
let variants: Array<Record<string, unknown>> = []
let answerBuyerPrice: (query: URLSearchParams) => Promise<{ ok: boolean; result: unknown }>
const priceAnswer = (priceId: string | null) => ({
  ok: true,
  result: { price: priceId ? { priceId, priceMode: 'net' } : null },
})
const contractAnswer = async (query: URLSearchParams) =>
  priceAnswer(Number(query.get('quantity')) >= 50 ? 'contract-50' : 'contract')

const routeApiCall = async (url: string) => {
  const query = new URLSearchParams(url.split('?')[1])
  const items = (rows: unknown[]) => ({ ok: true, result: { items: rows } })
  if (url.startsWith('/api/sales/buyer-price')) return answerBuyerPrice(query)
  if (url.startsWith('/api/catalog/variants')) return items(variants)
  if (url.startsWith('/api/catalog/product-unit-conversions')) {
    return items([{ unit_code: 'box', to_base_factor: 12, is_active: true }])
  }
  if (url.startsWith('/api/catalog/prices')) {
    const rows = query.get('ids')
      ? [contractRow, contractTierRow].filter((row) => row.id === query.get('ids'))
      : catalogRows
    return items(rows.map((row) => ({ unit_price_gross: null, currency_code: 'USD', tax_rate: contractTax, ...row })))
  }
  if (url.startsWith('/api/catalog/products?')) {
    return items([{ id: 'prod-1', title: 'Desk', sku: 'D-1', default_unit: 'pc', default_sales_unit: productUnit, tax_rate: 8 }])
  }
  return items([])
}

const buyerQueries = () =>
  mockApiCall.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/api/sales/buyer-price'))
    .map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])))
const lookup = (placeholder: string) => mockLookups.get(placeholder) as MockLookupProps
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
const pick = async (placeholder: string, id: string | null) => {
  await act(async () => { lookup(placeholder).onChange(id) })
  await settle()
}
const typeInto = async (field: string, value: string) => {
  const input = screen.getByTestId(`field-${field}`).querySelector('input') as HTMLInputElement
  await act(async () => { fireEvent.change(input, { target: { value } }) })
  await settle()
}
const offeredPrices = async () => {
  let offered: Awaited<ReturnType<MockLookupProps['fetchItems']>> = []
  await act(async () => { offered = await lookup('Select price').fetchItems('') })
  return offered.map((item) => [item.id, item.badge])
}
const currentPrice = () => [mockLatestValues.priceId, mockLatestValues.unitPrice, mockLatestValues.priceMode]

const addProductLine = async (customerId: string | null = 'acme') => {
  render(
    <LineItemDialog
      open kind="quote" documentId="quote-1" currencyCode="USD" customerId={customerId} channelId="web"
      organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
    />,
  )
  await act(async () => { await lookup('Search product').fetchItems('Desk') })
  await pick('Search product', 'prod-1')
  await waitFor(() => expect(mockLatestValues.productId).toBe('prod-1'))
  await settle()
}

describe('LineItemDialog customer price (issue #12375)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLookups.clear()
    mockSelectHandlers.clear()
    mockLatestValues = {}
    mockLocale = 'en-US'
    catalogRows = [listRow]
    productUnit = 'pc'
    contractTax = 23
    variants = [{ id: 'var-1', name: 'Oak', sku: 'O' }]
    answerBuyerPrice = contractAnswer
    mockApiCall.mockImplementation((url: string) => routeApiCall(url))
    mockCreateCrud.mockResolvedValue({ ok: true })
  })

  it('starts a new line at the customer price and marks it in the list', async () => {
    await addProductLine()

    expect(currentPrice()).toEqual(['contract', '85.5', 'net'])
    expect(buyerQueries().at(-1)).toEqual({
      kind: 'quote', customerId: 'acme', channelId: 'web', currencyCode: 'USD',
      productId: 'prod-1', variantId: 'var-1', quantity: '1',
    })
    expect(await offeredPrices()).toEqual([
      ['contract', 'Price for this customer'],
      ['list', undefined],
    ])

    await act(async () => { await capturedSubmit?.(mockLatestValues) })
    expect(mockCreateCrud.mock.calls[0][1]).toMatchObject({ currencyCode: 'USD', unitPriceNet: '85.5', quantity: 1 })
  })

  it('moves an untouched price to the tier of the new quantity and back', async () => {
    await addProductLine()
    await typeInto('quantity', '50')
    expect(currentPrice()).toEqual(['contract-50', '79', 'net'])
    await typeInto('quantity', '49')
    expect(currentPrice()).toEqual(['contract', '85.5', 'net'])
  })

  it.each([
    ['typed', () => typeInto('unitPrice', '80'), ['contract', '80', 'net']],
    ['picked', () => pick('Select price', 'list'), ['list', '100', 'gross']],
    ['picked as the customer price', () => pick('Select price', 'contract'), ['contract', '85.5', 'net']],
  ])('keeps a price the operator %s when the quantity or variant changes', async (_case, choose, expected) => {
    variants.push({ id: 'var-2', name: 'Ash', sku: 'A' })
    await addProductLine()
    await choose()
    await typeInto('quantity', '50')
    await pick('Search variant', 'var-2')
    expect(buyerQueries().at(-1)).toMatchObject({ variantId: 'var-2', quantity: '50' })
    expect(currentPrice()).toEqual(expected)
  })

  it('keeps the picked amount as a manual price when its row stops applying', async () => {
    await addProductLine()
    await pick('Select price', 'list')
    catalogRows = [{ id: 'unrelated', unit_price_net: '10.00' }]
    await typeInto('quantity', '50')
    expect(currentPrice()).toEqual([null, '100', 'gross'])
  })

  it('leaves the price empty without a match, and removes a preselected one that no longer applies', async () => {
    answerBuyerPrice = async (query) => priceAnswer(query.get('quantity') === '1' ? 'contract' : null)
    await addProductLine()
    await typeInto('quantity', '5')
    expect(currentPrice()).toEqual([null, '', 'net'])
  })

  it('falls back to choosing from the list when the operator may not resolve the price', async () => {
    answerBuyerPrice = async () => ({ ok: false, result: { error: 'Forbidden' } })
    await addProductLine()
    expect(currentPrice()).toEqual([null, '', 'gross'])
    expect(await offeredPrices()).toEqual([['list', undefined]])
  })

  it('reports transport failures and keeps manual price selection available', async () => {
    const error = new TypeError('Network unavailable')
    answerBuyerPrice = async () => { throw error }
    await addProductLine()
    expect(reportTelemetryError).toHaveBeenCalledWith(error, {
      module: 'sales', code: 'sales.buyer_price_request_failed',
    })
    expect(currentPrice()).toEqual([null, '', 'gross'])
    expect(await offeredPrices()).toEqual([['list', undefined]])
  })

  it('does not report cancelled price requests', async () => {
    answerBuyerPrice = async () => { throw new DOMException('Cancelled', 'AbortError') }
    await addProductLine()
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('keeps the saved price of an existing line', async () => {
    render(
      <LineItemDialog
        open kind="quote" documentId="quote-1" currencyCode="USD" customerId="acme" channelId="web"
        organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
        initialLine={{
          id: 'line-1', name: 'Desk', productId: 'prod-1', productVariantId: 'var-1', quantity: 1, quantityUnit: 'pc',
          normalizedQuantity: 1, normalizedUnit: 'pc', currencyCode: 'USD', unitPriceNet: 82, unitPriceGross: 100.86,
          taxRate: 23, totalNet: 82, totalGross: 100.86, priceMode: 'net', uomSnapshot: null, catalogSnapshot: null,
          metadata: { priceId: 'contract', priceMode: 'net' },
        }}
      />,
    )
    await waitFor(() => expect(buyerQueries().at(-1)).toMatchObject({ customerId: 'acme', quantity: '1' }))
    await settle()
    expect(currentPrice()).toEqual(['contract', '82', 'net'])
    await typeInto('quantity', '50')
    expect(buyerQueries().at(-1)).toMatchObject({ quantity: '50' })
    expect(currentPrice()).toEqual(['contract', '82', 'net'])
  })

  it('does not ask for a price without a customer', async () => {
    await addProductLine(null)
    expect(buyerQueries()).toEqual([])
    expect(currentPrice()).toEqual([null, '', 'gross'])
  })

  it('resolves the price again when the same product is picked again', async () => {
    variants = []
    await addProductLine()
    await typeInto('unitPrice', '80')
    await pick('Search product', 'prod-1')
    expect(currentPrice()).toEqual(['contract', '85.5', 'net'])
  })

  it('ignores the answer for an earlier quantity that arrives last', async () => {
    await addProductLine()
    let releaseFirst: () => void = () => {}
    const first = new Promise<void>((resolve) => { releaseFirst = resolve })
    answerBuyerPrice = async (query) => {
      if (query.get('quantity') === '5') await first
      return contractAnswer(query)
    }
    await typeInto('quantity', '5')
    await typeInto('quantity', '50')
    releaseFirst()
    await settle()
    expect(currentPrice()).toEqual(['contract-50', '79', 'net'])
  })

  it('looks the tier up in base units and prices the sales unit', async () => {
    productUnit = 'box'
    await addProductLine()
    expect(buyerQueries().at(-1)).toMatchObject({ quantity: '12' })
    expect(currentPrice()).toEqual(['contract', '1026', 'net'])
    await typeInto('quantity', '5')
    expect(buyerQueries().at(-1)).toMatchObject({ quantity: '60' })
    expect(currentPrice()).toEqual(['contract-50', '948', 'net'])
  })

  it('keeps the product tax rate when the customer price has none', async () => {
    contractTax = undefined
    await addProductLine()
    expect(currentPrice()).toEqual(['contract', '85.5', 'net'])
    expect(mockLatestValues.taxRate).toBe(8)
  })

  it('restores the product tax rate when a preselected customer price no longer applies', async () => {
    answerBuyerPrice = async (query) => priceAnswer(query.get('quantity') === '1' ? 'contract' : null)
    await addProductLine()
    expect(mockLatestValues.taxRate).toBe(23)
    await typeInto('quantity', '5')
    expect(currentPrice()).toEqual([null, '', 'net'])
    expect(mockLatestValues.taxRate).toBe(8)
  })

  it('clears the previous customer badge when reopened without a customer', async () => {
    const { rerender } = render(
      <LineItemDialog
        open kind="quote" documentId="quote-1" currencyCode="USD" customerId="acme" channelId="web"
        organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
      />,
    )
    await act(async () => { await lookup('Search product').fetchItems('Desk') })
    await pick('Search product', 'prod-1')
    await waitFor(() => expect(currentPrice()).toEqual(['contract', '85.5', 'net']))

    rerender(
      <LineItemDialog
        open={false} kind="quote" documentId="quote-1" currencyCode="USD" customerId="acme" channelId="web"
        organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
      />,
    )
    rerender(
      <LineItemDialog
        open kind="quote" documentId="quote-1" currencyCode="USD" customerId={null} channelId="web"
        organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
      />,
    )
    await act(async () => { await lookup('Search product').fetchItems('Desk') })
    await pick('Search product', 'prod-1')
    expect(await offeredPrices()).toEqual([['list', undefined]])
    expect(currentPrice()).toEqual([null, '', 'gross'])
  })

  it('formats a preselected customer price with the Polish decimal comma and submits cleanly', async () => {
    mockLocale = 'pl-PL'
    await addProductLine()
    expect(currentPrice()).toEqual(['contract', '85,5', 'net'])
    await typeInto('quantity', '50')
    expect(currentPrice()).toEqual(['contract-50', '79', 'net'])
    await typeInto('quantity', '49')
    expect(currentPrice()).toEqual(['contract', '85,5', 'net'])

    await act(async () => { await capturedSubmit?.(mockLatestValues) })
    expect(mockCreateCrud.mock.calls[0][1]).toMatchObject({ currencyCode: 'USD', unitPriceNet: '85.5', quantity: 49 })
  })

  it('ignores empty Select onValueChange events emitted while defaultSalesUnit options are still loading', async () => {
    productUnit = 'box'
    let releaseConversions: () => void = () => {}
    const conversionsGate = new Promise<void>((resolve) => { releaseConversions = resolve })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/catalog/product-unit-conversions')) {
        await conversionsGate
      }
      return routeApiCall(url)
    })

    render(
      <LineItemDialog
        open kind="order" documentId="order-1" currencyCode="USD" customerId="acme" channelId="web"
        organizationId="org-1" tenantId="tenant-1" onOpenChange={() => {}} onSaved={async () => {}}
      />,
    )
    await act(async () => { await lookup('Search product').fetchItems('Desk') })
    await act(async () => { lookup('Search product').onChange('prod-1') })

    // Simulate Radix SelectBubbleInput emitting onValueChange('') when value='box' has no SelectItem yet
    expect(mockLatestValues.quantityUnit).toBe('box')
    await act(async () => { mockSelectHandlers.get('box')?.('') })
    expect(mockLatestValues.quantityUnit).toBe('box')

    releaseConversions()
    await waitFor(() => expect(currentPrice()).toEqual(['contract', '1026', 'net']))
    expect(buyerQueries().at(-1)).toMatchObject({ quantity: '12' })
  })
})
