/**
 * @jest-environment jsdom
 *
 * UI-level regression test for issue #5552.
 *
 * The dialog displays money in the application locale, so under Polish a line reads
 * `110,70 USD`. Typing that same `110,70` back into the price field used to be rejected:
 * the submit handler parsed the raw string with `Number()`, which only accepts `.`, and
 * the resulting `NaN` fell into the "must be greater than 0" guard — an error message that
 * described neither what the user did nor what the field wanted.
 *
 * The locale is pinned to `pl-PL` rather than left to the runner: CI resolves `C.UTF-8` to
 * an en-US ICU default, so an `en-US` pin passes on the buggy implementation too and a
 * revert of the locale-aware parse would stay green.
 */
import * as React from 'react'
import { act, render, screen, within } from '@testing-library/react'
import type {
  CrudCustomField,
  CrudCustomFieldRenderProps,
  CrudField,
} from '@open-mercato/ui/backend/CrudForm'
import type { SalesLineRecord } from '../lineItemTypes'

type FormValues = Record<string, unknown>
type SubmitHandler = (values: FormValues) => Promise<void>

const mockApiCall = jest.fn()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()

let capturedSubmit: SubmitHandler | null = null
let capturedValues: FormValues = {}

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
  normalizeCrudServerError: (err: unknown) => {
    const error = err as { message?: string; error?: string }
    return { message: error.error ?? error.message ?? '' }
  },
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

