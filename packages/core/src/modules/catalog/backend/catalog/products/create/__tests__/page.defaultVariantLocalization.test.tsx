/** @jest-environment jsdom */

import * as React from 'react'
import { act, render } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrud } from '@open-mercato/ui/backend/utils/crud'
import type { CrudFormGroup } from '@open-mercato/ui/backend/CrudForm'
import type { ProductFormValues } from '@open-mercato/core/modules/catalog/components/products/productForm'
import plCatalog from '../../../../../i18n/pl.json'
import deCatalog from '../../../../../i18n/de.json'
import enCatalog from '../../../../../i18n/en.json'
import esCatalog from '../../../../../i18n/es.json'
import koCatalog from '../../../../../i18n/ko.json'
import { metadata as productDetailMetadata } from '../../[id]/page.meta'
import CreateCatalogProductPage from '../page'

const mockPush = jest.fn()
const polishDictionary = plCatalog as Record<string, string>
const mockTranslate = (key: string, fallback?: string, variables?: Record<string, unknown>) => {
  const template = polishDictionary[key] ?? fallback ?? key
  return template.replace(/\{(\w+)\}/g, (match, token: string) => String(variables?.[token] ?? match))
}

let mockForm: {
  initialValues: ProductFormValues
  groups: CrudFormGroup[]
  onSubmit: (values: ProductFormValues) => Promise<void>
} | null = null

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: () => null }))
jest.mock('@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups', () => ({
  useCatalogCommercialLookups: () => ({ taxRatesPath: '/api/sales/tax-rates', loading: false, error: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => unknown }) => operation() }),
}))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({ get: () => null }),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'pl',
  useOptionalLocale: () => 'pl',
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({ createLogger: () => ({ error: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: NonNullable<typeof mockForm>) => {
    mockForm = props
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div role="alert">{label}</div>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn(), readApiResultOrThrow: jest.fn() }))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/inputs/MarkdownField', () => ({ __esModule: true, default: () => null }))
jest.mock('@open-mercato/ui/backend/inputs/TagsInput', () => ({ TagsInput: () => null }))
jest.mock('@open-mercato/core/modules/catalog/components/products/ProductCategorizeSection', () => ({ ProductCategorizeSection: () => null }))
jest.mock('@open-mercato/core/modules/catalog/components/products/ProductUomSection', () => ({ ProductUomSection: () => null }))
jest.mock('@open-mercato/core/modules/catalog/components/products/ProductComplianceSection', () => ({ ProductComplianceSection: () => null }))

const readApiResultMock = readApiResultOrThrow as jest.MockedFunction<typeof readApiResultOrThrow>
const createCrudMock = createCrud as jest.MockedFunction<typeof createCrud>

describe('CreateCatalogProductPage default variant & detail title localization (#11808)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockForm = null
    readApiResultMock.mockResolvedValue({ items: [] } as never)
    createCrudMock.mockImplementation(async (resource) => ({
      result: { id: resource === 'catalog/products' ? 'product-1' : 'variant-1' },
    }) as never)
  })

  it('prefills and saves the default variant using the Polish translation', async () => {
    await act(async () => {
      render(<CreateCatalogProductPage />)
    })

    const form = mockForm!
    expect(form.initialValues.variants).toHaveLength(1)
    expect(form.initialValues.variants[0].title).toBe('Domyślny wariant')

    await act(async () => {
      await form.onSubmit({
        ...form.initialValues,
        title: 'Produkt testowy',
      })
    })

    expect(createCrudMock).toHaveBeenCalledWith(
      'catalog/variants',
      expect.objectContaining({
        name: 'Domyślny wariant',
        isDefault: true,
      }),
    )
  })

  it('uses localized default variant when variants array is empty and localized Variant fallback when title is cleared', async () => {
    await act(async () => {
      render(<CreateCatalogProductPage />)
    })

    const form = mockForm!

    await act(async () => {
      await form.onSubmit({
        ...form.initialValues,
        title: 'Produkt bez wariantów',
        variants: [],
      })
    })

    expect(createCrudMock).toHaveBeenCalledWith(
      'catalog/variants',
      expect.objectContaining({
        name: 'Domyślny wariant',
        isDefault: true,
      }),
    )

    createCrudMock.mockClear()

    await act(async () => {
      await form.onSubmit({
        ...form.initialValues,
        title: 'Produkt z pustą nazwą wariantu',
        variants: [
          {
            ...form.initialValues.variants[0],
            title: '   ',
            optionValues: {},
          },
        ],
      })
    })

    expect(createCrudMock).toHaveBeenCalledWith(
      'catalog/variants',
      expect.objectContaining({
        name: 'Wariant',
      }),
    )
  })

  it.each([
    ['en', enCatalog, 'Product details'],
    ['pl', plCatalog, 'Szczegóły produktu'],
    ['de', deCatalog, 'Produktdetails'],
    ['es', esCatalog, 'Detalles del producto'],
    ['ko', koCatalog, '상품 상세 정보'],
  ] as const)('defines product detail pageTitleKey in %s dictionary', (_locale, dict, expected) => {
    expect((dict as Record<string, string>)[productDetailMetadata.pageTitleKey]).toBe(expected)
  })
})
