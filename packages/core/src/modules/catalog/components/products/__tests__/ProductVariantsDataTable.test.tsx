/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { registerComponentOverrides } from '@open-mercato/shared/modules/widgets/component-registry'
import {
  ProductVariantsDataTable,
  type ProductVariantTableRow,
} from '../ProductVariantsDataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
}))

const useInjectionDataWidgetsMock = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: (spotId: string) => useInjectionDataWidgetsMock(spotId),
}))

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: jest.fn(async () => []),
  loadInjectionDataWidgetsForSpot: jest.fn(async () => []),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn().mockResolvedValue(true),
    ConfirmDialogElement: null,
  }),
}))

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SAMPLE_VARIANTS: ProductVariantTableRow[] = [
  {
    id: 'var-1',
    name: 'Red / M',
    sku: 'SKU-RED-M',
    isDefault: true,
    defaultMediaId: null,
    prices: [
      {
        id: 'price-1',
        variantId: 'var-1',
        priceKindId: 'regular',
        currencyCode: 'USD',
        amount: '29.00',
        displayMode: 'including-tax',
      },
    ],
    optionValues: { color: 'Red', size: 'M' },
    updatedAt: '2026-12-19T10:00:00.000Z',
  },
]

function renderVariantsTable(props?: Partial<React.ComponentProps<typeof ProductVariantsDataTable>>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const onDeleteVariant = jest.fn()
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <ProductVariantsDataTable
          productId="prod-1"
          variants={SAMPLE_VARIANTS}
          allowVariantActions
          deletingId={null}
          formatPriceLabel={() => 'Regular'}
          formatPriceAmount={(price) => `${price.currencyCode} ${price.amount}`}
          onDeleteVariant={onDeleteVariant}
          {...props}
        />
      </I18nProvider>
    </QueryClientProvider>,
  )
  return { ...view, onDeleteVariant, cleanup: () => queryClient.clear() }
}

describe('ProductVariantsDataTable (#11562, #11670)', () => {
  beforeEach(() => {
    registerComponentOverrides([])
    ;(globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserverMock }).ResizeObserver = ResizeObserverMock
    useInjectionDataWidgetsMock.mockReset()
    useInjectionDataWidgetsMock.mockReturnValue({ widgets: [], isLoading: false, error: null })
  })

  afterEach(() => {
    registerComponentOverrides([])
  })

  it('exposes catalog.variants.list column and row-action extension spots and renders injected widgets', () => {
    const onPrintLabel = jest.fn()
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:catalog.variants.list:columns') {
        return {
          isLoading: false,
          error: null,
          widgets: [
            {
              metadata: { id: 'custom.variant-column', priority: 10 },
              columns: [
                {
                  id: 'bottle_size',
                  header: 'Bottle size',
                  cell: ({ row }: { row: { original: ProductVariantTableRow } }) => (
                    <span>{`500 ml (${row.original.sku})`}</span>
                  ),
                },
              ],
            },
          ],
        }
      }
      if (spotId === 'data-table:catalog.variants.list:row-actions') {
        return {
          isLoading: false,
          error: null,
          widgets: [
            {
              metadata: { id: 'custom.variant-row-action', priority: 10 },
              rowActions: [
                {
                  id: 'print_label',
                  label: 'Print label',
                  onSelect: (row: ProductVariantTableRow) => onPrintLabel(row.id),
                },
              ],
            },
          ],
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const { cleanup } = renderVariantsTable()
    try {
      expect(useInjectionDataWidgetsMock).toHaveBeenCalledWith('data-table:catalog.variants.list:columns')
      expect(useInjectionDataWidgetsMock).toHaveBeenCalledWith('data-table:catalog.variants.list:row-actions')
      expect(screen.getByText('Red / M')).toBeTruthy()
      expect(screen.getByText('SKU-RED-M')).toBeTruthy()
      expect(screen.getByText('Bottle size')).toBeTruthy()
      expect(screen.getByText('500 ml (SKU-RED-M)')).toBeTruthy()

      const actionsButton = screen.getByRole('button', { name: /actions/i })
      fireEvent.click(actionsButton)
      const printLabelItem = screen.getByText('Print label')
      fireEvent.click(printLabelItem)
      expect(onPrintLabel).toHaveBeenCalledWith('var-1')
    } finally {
      cleanup()
    }
  })

  it('renders the empty state when a product has no variants', () => {
    const { cleanup } = renderVariantsTable({ variants: [] })
    try {
      expect(screen.getByText('No variants defined yet.')).toBeTruthy()
    } finally {
      cleanup()
    }
  })

  it('shows the Prices column by default and hides it when showPricesColumn is false', () => {
    const withPrices = renderVariantsTable()
    try {
      expect(screen.getByRole('columnheader', { name: 'Prices' })).toBeTruthy()
      expect(screen.getByText(/29\.00/)).toBeTruthy()
    } finally {
      withPrices.unmount()
      withPrices.cleanup()
    }

    const withoutPrices = renderVariantsTable({ showPricesColumn: false })
    try {
      expect(screen.queryByRole('columnheader', { name: 'Prices' })).toBeNull()
      expect(screen.queryByText(/29\.00/)).toBeNull()
      expect(screen.getByText('Red / M')).toBeTruthy()
    } finally {
      withoutPrices.cleanup()
    }
  })
})
