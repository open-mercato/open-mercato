/** @jest-environment jsdom */

import * as React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, updateCrud, deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import type { CrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import EditVariantPage from '../../../backend/catalog/products/[productId]/variants/[variantId]/page'
import CreateVariantPage from '../../../backend/catalog/products/[productId]/variants/create/page'
import type { VariantFormValues } from '../variantForm'

type FormProps = {
  initialValues: VariantFormValues
  isLoading: boolean
  onSubmit: (values: VariantFormValues) => Promise<void>
  groups: CrudFormGroup[]
  extraActions?: React.ReactNode
}

let mockForm: FormProps | null = null
let mockStoredPrice = '246.0000'
let mockLocale = 'en'
let mockScopeVersion = 0
let mockGrantedFeatures: string[] = ['catalog.pricing.view', 'catalog.pricing.manage']
let latestMessageDialogMetadata: Record<string, unknown> | null = null
const mockTranslate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups', () => ({
  useCatalogCommercialLookups: () => ({ loading: false, error: null }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/messages', () => ({
  SendObjectMessageDialog: (props: { object?: { previewData?: { metadata?: Record<string, unknown> } } }) => {
    latestMessageDialogMetadata = props.object?.previewData?.metadata ?? null
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: FormProps) => { mockForm = props; return props.extraActions ?? null },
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
  withScopedApiRequestHeaders: jest.fn((_headers: unknown, run: () => Promise<unknown>) => run()),
}))
jest.mock('@open-mercato/core/modules/catalog/components/PriceEditorOmnibusRow', () => ({ PriceEditorOmnibusRow: () => null }))

const priceVersion = '2026-11-18T10:00:00.000Z'

const MOCK_PRICE_KINDS = [
  { id: 'retail', code: 'regular', title: 'Retail', currency_code: 'USD', display_mode: 'including-tax' },
  { id: 'wholesale', code: 'wholesale', title: 'Wholesale', currency_code: 'USD', display_mode: 'excluding-tax' },
]

function mockDefaultReadApiResultOrThrow() {
  jest.mocked(readApiResultOrThrow).mockImplementation(async (url) => {
    const path = String(url)
    if (path === '/api/auth/feature-check') {
      return { ok: mockGrantedFeatures.length > 0, granted: mockGrantedFeatures } as never
    }
    return { items: MOCK_PRICE_KINDS } as never
  })
}

function mockDefaultApiCall() {
  jest.mocked(apiCall).mockImplementation(async (url) => {
    const path = String(url)
    const items = path.includes('/catalog/variants?')
      ? [{ id: 'variant-1', product_id: 'product-1', name: 'Variant', tax_rate_id: 'archived-tax', tax_rate: 12, option_values: {}, updated_at: '2026-11-19T10:00:00.000Z' }]
      : path.includes('/catalog/prices?')
        ? [{ id: 'price-1', price_kind_id: 'retail', unit_price_gross: mockStoredPrice, updated_at: priceVersion }]
        : path.includes('/catalog/products?') ? [{ id: 'product-1', title: 'Product' }] : []
    return { ok: true, result: { items } } as never
  })
}

