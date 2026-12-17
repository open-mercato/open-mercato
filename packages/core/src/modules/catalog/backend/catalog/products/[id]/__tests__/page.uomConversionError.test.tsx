/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud, deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import {
  BASE_INITIAL_VALUES,
  createProductUnitConversionDraft,
} from '@open-mercato/core/modules/catalog/components/products/productForm'
import EditCatalogProductPage from '../page'

let latestCrudFormProps: Record<string, unknown> | null = null

const mockTranslate = (key: string, fallback?: string) => `t:${key}:${fallback ?? ''}`

jest.mock('@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups', () => ({
  useCatalogCommercialLookups: () => ({ loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    latestCrudFormProps = props
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'en-US',
}))

jest.mock('next/link', () => ({ children }: { children: React.ReactNode }) => <span>{children}</span>)

jest.mock('@open-mercato/ui/backend/messages/SendObjectMessageDialog.tsx', () => ({
  SendObjectMessageDialog: () => null,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn().mockResolvedValue({ items: [] }),
  withScopedApiRequestHeaders: jest.fn(
    (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  createCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

const apiCallMock = apiCall as jest.Mock
const updateCrudMock = updateCrud as jest.Mock
const createCrudMock = createCrud as jest.Mock
const deleteCrudMock = deleteCrud as jest.Mock

const CONVERSION_REQUIRED_CODE = 'uom.default_sales_unit_conversion_required'
const TRANSLATED_MESSAGE = mockTranslate(
  'catalog.products.uom.errors.defaultSalesConversionRequired',
  'Active conversion for default sales unit is required when it differs from base unit.',
)
const LOADED_CONVERSION = {
  id: 'conv-1',
  unit_code: 'box',
  to_base_factor: 12,
  sort_order: 0,
  is_active: true,
  updated_at: '2026-01-01T00:00:00.000Z',
}

type SubmitFn = (values: unknown) => Promise<void>

function mockLoad(conversionItems: Array<Record<string, unknown>>) {
  apiCallMock.mockImplementation((url: string) => {
    if (url.includes('/api/catalog/products?id=')) {
      return Promise.resolve({
        ok: true,
        result: {
          items: [{ id: 'prod-1', title: 'Mock product', updated_at: '2026-01-01T00:00:00.000Z' }],
        },
      })
    }
    if (url.includes('/api/catalog/product-unit-conversions')) {
      return Promise.resolve({ ok: true, result: { items: conversionItems } })
    }
    return Promise.resolve({ ok: true, result: { items: [] } })
  })
}

function codeError(source: 'message' | 'error'): Error {
  if (source === 'message') return Object.assign(new Error(CONVERSION_REQUIRED_CODE), { status: 409 })
  return Object.assign(new Error('Conflict'), { status: 409, error: CONVERSION_REQUIRED_CODE })
}

async function renderAndGetSubmit(): Promise<SubmitFn> {
  render(<EditCatalogProductPage params={{ id: 'prod-1' }} />)
  await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
  return latestCrudFormProps?.onSubmit as SubmitFn
}

async function submitAndCatch(onSubmit: SubmitFn, values: unknown): Promise<unknown> {
  let caught: unknown = null
  await act(async () => {
    try {
      await onSubmit(values)
    } catch (err) {
      caught = err
    }
  })
  return caught
}

function unitValues(unitConversions: unknown[]) {
  return {
    ...BASE_INITIAL_VALUES,
    title: 'Mock product',
    defaultUnit: 'pc',
    defaultSalesUnit: 'pc',
    unitConversions,
  }
}

function expectTranslatedConversionError(err: unknown) {
  expect(err).toBeInstanceOf(Error)
  const formError = err as Error & { fieldErrors?: Record<string, string>; status?: number }
  expect(formError.message).toBe(TRANSLATED_MESSAGE)
  expect(formError.status).toBe(409)
  expect(formError.fieldErrors).toEqual({
    defaultSalesUnit: TRANSLATED_MESSAGE,
    unitConversions: TRANSLATED_MESSAGE,
  })
}

describe('EditCatalogProductPage — default sales unit conversion error from conversion sync (#11901)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    latestCrudFormProps = null
    updateCrudMock.mockResolvedValue({ ok: true, result: { ok: true } })
    createCrudMock.mockResolvedValue({ ok: true, result: { id: 'conv-new' } })
    deleteCrudMock.mockResolvedValue({ ok: true, result: {} })
  })

  it.each(['message', 'error'] as const)(
    'translates the code raised by deleting a conversion (code on err.%s)',
    async (source) => {
      mockLoad([LOADED_CONVERSION])
      deleteCrudMock.mockRejectedValue(codeError(source))
      const onSubmit = await renderAndGetSubmit()

      const err = await submitAndCatch(onSubmit, unitValues([]))

      expect(deleteCrudMock).toHaveBeenCalledWith('catalog/product-unit-conversions', 'conv-1', expect.anything())
      expectTranslatedConversionError(err)
    },
  )

  it.each(['message', 'error'] as const)(
    'translates the code raised by updating a conversion (code on err.%s)',
    async (source) => {
      mockLoad([LOADED_CONVERSION])
      updateCrudMock.mockImplementation((resource: string) =>
        resource === 'catalog/product-unit-conversions'
          ? Promise.reject(codeError(source))
          : Promise.resolve({ ok: true, result: { ok: true } }),
      )
      const onSubmit = await renderAndGetSubmit()

      const err = await submitAndCatch(
        onSubmit,
        unitValues([
          createProductUnitConversionDraft({ id: 'conv-1', unitCode: 'box', toBaseFactor: '12', sortOrder: '0' }),
        ]),
      )

      expect(updateCrudMock).toHaveBeenCalledWith(
        'catalog/product-unit-conversions',
        expect.objectContaining({ id: 'conv-1' }),
      )
      expectTranslatedConversionError(err)
    },
  )

  it.each(['message', 'error'] as const)(
    'translates the code raised by creating a conversion (code on err.%s)',
    async (source) => {
      mockLoad([])
      createCrudMock.mockRejectedValue(codeError(source))
      const onSubmit = await renderAndGetSubmit()

      const err = await submitAndCatch(
        onSubmit,
        unitValues([createProductUnitConversionDraft({ unitCode: 'box', toBaseFactor: '12', sortOrder: '0' })]),
      )

      expect(createCrudMock).toHaveBeenCalledWith(
        'catalog/product-unit-conversions',
        expect.objectContaining({ unitCode: 'box' }),
      )
      expectTranslatedConversionError(err)
    },
  )

  it('rethrows unrelated conversion sync errors untouched', async () => {
    mockLoad([LOADED_CONVERSION])
    const unrelated = Object.assign(new Error('Something else failed'), { status: 500 })
    deleteCrudMock.mockRejectedValue(unrelated)
    const onSubmit = await renderAndGetSubmit()

    const err = await submitAndCatch(onSubmit, unitValues([]))

    expect(err).toBe(unrelated)
  })
})
