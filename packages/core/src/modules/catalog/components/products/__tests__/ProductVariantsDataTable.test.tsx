/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { ProductVariantsDataTable, type ProductVariantTableRow } from '../ProductVariantsDataTable'

let capturedColumns: Array<{ id?: string; header?: string }> = []
let capturedInjectionContext: Record<string, unknown> | null = null

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
}))

jest.mock('next/link', () => ({ children, href }: { children: React.ReactNode; href: string }) => (
  <a href={href}>{children}</a>
))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    columns: Array<{ id?: string; header?: string }>
    injectionContext: Record<string, unknown>
  }) => {
    capturedColumns = props.columns
    capturedInjectionContext = props.injectionContext
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: () => null,
}))

const sampleVariants: ProductVariantTableRow[] = [
  {
    id: 'var-1',
    name: 'Red / M',
    sku: 'SKU-RED-M',
    isDefault: true,
    defaultMediaId: null,
    optionValues: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    prices: [
      {
        id: 'price-1',
        variantId: 'var-1',
        priceKindId: 'pk-1',
        currencyCode: 'EUR',
        amount: '49.99',
        displayMode: 'excluding-tax',
      },
    ],
  },
]

describe('ProductVariantsDataTable', () => {
  beforeEach(() => {
    capturedColumns = []
    capturedInjectionContext = null
  })

  it('shows the prices column by default', () => {
    render(
      <ProductVariantsDataTable
        productId="prod-1"
        variants={sampleVariants}
        allowVariantActions={false}
        deletingId={null}
        formatPriceLabel={() => 'Regular'}
        formatPriceAmount={(p) => `${p.currencyCode} ${p.amount}`}
        onDeleteVariant={jest.fn()}
      />,
    )

    expect(capturedColumns.map((col) => col.id)).toEqual(['variant', 'sku', 'prices', 'isDefault'])
    expect(capturedInjectionContext).toEqual({
      productId: 'prod-1',
      allowVariantActions: false,
      canViewPrices: true,
    })
  })

  it('omits the prices column when showPricesColumn is false', () => {
    render(
      <ProductVariantsDataTable
        productId="prod-1"
        variants={sampleVariants}
        allowVariantActions={false}
        showPricesColumn={false}
        deletingId={null}
        formatPriceLabel={() => 'Regular'}
        formatPriceAmount={(p) => `${p.currencyCode} ${p.amount}`}
        onDeleteVariant={jest.fn()}
      />,
    )

    expect(capturedColumns.map((col) => col.id)).toEqual(['variant', 'sku', 'isDefault'])
    expect(capturedInjectionContext).toEqual({
      productId: 'prod-1',
      allowVariantActions: false,
      canViewPrices: false,
    })
  })
})
