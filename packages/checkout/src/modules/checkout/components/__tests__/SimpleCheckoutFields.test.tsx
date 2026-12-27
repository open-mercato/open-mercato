/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const capturedCrudFormProps: { current: Record<string, unknown> | null } = { current: null }
const mockReadApiResultOrThrow = jest.fn()
const mockScopedHeaders: Array<Record<string, string>> = []

jest.mock('lucide-react', () => {
  const IconStub = () => null
  return new Proxy(
    { __esModule: true },
    { get: (target, prop) => (prop in target ? (target as Record<string | symbol, unknown>)[prop] : IconStub) },
  )
})

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  RecordNotFoundState: () => null,
}))

const mockTranslate = (key: string, params?: unknown) =>
  params && typeof params === 'object' && 'index' in params ? `${key}#${String((params as { index: number }).index)}` : key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'pl-PL',
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    capturedCrudFormProps.current = props
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  ComboboxInput: () => null,
  SwitchableMarkdownInput: () => null,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(async () => ({ ok: true, status: 200, result: null })),
  apiCallOrThrow: jest.fn(async () => ({ ok: true, status: 200, result: null })),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    mockScopedHeaders.push(headers)
    return run()
  },
}))

jest.mock('../CheckoutCurrencySelect', () => ({
  CheckoutCurrencySelect: () => null,
}))

jest.mock('../CustomerFieldsEditor', () => ({
  CustomerFieldsEditor: () => null,
}))

jest.mock('../GatewaySettingsFields', () => ({
  GatewaySettingsFields: () => null,
}))

jest.mock('../LogoUploadField', () => ({
  LogoUploadField: () => null,
}))

import { collectUnparseableAmountPaths, LinkTemplateForm } from '../LinkTemplateForm'
import {
  CartTemplateLinesField,
  hydrateCartTemplateLines,
  toCartTemplateLinesPayload,
  type CartTemplateLineDraft,
} from '../SimpleCheckoutFields'

const LINK_ID = '7a0d4c0e-1b9f-4b8e-9d1e-2f9c6a1b0c01'
const PRODUCT_ID = '7a0d4c0e-1b9f-4b8e-9d1e-2f9c6a1b0c02'
const UPDATED_AT = '2026-12-23T10:00:00.000Z'

function apiLine(overrides: Record<string, unknown> = {}) {
  return {
    id: '7a0d4c0e-1b9f-4b8e-9d1e-2f9c6a1b0c10',
    productId: PRODUCT_ID,
    variantId: null,
    name: 'Coffee beans',
    description: null,
    sku: 'COF-1',
    quantity: 2,
    unitPriceOverride: { amount: '12.50', currencyCode: 'PLN' },
    currencyCode: 'PLN',
    imageUrl: null,
    isQuantityEditable: true,
    sortOrder: 0,
    ...overrides,
  }
}

function persistedLink(checkoutType: 'pay_link' | 'simple_checkout') {
  return {
    id: LINK_ID,
    name: 'Coffee link',
    title: 'Coffee',
    slug: 'coffee',
    checkoutType,
    pricingMode: 'fixed',
    salesChannelId: '7a0d4c0e-1b9f-4b8e-9d1e-2f9c6a1b0c20',
    flatRateShipping: { amount: '9.90', currencyCode: 'PLN' },
    flatRateShippingLabel: 'Courier',
    flatRateShippingTaxRate: '23',
    updatedAt: UPDATED_AT,
    cartTemplateLines: checkoutType === 'simple_checkout'
      ? [apiLine(), apiLine({ id: '7a0d4c0e-1b9f-4b8e-9d1e-2f9c6a1b0c11', name: 'Mug', sku: null, unitPriceOverride: null, sortOrder: 1 })]
      : [],
  }
}

async function renderLinkForm(checkoutType: 'pay_link' | 'simple_checkout') {
  capturedCrudFormProps.current = null
  mockScopedHeaders.length = 0
  mockReadApiResultOrThrow.mockReset()
  mockReadApiResultOrThrow.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'PUT') return { ok: true, slug: 'coffee' }
    if (url.startsWith(`/api/checkout/links/${LINK_ID}`)) return persistedLink(checkoutType)
    return { items: [] }
  })
  render(<LinkTemplateForm mode="link" recordId={LINK_ID} />)
  await waitFor(() => {
    expect((capturedCrudFormProps.current?.initialValues as Record<string, unknown> | undefined)?.name).toBe('Coffee link')
  })
  return capturedCrudFormProps.current as Record<string, unknown>
}

function readPutBody(): Record<string, unknown> {
  const putCall = mockReadApiResultOrThrow.mock.calls.find(([, init]) => init?.method === 'PUT')
  expect(putCall).toBeDefined()
  return JSON.parse(String(putCall?.[1]?.body)) as Record<string, unknown>
}

function draft(overrides: Partial<CartTemplateLineDraft>): CartTemplateLineDraft {
  return { ...hydrateCartTemplateLines([apiLine()], 'pl-PL')[0], ...overrides }
}

