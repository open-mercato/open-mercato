/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import type { CrudCustomField, CrudCustomFieldRenderProps, CrudField } from '@open-mercato/ui/backend/CrudForm'
import type { LookupSelectItem } from '@open-mercato/ui/backend/inputs'
import plSalesDict from '../../../i18n/pl.json'

const mockApiCall = jest.fn()

let capturedFetchPaymentItems: ((query?: string) => Promise<LookupSelectItem[]>) | null = null

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: async (_headers: unknown, operation: () => Promise<unknown>) => operation(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
  updateCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  createCrudFormError: (message: string) => new Error(message),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldValues', () => ({
  collectCustomFieldValues: () => ({}),
}))

jest.mock('../optimisticLock', () => ({
  handleSectionMutationError: () => false,
}))

jest.mock('@open-mercato/ui/hooks/useDialogKeyHandler', () => ({
  useDialogKeyHandler: () => () => {},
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

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => null,
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: ({
    fetchItems,
    searchPlaceholder,
  }: {
    fetchItems?: (query?: string) => Promise<LookupSelectItem[]>
    searchPlaceholder?: string
  }) => {
    if (searchPlaceholder?.toLowerCase().includes('płatności') || searchPlaceholder?.toLowerCase().includes('payment')) {
      capturedFetchPaymentItems = fetchItems ?? null
    }
    return null
  },
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: { sales: { sales_payment: 'sales:sales_payment' } },
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const isCustomField = (field: CrudField): field is CrudCustomField =>
    field.type === 'custom' && typeof field.component === 'function'

  const CrudFormHarness = ({
    fields = [],
    initialValues = {},
  }: {
    fields?: CrudField[]
    initialValues?: Record<string, unknown>
  }) => (
    <form>
      {fields.filter(isCustomField).map((field) => {
        const props: CrudCustomFieldRenderProps = {
          id: field.id,
          value: initialValues[field.id],
          values: initialValues,
          setValue: () => {},
          setFormValue: () => {},
        }
        return <div key={field.id}>{field.component(props)}</div>
      })}
    </form>
  )

  return { __esModule: true, CrudForm: CrudFormHarness }
})

const polishDict = plSalesDict as Record<string, string>

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => polishDict[key] ?? fallback ?? key,
  useLocale: () => 'pl-PL',
}))

jest.mock('lucide-react', () => ({
  __esModule: true,
  CreditCard: () => null,
}))

import { PaymentDialog } from '../PaymentDialog'

describe('PaymentDialog seeded payment method localization (issue #11808)', () => {
  const allMethods = [
    { id: 'pm-card', name: 'Credit Card', code: 'card' },
    { id: 'pm-bank', name: 'Bank Transfer', code: 'bank-transfer' },
    { id: 'pm-cod', name: 'Cash on Delivery', code: 'cod' },
    { id: 'pm-custom', name: 'BLIK Instant', code: 'blik' },
  ]

  beforeEach(() => {
    jest.clearAllMocks()
    capturedFetchPaymentItems = null
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/sales/payment-methods')) {
        const parsed = new URL(`http://localhost${url}`)
        const search = parsed.searchParams.get('search')
        if (!search) {
          return { ok: true, result: { items: allMethods } }
        }
        const term = search.toLowerCase()
        return {
          ok: true,
          result: {
            items: allMethods.filter(
              (item) => item.name.toLowerCase().includes(term) || item.code.toLowerCase().includes(term),
            ),
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })
  })

  it('localizes default seeded payment methods in Polish, preserves custom methods, and supports localized search', async () => {
    render(
      <PaymentDialog
        open
        mode="create"
        currencyCode="PLN"
        orderId="order-1"
        organizationId="org-1"
        tenantId="tenant-1"
        onOpenChange={() => {}}
      />,
    )

    await waitFor(() => expect(capturedFetchPaymentItems).not.toBeNull())

    let items: LookupSelectItem[] = []
    await act(async () => {
      items = await capturedFetchPaymentItems!('')
    })

    expect(items.map((item) => ({ id: item.id, title: item.title, subtitle: item.subtitle }))).toEqual([
      { id: 'pm-card', title: 'Karta kredytowa', subtitle: 'card' },
      { id: 'pm-bank', title: 'Przelew bankowy', subtitle: 'bank-transfer' },
      { id: 'pm-cod', title: 'Płatność przy odbiorze', subtitle: 'cod' },
      { id: 'pm-custom', title: 'BLIK Instant', subtitle: 'blik' },
    ])

    let filtered: LookupSelectItem[] = []
    await act(async () => {
      filtered = await capturedFetchPaymentItems!('Przelew')
    })

    expect(filtered.map((item) => ({ id: item.id, title: item.title }))).toEqual([
      { id: 'pm-bank', title: 'Przelew bankowy' },
    ])
  })
})
