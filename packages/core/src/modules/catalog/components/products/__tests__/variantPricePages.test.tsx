/** @jest-environment jsdom */

import * as React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { OPTIMISTIC_LOCK_HEADER_NAME, OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { CatalogPriceBatchRequest } from '../../../lib/priceBatchProtocol'
import type { CrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import EditVariantPage from '../../../backend/catalog/products/[productId]/variants/[variantId]/page'
import CreateVariantPage from '../../../backend/catalog/products/[productId]/variants/create/page'
import type { VariantFormValues } from '../variantForm'

type FormProps = {
  initialValues: VariantFormValues
  isLoading: boolean
  onSubmit: (values: VariantFormValues) => Promise<void>
  groups: CrudFormGroup[]
  optimisticLockUpdatedAt?: string
}

let mockForm: FormProps | null = null
let mockStoredPrice = '246.0000'
let mockLocale = 'en'
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups', () => ({
  useCatalogCommercialLookups: () => ({ loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: FormProps) => { mockForm = props; return null },
}))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/catalog/products/product-1/variants/variant-1',
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useOptionalLocale: () => mockLocale,
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(), updateCrud: jest.fn(), deleteCrud: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(), readApiResultOrThrow: jest.fn(),
  readScopedApiRequestHeaders: () => ({
    'x-om-ext-optimistic-lock-expected-updated-at': '2026-11-19T10:00:00.000Z',
    'x-contract-extension': 'keep',
  }),
}))
jest.mock('@open-mercato/core/modules/catalog/components/PriceEditorOmnibusRow', () => ({ PriceEditorOmnibusRow: () => null }))

const priceVersion = '2026-11-18T10:00:00.000Z'
const savedVariantVersion = '2026-11-20T10:00:00.000Z'

function priceRequests() {
  return jest.mocked(readApiResultOrThrow).mock.calls
    .filter(([url]) => url === '/api/catalog/prices/batch')
    .map(([, init, options]) => ({
      body: JSON.parse(String(init?.body)) as CatalogPriceBatchRequest,
      headers: new Headers(init?.headers),
      options,
    }))
}