jest.mock('@open-mercato/ui/primitives/select', () => {
  type TriggerProps = ChildrenProps & React.ButtonHTMLAttributes<HTMLButtonElement>
  return {
    __esModule: true,
    Select: ({ children }: ChildrenProps) => <div>{children}</div>,
    SelectTrigger: ({ children, ...props }: TriggerProps) => (
      <button type="button" role="combobox" {...props}>
        {children}
      </button>
    ),
    SelectValue: ({ placeholder }: { placeholder?: React.ReactNode }) => (
      <span>{placeholder ?? ''}</span>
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

    ReactLib.useEffect(() => {
      capturedSubmit = onSubmit
      capturedValues = values
    }, [onSubmit, values])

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

// `jest.mock` is hoisted above these declarations and rejects out-of-scope references that
// are not `mock`-prefixed, so the literal is repeated rather than read from TEST_LOCALE.
const TEST_LOCALE = 'pl-PL'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  useLocale: () => 'pl-PL',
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
import { addDecimals, decimalToString } from '@open-mercato/shared/lib/decimal'
import { createSalesCalculationRegistry } from '../../../lib/calculations'

const renderDialog = (currencyCode = 'USD', initialLine?: SalesLineRecord) =>
  render(
    <LineItemDialog
      open
      kind="order"
      documentId="order-1"
      currencyCode={currencyCode}
      initialLine={initialLine}
      organizationId="org-1"
      tenantId="tenant-1"
      onOpenChange={() => {}}
      onSaved={async () => {}}
    />,
  )

// A custom line keeps the fixture free of catalog lookups, so the assertions isolate the
// number-parsing path the issue is about.
const customLineValues = (quantity: string, unitPrice: string): FormValues => ({
  lineMode: 'custom',
  name: 'Custom line',
  quantity,
  quantityUnit: 'pcs',
  priceMode: 'gross',
  unitPrice,
  taxRate: 0,
  currencyCode: 'USD',
})

const submit = async (quantity: string, unitPrice: string) => {
  await act(async () => {
    await capturedSubmit?.(customLineValues(quantity, unitPrice))
  })
  expect(mockCreateCrud).toHaveBeenCalledTimes(1)
  return mockCreateCrud.mock.calls[0][1] as FormValues
}

const expectRejection = async (quantity: string, unitPrice: string, message: string) => {
  await act(async () => {
    await expect(capturedSubmit?.(customLineValues(quantity, unitPrice))).rejects.toThrow(
      message,
    )
  })
  expect(mockCreateCrud).not.toHaveBeenCalled()
}

describe('LineItemDialog locale decimal separator (issue #5552)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedSubmit = null
    capturedValues = {}
    mockApiCall.mockImplementation(async () => ({ ok: true, result: { items: [] } }))
    mockCreateCrud.mockResolvedValue({ ok: true })
    mockUpdateCrud.mockResolvedValue({ ok: true })
  })

  it('accepts the separator the same screen uses to display the value', async () => {
    renderDialog()
    const payload = await submit('2,5', '110,70')
    expect(payload.quantity).toBe(2.5)
    expect(payload.unitPriceGross).toBe('110.7')
  })

  it('still accepts a dot, so the workaround users learned keeps working', async () => {
    renderDialog()
    const payload = await submit('2.5', '110.70')
    expect(payload.quantity).toBe(2.5)
    expect(payload.unitPriceGross).toBe('110.7')
  })

  it.each([
    {
      priceMode: 'gross',
      price: 110.75,
      exactPrice: null,
      displayedPrice: '110,75',
      submittedPrice: '110.75',
      total: '276.875',
    },
    {
      priceMode: 'net',
      price: 0.12345678901234568,
      exactPrice: '0.123456789012345678',
      displayedPrice: '0,123456789012345678',
      submittedPrice: '0.123456789012345678',
      total: '0.308641972530864195',
    },
  ] as const)('reopens a saved $priceMode price in Polish and submits the same amounts', async ({
    priceMode, price, exactPrice, displayedPrice, submittedPrice, total,
  }) => {
    renderDialog('USD', {
      id: 'line-1',
      name: 'Custom line',
      productId: null,
      productVariantId: null,
      quantity: 2.5,
      quantityUnit: 'pcs',
      normalizedQuantity: 2.5,
      normalizedUnit: 'pcs',
      currencyCode: 'USD',
      unitPriceGross: price,
      unitPriceNet: price,
      ...(priceMode === 'net' ? { unitPriceNetExact: exactPrice } : {}),
      taxRate: 0,
      totalGross: Number(total),
      totalNet: Number(total),
      priceMode: 'gross',
      uomSnapshot: null,
      metadata: { priceMode },
      catalogSnapshot: null,
    })

    expect(within(screen.getByTestId('field-quantity')).getByRole('textbox')).toHaveValue('2,5')
    expect(within(screen.getByTestId('field-unitPrice')).getByRole('textbox')).toHaveValue(displayedPrice)
    await act(async () => {
      await capturedSubmit?.(capturedValues)
    })

    expect(mockUpdateCrud).toHaveBeenCalledTimes(1)
    expect(mockUpdateCrud.mock.calls[0][1]).toMatchObject({
      id: 'line-1',
      quantity: 2.5,
      unitPriceNet: submittedPrice,
      unitPriceGross: submittedPrice,
      totalNetAmount: total,
      totalGrossAmount: total,
    })
  })

  it('submits every digit of a price beyond float precision', async () => {
    renderDialog()
    const payload = await submit('2', '0,123456789012345678')
    expect(payload.unitPriceGross).toBe('0.123456789012345678')
    expect(payload.unitPriceNet).toBe('0.123456789012345678')
    expect(payload.totalGrossAmount).toBe('0.246913578024691356')
  })

  it('uses configured currency precision in the submitted gross-to-net calculation', async () => {
    mockApiCall.mockImplementation(async (url: string) => ({
      ok: true,
      result: { items: url.startsWith('/api/currencies/currencies?code=ETH') ? [{ code: 'ETH', decimalPlaces: 18 }] : [] },
    }))
    renderDialog('ETH')
    await act(async () => {
      await capturedSubmit?.({ ...customLineValues('1', '1'), currencyCode: 'ETH', taxRate: 23 })
    })

    const payload = mockCreateCrud.mock.calls[0][1] as FormValues
    expect(payload.unitPriceGross).toBe('1')
    expect(payload.unitPriceNet).toBe('0.813008130081300813')
    expect(payload.totalNetAmount).toBe('0.813008130081300813')
    const registry = createSalesCalculationRegistry()
    const result = await registry.calculateLine({
      documentKind: 'order',
      context: { currencyCode: 'ETH', amountDecimalPlaces: 18, tenantId: 'tenant-1', organizationId: 'org-1' },
      line: {
        quantity: Number(payload.quantity),
        currencyCode: 'ETH',
        unitPriceNet: Number(payload.unitPriceNet),
        unitPriceNetExact: String(payload.unitPriceNet),
        unitPriceGross: Number(payload.unitPriceGross),
        unitPriceGrossExact: String(payload.unitPriceGross),
        totalGrossAmount: Number(payload.totalGrossAmount),
        totalGrossAmountExact: String(payload.totalGrossAmount),
        taxRate: 23,
      },
    })
    expect(decimalToString(addDecimals(result.netAmountExact!, result.taxAmountExact!))).toBe(result.grossAmountExact)
    expect(mockApiCall.mock.calls.filter(([url]) => String(url).startsWith('/api/currencies/currencies?code=ETH'))).toHaveLength(1)
  })

  it('reports an unparseable price as unparseable rather than as "greater than 0"', async () => {
    renderDialog()
    const example = new Intl.NumberFormat(TEST_LOCALE, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(110.7)
    await expectRejection(
      '2',
      'abc',
      `Enter the unit price as a number, for example ${example}.`,
    )
  })

  it('reports an unparseable quantity as unparseable rather than as "greater than 0"', async () => {
    renderDialog()
    const example = new Intl.NumberFormat(TEST_LOCALE, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(110.7)
    await expectRejection(
      '1,2,3',
      '110,70',
      `Enter the quantity as a number, for example ${example}.`,
    )
  })

  it('keeps the "greater than 0" message for a genuinely zero or blank value', async () => {
    renderDialog()
    await expectRejection('0', '110,70', 'Quantity must be greater than 0.')
  })

  it('translates the createCrud UOM error in the dialog submit handler', async () => {
    renderDialog()
    mockCreateCrud.mockRejectedValue(
      Object.assign(new Error('uom.unit_not_found'), {
        error: 'uom.unit_not_found',
        status: 400,
      }),
    )

    await act(async () => {
      await expect(
        capturedSubmit?.(customLineValues('2', '110,70')),
      ).rejects.toThrow('The specified unit code is not recognized.')
    })
    expect(mockCreateCrud).toHaveBeenCalledTimes(1)
  })
})