describe.each(['create', 'edit'] as const)('Variant %s price submission', (mode) => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockForm = null
    mockStoredPrice = '246.0000'
    mockLocale = 'en'
    mockScopeVersion = 0
    mockGrantedFeatures = ['catalog.pricing.view', 'catalog.pricing.manage']
    latestMessageDialogMetadata = null
    jest.mocked(createCrud).mockResolvedValue({ result: { id: 'variant-1' } } as never)
    mockDefaultReadApiResultOrThrow()
    mockDefaultApiCall()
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
      expect(updateCrud).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({
        id: 'price-1',
        unitPriceGross: saved,
      }))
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
      expect(updateCrud).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({
        id: 'price-public',
        unitPriceGross: '189',
        announce: false,
      }))
      expect(updateCrud).not.toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ id: 'price-bulk' }))
      expect(updateCrud).not.toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ id: 'price-customer' }))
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
    const grossWriter = mode === 'edit' ? updateCrud : createCrud
    expect(grossWriter).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ unitPriceGross: exact }))
    expect(createCrud).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ unitPriceNet: exact }))
    if (mode === 'edit') {
      expect(updateCrud).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ announce: false }))
      expect(withScopedApiRequestHeaders).toHaveBeenCalledWith(buildOptimisticLockHeader(priceVersion), expect.any(Function))
    }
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
    if (mode === 'edit') expect(deleteCrud).toHaveBeenCalledWith('catalog/prices', 'price-1')
    expect(jest.mocked(createCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
    expect(jest.mocked(updateCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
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

describe('Variant pricing RBAC gating (#15147)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockForm = null
    mockStoredPrice = '246.0000'
    mockLocale = 'en'
    mockScopeVersion = 0
    mockGrantedFeatures = []
    latestMessageDialogMetadata = null
    jest.mocked(createCrud).mockResolvedValue({ result: { id: 'variant-1' } } as never)
    mockDefaultReadApiResultOrThrow()
    mockDefaultApiCall()
  })

  it('hides Prices, skips price/price-kind fetches, omits message preview prices, and saves variant without price calls when user lacks pricing permissions', async () => {
    mockGrantedFeatures = []
    render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))

    expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(false)
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/api/catalog/prices'))).toEqual([])
    expect(
      jest.mocked(readApiResultOrThrow).mock.calls.filter(([url]) => String(url).includes('/api/catalog/price-kinds')),
    ).toEqual([])
    expect(latestMessageDialogMetadata).toBeTruthy()
    expect(latestMessageDialogMetadata).not.toHaveProperty(['catalog.variants.form.pricesLabel'])

    await act(async () => mockForm!.onSubmit({
      ...mockForm!.initialValues,
      name: 'Renamed variant',
      prices: { retail: { priceKindId: 'retail', amount: 'invalid', displayMode: 'including-tax' } },
    }))
    expect(updateCrud).toHaveBeenCalledWith('catalog/variants', expect.objectContaining({ id: 'variant-1', name: 'Renamed variant' }))
    expect(jest.mocked(createCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
    expect(jest.mocked(updateCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
    expect(jest.mocked(deleteCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
  })

  it('shows read-only loaded Prices and skips price writes on save when user has catalog.pricing.view without catalog.pricing.manage', async () => {
    mockGrantedFeatures = ['catalog.pricing.view']
    render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))

    const pricesGroup = mockForm?.groups.find((group) => group.id === 'prices')
    expect(pricesGroup).toBeDefined()
    expect(pricesGroup?.description).toBe('You can view prices, but you do not have permission to change them.')
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/api/catalog/prices')).length).toBeGreaterThan(0)
    expect(latestMessageDialogMetadata).toHaveProperty(['catalog.variants.form.pricesLabel'])

    render(<>{pricesGroup!.component!({ values: mockForm!.initialValues, setValue: jest.fn(), errors: {} })}</>)
    const retailInput = screen.getByLabelText('Retail')
    expect(retailInput).toHaveValue('246.00')
    expect(retailInput).toBeDisabled()
    expect(retailInput).toHaveAttribute('readonly')

    await act(async () => mockForm!.onSubmit({ ...mockForm!.initialValues, name: 'Renamed by viewer' }))
    expect(updateCrud).toHaveBeenCalledWith('catalog/variants', expect.objectContaining({ id: 'variant-1', name: 'Renamed by viewer' }))
    expect(jest.mocked(createCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
    expect(jest.mocked(updateCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
    expect(jest.mocked(deleteCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
  })

  it('supports legacy catalog.pricing.manage without explicit catalog.pricing.view on edit variant', async () => {
    mockGrantedFeatures = ['catalog.pricing.manage']
    render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))

    const pricesGroup = mockForm?.groups.find((group) => group.id === 'prices')
    expect(pricesGroup).toBeDefined()
    render(<>{pricesGroup!.component!({ values: mockForm!.initialValues, setValue: jest.fn(), errors: {} })}</>)
    const retailInput = screen.getByLabelText('Retail')
    expect(retailInput).not.toBeDisabled()

    await act(async () => mockForm!.onSubmit({ ...mockForm!.initialValues, name: 'Variant' }))
    expect(updateCrud).toHaveBeenCalledWith('catalog/prices', expect.objectContaining({ id: 'price-1', unitPriceGross: '246' }))
  })

  it('fails closed when feature-check rejects or returns ok=true without pricing features in granted', async () => {
    jest.mocked(readApiResultOrThrow).mockImplementation(async (url) => {
      if (String(url) === '/api/auth/feature-check') {
        throw new Error('network error')
      }
      return { items: MOCK_PRICE_KINDS } as never
    })
    const { unmount } = render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))
    expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(false)
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/api/catalog/prices'))).toEqual([])
    unmount()

    jest.clearAllMocks()
    mockForm = null
    mockDefaultApiCall()
    jest.mocked(readApiResultOrThrow).mockImplementation(async (url) => {
      if (String(url) === '/api/auth/feature-check') {
        return { ok: true, granted: ['catalog.variants.manage'] } as never
      }
      return { items: MOCK_PRICE_KINDS } as never
    })
    render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))
    expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(false)
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/api/catalog/prices'))).toEqual([])
  })

  it('re-checks pricing permissions when organization scope changes', async () => {
    mockGrantedFeatures = []
    const { rerender } = render(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))
    expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(false)

    mockGrantedFeatures = ['catalog.pricing.view']
    mockScopeVersion = 1
    rerender(<EditVariantPage params={{ productId: 'product-1', variantId: 'variant-1' }} />)
    await waitFor(() => expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(true))
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/api/catalog/prices')).length).toBeGreaterThan(0)
  })

  it.each([
    ['no pricing permissions', []],
    ['view-only pricing permissions', ['catalog.pricing.view']],
  ])('hides Prices and skips price creation on CreateVariantPage when user has %s', async (_label, granted) => {
    mockGrantedFeatures = granted
    render(<CreateVariantPage params={{ productId: 'product-1' }} />)
    await waitFor(() => expect(mockForm?.isLoading).toBe(false))

    expect(mockForm?.groups.some((group) => group.id === 'prices')).toBe(false)
    expect(
      jest.mocked(readApiResultOrThrow).mock.calls.filter(([url]) => String(url).includes('/api/catalog/price-kinds')),
    ).toEqual([])

    await act(async () => mockForm!.onSubmit({
      ...mockForm!.initialValues,
      name: 'New variant without price permission',
      prices: { retail: { priceKindId: 'retail', amount: '99.00', displayMode: 'including-tax' } },
    }))
    expect(createCrud).toHaveBeenCalledWith('catalog/variants', expect.objectContaining({ name: 'New variant without price permission' }))
    expect(jest.mocked(createCrud).mock.calls.filter(([entity]) => entity === 'catalog/prices')).toEqual([])
  })
})