describe.each(['create', 'edit'] as const)('Variant %s price submission', (mode) => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockForm = null
    mockStoredPrice = '246.0000'
    mockLocale = 'en'
    jest.mocked(createCrud).mockResolvedValue({ result: { id: 'variant-1' } } as never)
    jest.mocked(updateCrud).mockResolvedValue({
      response: { headers: new Headers({ [OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME]: savedVariantVersion }) },
    } as never)
    jest.mocked(readApiResultOrThrow).mockImplementation(async (url, init) => {
      if (url === '/api/catalog/prices/batch') {
        const { upserts = [], deletes = [] } = JSON.parse(String(init?.body)) as CatalogPriceBatchRequest
        return { results: [
          ...upserts.map((entry, index) => ({ index, action: entry.id ? 'update' : 'create', id: entry.id ?? `created-${index}`, ok: true, updatedAt: priceVersion })),
          ...deletes.map(({ id }, index) => ({ index, action: 'delete', id, ok: true, updatedAt: null })),
        ] }
      }
      return { items: [
      { id: 'retail', code: 'regular', title: 'Retail', currency_code: 'USD', display_mode: 'including-tax' },
      { id: 'wholesale', code: 'wholesale', title: 'Wholesale', currency_code: 'USD', display_mode: 'excluding-tax' },
      ] }
    })
    jest.mocked(apiCall).mockImplementation(async (url) => {
      const path = String(url)
      const items = path.includes('/catalog/variants?')
        ? [{ id: 'variant-1', product_id: 'product-1', name: 'Variant', tax_rate_id: 'archived-tax', tax_rate: 12, option_values: {}, updated_at: '2026-11-19T10:00:00.000Z' }]
        : path.includes('/catalog/prices?')
          ? [{ id: 'price-1', price_kind_id: 'retail', unit_price_gross: mockStoredPrice, updated_at: '2026-11-18 10:00:00+00' }]
          : path.includes('/catalog/products?') ? [{ id: 'product-1', title: 'Product' }] : []
      return { ok: true, result: { items } } as never
    })
  })

  async function loadForm(): Promise<FormProps> {
    render(mode === 'edit'
      ? <EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />
      : <CreateVariantPage params={{ productId: 'product-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))
    return mockForm!
  }

  if (mode === 'edit') {
    it.each([
      ['en', '19.99', '19.99', '19.99'],
      ['pl', '19.99', '19,99', '19.99'],
      ['pl', '246.0000', '246,00', '246'],
      ['pl', '0.000000000000000001', '0,000000000000000001', '0.000000000000000001'],
    ])('reopens %s stored price %s as %s and submits %s unchanged', async (locale, stored, displayed, saved) => {
      mockLocale = locale
      mockStoredPrice = stored
      const form = await loadForm()
      const pricesGroup = form.groups.find((group) => group.id === 'prices')!
      render(<>{pricesGroup.component!({ values: form.initialValues, setValue: jest.fn(), errors: {} })}</>)
      const amount = screen.getByLabelText('Retail')
      expect(amount).toHaveAttribute('type', 'text')
      expect(amount).toHaveAttribute('inputmode', 'decimal')
      expect(amount).toHaveValue(displayed)
      expect(amount).toHaveAttribute('placeholder', locale === 'pl' ? '0,00' : '0.00')
      await act(async () => form.onSubmit({ ...form.initialValues, name: 'Variant' }))
      expect(priceRequests()[0]?.body.upserts).toEqual([expect.objectContaining({
        id: 'price-1',
        expectedUpdatedAt: priceVersion,
        unitPriceGross: saved,
      })])
    })

    it('uses the committed variant version and only retries the failed price when the next save has the same draft', async () => {
      const form = await loadForm()
      jest.mocked(readApiResultOrThrow).mockResolvedValueOnce({
        results: [
          { index: 0, action: 'update', id: 'price-1', ok: false, status: 422, error: 'invalid_price' },
          { index: 1, action: 'create', id: 'price-wholesale', ok: true, updatedAt: priceVersion },
        ],
      })
      const values = {
        ...form.initialValues,
        name: 'Variant',
        prices: {
          ...form.initialValues.prices,
          wholesale: { priceKindId: 'wholesale', amount: '17', displayMode: 'excluding-tax' as const },
        },
      }

      await act(async () => {
        await expect(form.onSubmit(values)).rejects.toMatchObject({
          fieldErrors: { prices: 'catalog.prices.batch.rowsFailed' },
        })
      })
      expect(mockForm?.optimisticLockUpdatedAt).toBe(savedVariantVersion)
      await act(async () => { await mockForm!.onSubmit(values) })
      expect(priceRequests()[1]?.body.upserts).toEqual([
        expect.objectContaining({ id: 'price-1', expectedUpdatedAt: priceVersion }),
      ])
    })

    it('blocks a duplicate price create if the batch acknowledgement was lost', async () => {
      const form = await loadForm()
      jest.mocked(readApiResultOrThrow).mockRejectedValueOnce(new TypeError('Network interrupted'))
      const values = { ...form.initialValues, name: 'Variant' }
      await act(async () => {
        await expect(form.onSubmit(values)).rejects.toMatchObject({ message: 'catalog.prices.batch.reloadBeforeRetry' })
        await expect(form.onSubmit(values)).rejects.toMatchObject({ message: 'catalog.prices.batch.reloadBeforeRetry' })
      })
      expect(updateCrud).toHaveBeenCalledTimes(1)
      expect(priceRequests()).toHaveLength(1)
    })

    it('omits historical tax fields when saving a variant without a tax lookup provider', async () => {
      const form = await loadForm()
      expect(form.initialValues.taxRateId).toBe('archived-tax')
      await act(async () => form.onSubmit({ ...form.initialValues, name: 'Renamed variant' }))
      const savedVariant = jest.mocked(updateCrud).mock.calls.find(([entity]) => entity === 'catalog/variants')?.[1]
      expect(savedVariant).toMatchObject({ id: 'variant-1', name: 'Renamed variant' })
      expect(savedVariant).not.toHaveProperty('taxRateId')
      expect(savedVariant).not.toHaveProperty('taxRate')
    })

    it('ignores bulk and customer-scoped prices when loading and saving the variant base price (#6418)', async () => {
      jest.mocked(apiCall).mockImplementation(async (url) => {
        const path = String(url)
        const items = path.includes('/catalog/variants?')
          ? [{ id: 'variant-1', product_id: 'product-1', name: 'Variant', option_values: {}, updated_at: '2026-11-19T10:00:00.000Z' }]
          : path.includes('/catalog/prices?')
            ? [
                { id: 'price-public', price_kind_id: 'retail', unit_price_gross: '199.0000', min_quantity: 1, starts_at: '2026-11-18T09:00:00.000Z', updated_at: priceVersion },
                { id: 'price-bulk', price_kind_id: 'retail', unit_price_gross: '150.0000', min_quantity: 10, updated_at: '2026-11-18T11:00:00.000Z' },
                { id: 'price-customer', price_kind_id: 'retail', unit_price_gross: '140.0000', customer_id: 'cust-1', updated_at: '2026-11-18T12:00:00.000Z' },
              ]
            : path.includes('/catalog/products?') ? [{ id: 'product-1', title: 'Product' }] : []
        return { ok: true, result: { items } } as never
      })
      const form = await loadForm()
      expect(form.initialValues.prices.retail).toMatchObject({ priceId: 'price-public', amount: '199.0000' })
      await act(async () => form.onSubmit({
        ...form.initialValues,
        name: 'Variant',
        prices: {
          ...form.initialValues.prices,
          retail: { ...form.initialValues.prices.retail, amount: '189.00' },
        },
      }))
      expect(priceRequests()[0]?.body.upserts).toEqual([expect.objectContaining({
        id: 'price-public',
        unitPriceGross: '189',
        announce: false,
      })])
    })
  }

  it.each([
    ['149,99', '149.99'], ['149.99', '149.99'], ['0', '0'],
    ['12345678901234,123456789', '12345678901234.123456789'],
    ['0,000000000000000001', '0.000000000000000001'],
  ])('sends %s as the exact price string %s for gross and net amounts', async (amount, exact) => {
    const form = await loadForm()
    await act(async () => form.onSubmit({
      ...form.initialValues,
      name: 'Variant',
      prices: {
        ...form.initialValues.prices,
        retail: { ...form.initialValues.prices?.retail, priceKindId: 'retail', amount, displayMode: 'including-tax' },
        wholesale: { priceKindId: 'wholesale', amount, displayMode: 'excluding-tax' },
      },
    }))
    expect(priceRequests()).toHaveLength(1)
    const [request] = priceRequests()
    expect(request.body.upserts).toEqual([
      expect.objectContaining({
        unitPriceGross: exact,
        ...(mode === 'edit' ? { id: 'price-1', expectedUpdatedAt: priceVersion, announce: false } : {}),
      }),
      expect.objectContaining({ unitPriceNet: exact }),
    ])
    expect(request.options).toMatchObject({ inheritScopedHeaders: false })
    expect(request.headers.has(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(false)
    expect(request.headers.get('x-contract-extension')).toBe('keep')
  })

  it.each(['-1,50', '12,3,4', '1.234,56', 'abc'])('rejects %s before any writes and displays the error beside the field', async (amount) => {
    const form = await loadForm()
    const values: VariantFormValues = {
      ...form.initialValues,
      name: 'Variant',
      prices: { retail: { priceKindId: 'retail', amount, displayMode: 'including-tax' } },
    }
    let fieldErrors: CrudFormError['fieldErrors']
    await act(async () => {
      try { await form.onSubmit(values) } catch (error) { fieldErrors = (error as CrudFormError).fieldErrors }
    })
    expect(fieldErrors).toEqual({ prices: 'Provide a valid non-negative price.' })
    expect(createCrud).not.toHaveBeenCalled()
    expect(updateCrud).not.toHaveBeenCalled()
    const pricesGroup = form.groups.find((group) => group.id === 'prices')!
    render(<>{pricesGroup.component!({ values, setValue: jest.fn(), errors: fieldErrors as Record<string, string> })}</>)
    expect(screen.getByRole('alert')).toHaveTextContent('Provide a valid non-negative price.')
    expect(screen.getByLabelText('Retail')).toHaveAttribute('aria-invalid', 'true')
  })

  it('preserves clearing an existing price or leaving a new price empty', async () => {
    const form = await loadForm()
    await act(async () => form.onSubmit({
      ...form.initialValues, name: 'Variant',
      prices: { retail: { ...form.initialValues.prices?.retail, priceKindId: 'retail', amount: '', displayMode: 'including-tax' } },
    }))
    expect(deleteCrud).not.toHaveBeenCalled()
    if (mode === 'edit') {
      expect(priceRequests()[0]?.body).toEqual({
        upserts: [], deletes: [{ id: 'price-1', expectedUpdatedAt: priceVersion }],
      })
    } else {
      expect(priceRequests()).toEqual([])
    }
  })

  it.each(['\uFEFFSKU-1', '\u2028SKU-1', 'SKU-1\u2029', 'SKU\u200B-1', 'SKU\u202E-1'])(
    'rejects raw invalid variant SKU %p before trimming and renders the SKU field error',
    async (sku) => {
      const form = await loadForm()
      const values: VariantFormValues = { ...form.initialValues, name: 'Variant', sku }
      let fieldErrors: CrudFormError['fieldErrors']
      await act(async () => {
        try { await form.onSubmit(values) } catch (error) { fieldErrors = (error as CrudFormError).fieldErrors }
      })
      expect(fieldErrors).toEqual({
        sku: 'SKU must not contain control characters, invisible formatting characters, or line breaks.',
      })
      expect(createCrud).not.toHaveBeenCalled()
      expect(updateCrud).not.toHaveBeenCalled()
      const generalGroup = form.groups.find((group) => group.id === 'general')!
      render(<>{generalGroup.component!({ values, setValue: jest.fn(), errors: fieldErrors as Record<string, string> })}</>)
      expect(screen.getByRole('alert')).toHaveTextContent(
        'SKU must not contain control characters, invisible formatting characters, or line breaks.',
      )
      expect(screen.getByPlaceholderText('Unique identifier')).toHaveAttribute('aria-invalid', 'true')
    },
  )

  if (mode === 'edit') {
    it('omits an unchanged legacy disallowed SKU on unrelated variant edits while still rejecting SKU changes', async () => {
      jest.mocked(apiCall).mockImplementation(async (url) => {
        const path = String(url)
        const items = path.includes('/catalog/variants?')
          ? [{
              id: 'variant-1',
              product_id: 'product-1',
              name: 'Variant',
              sku: '\u2028LEGACY\u200BSKU',
              option_values: {},
              updated_at: '2026-11-19T10:00:00.000Z',
            }]
          : path.includes('/catalog/products?') ? [{ id: 'product-1', title: 'Product' }] : []
        return { ok: true, result: { items } } as never
      })
      const form = await loadForm()
      expect(form.initialValues.sku).toBe('\u2028LEGACY\u200BSKU')

      await act(async () => form.onSubmit({ ...form.initialValues, name: 'Renamed variant' }))
      const savedVariant = jest.mocked(updateCrud).mock.calls.find(([entity]) => entity === 'catalog/variants')?.[1]
      expect(savedVariant).toMatchObject({ id: 'variant-1', name: 'Renamed variant' })
      expect(savedVariant).not.toHaveProperty('sku')
    })
  }
})