describe('cart template line drafts', () => {
  it('hydrates an API line with a locale-formatted fixed price and submits it back in the line currency', () => {
    const [line] = hydrateCartTemplateLines([apiLine()], 'pl-PL')
    expect(line).toMatchObject({ productId: PRODUCT_ID, name: 'Coffee beans', quantity: '2', unitPriceAmount: '12,5', currencyCode: 'PLN' })
    const [payload] = toCartTemplateLinesPayload([{ ...line, unitPriceAmount: '15,75', currencyCode: 'EUR' }], 'pl-PL')
    expect(payload).toMatchObject({
      id: apiLine().id,
      productId: PRODUCT_ID,
      quantity: 2,
      unitPriceOverride: { amount: '15.75', currencyCode: 'EUR' },
      currencyCode: 'EUR',
      isQuantityEditable: true,
    })
  })

  it('sends no override for a blank price and no productId for a line without a product', () => {
    const [payload] = toCartTemplateLinesPayload([draft({ id: undefined, productId: '', unitPriceAmount: ' ' })], 'pl-PL')
    expect(payload.unitPriceOverride).toBeNull()
    expect(payload).not.toHaveProperty('productId')
    expect(payload).not.toHaveProperty('id')
  })

  it('flags an unparseable line price and flat rate only for a simple checkout link', () => {
    const values = {
      checkoutType: 'simple_checkout',
      fixedPriceAmount: 'abc',
      flatRateShippingAmount: '9.9,9',
      cartTemplateLines: [draft({}), draft({ unitPriceAmount: 'abc' })],
    }
    expect(collectUnparseableAmountPaths(values, 'pl-PL')).toEqual(['flatRateShippingAmount', 'cartTemplateLines.1.unitPriceOverride'])
    expect(collectUnparseableAmountPaths({ ...values, checkoutType: 'pay_link' }, 'pl-PL')).toEqual(['fixedPriceAmount'])
  })
})

describe('CartTemplateLinesField', () => {
  const first = draft({ key: 'first', name: 'Coffee beans' })
  const second = draft({ key: 'second', name: 'Mug', currencyCode: 'PLN' })

  it('reorders, removes and adds lines, a new line taking the first line currency', () => {
    const onChange = jest.fn()
    render(<CartTemplateLinesField value={[first, second]} onChange={onChange} errors={{}} fallbackCurrencyCode="USD" />)
    fireEvent.click(screen.getByLabelText('checkout.linkTemplateForm.cartLines.actions.moveDown#1'))
    expect(onChange).toHaveBeenLastCalledWith([second, first])
    fireEvent.click(screen.getByLabelText('checkout.linkTemplateForm.cartLines.actions.remove#1'))
    expect(onChange).toHaveBeenLastCalledWith([second])
    fireEvent.click(screen.getByText('checkout.linkTemplateForm.cartLines.actions.add'))
    const added = onChange.mock.calls.at(-1)?.[0] as CartTemplateLineDraft[]
    expect(added).toHaveLength(3)
    expect(added[2]).toMatchObject({ productId: '', quantity: '1', currencyCode: 'PLN', unitPriceAmount: '' })
    expect((screen.getByLabelText('checkout.linkTemplateForm.cartLines.actions.moveUp#1') as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the server field error of a line', () => {
    render(
      <CartTemplateLinesField
        value={[first, second]}
        onChange={jest.fn()}
        errors={{ 'cartTemplateLines.1.currencyCode': 'All cart lines must use one currency.' }}
        fallbackCurrencyCode="USD"
      />,
    )
    expect(screen.getAllByText('All cart lines must use one currency.')).toHaveLength(1)
  })
})

describe('LinkTemplateForm checkout type', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('hides pricing and the pay-page preview for a simple checkout link and saves the lines with the link in one locked PUT', async () => {
    const props = await renderLinkForm('simple_checkout')
    expect(props.hiddenGroupIds).toEqual(['pricing'])
    expect((props.groups as Array<{ id: string }>).map((group) => group.id)).toContain('cartLines')
    const { queryByText } = render(<>{props.extraActions as React.ReactNode}</>)
    expect(queryByText('checkout.common.actions.preview')).toBeNull()

    const initialValues = props.initialValues as Record<string, unknown>
    const [firstLine, secondLine] = initialValues.cartTemplateLines as CartTemplateLineDraft[]
    await act(async () => {
      await (props.onSubmit as (values: Record<string, unknown>) => Promise<void>)({
        ...initialValues,
        cartTemplateLines: [{ ...secondLine, unitPriceAmount: '30,00' }, firstLine],
        flatRateShippingAmount: '10,20',
        flatRateShippingTaxRate: '8',
        flatRateShippingLabel: 'Express',
      })
    })
    const body = readPutBody()
    expect(body).toMatchObject({
      flatRateShipping: { amount: '10.2', currencyCode: 'PLN' },
      flatRateShippingTaxRate: '8',
      flatRateShippingLabel: 'Express',
    })
    expect(body).not.toHaveProperty('checkoutType')
    expect({ ...initialValues, ...body }).toHaveProperty('checkoutType', 'simple_checkout')
    expect(body).not.toHaveProperty('flatRateShippingAmount')
    expect((body.cartTemplateLines as Array<Record<string, unknown>>).map((line) => [line.name, line.unitPriceOverride])).toEqual([
      ['Mug', { amount: '30', currencyCode: 'PLN' }],
      ['Coffee beans', { amount: '12.5', currencyCode: 'PLN' }],
    ])
    expect(mockReadApiResultOrThrow.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
    expect(Object.values(mockScopedHeaders[0] ?? {})).toContain(UPDATED_AT)
  })

  it('hides the cart lines for a pay link and clears stale lines on save', async () => {
    const props = await renderLinkForm('pay_link')
    expect(props.hiddenGroupIds).toEqual(['cartLines'])
    await act(async () => {
      await (props.onSubmit as (values: Record<string, unknown>) => Promise<void>)(props.initialValues as Record<string, unknown>)
    })
    expect(readPutBody()).toMatchObject({ checkoutType: 'pay_link', cartTemplateLines: [] })
  })
})
