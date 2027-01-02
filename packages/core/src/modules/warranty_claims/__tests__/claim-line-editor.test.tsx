/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/ai/AiChat', () => ({
  AiChat: () => <div data-testid="mock-ai-chat" />,
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: jest.fn(async () => []),
  loadInjectionDataWidgetsForSpot: jest.fn(async () => []),
}))

jest.mock('@open-mercato/ui/primitives/date-picker', () => ({
  DatePicker: ({
    id,
    value,
    onChange,
    disabled,
  }: {
    id?: string
    value?: Date | null
    onChange: (value: Date | null) => void
    disabled?: boolean
  }) => {
    const formatted = value instanceof Date && !Number.isNaN(value.getTime())
      ? `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
      : ''
    return (
      <input
        id={id}
        type="date"
        value={formatted}
        disabled={disabled}
        onChange={(event) => {
          const raw = event.target.value
          if (!raw) {
            onChange(null)
            return
          }
          const [year, month, day] = raw.split('-').map(Number)
          onChange(new Date(year, month - 1, day))
        }}
      />
    )
  },
}))

import { LineItemsEditor } from '../backend/warranty_claims/create/page'

type EditorProps = React.ComponentProps<typeof LineItemsEditor>
type EditorLine = Parameters<EditorProps['setLines']>[0][number]

const SEARCH_PLACEHOLDER = 'Search product, SKU or serial number'

const TRANSLATIONS: EditorProps['translations'] = {
  addLine: 'Add line',
  removeLine: 'Remove line',
  productName: 'Product name',
  sku: 'SKU',
  serialNumber: 'Serial number',
  faultCode: 'Fault code',
  faultDescription: 'Fault description',
  qtyClaimed: 'Qty claimed',
  faultCodePlaceholder: 'Select fault code',
}

function buildLines(count: number): EditorLine[] {
  return Array.from({ length: count }, (_, index) => ({
    productId: null,
    variantId: null,
    orderLineId: null,
    productName: `Widget ${index + 1}`,
    sku: `SKU-${index + 1}`,
    serialNumber: `SN-${index + 1}`,
    purchaseDate: '',
    warrantyMonths: '',
    faultCode: null,
    faultDescription: '',
    qtyClaimed: 1,
  }))
}

// The editor is controlled by CrudForm in production; this stand-in keeps the same
// contract so search and paging are exercised against real state transitions.
function EditorHost({
  initialLines,
  onLinesChange,
}: {
  initialLines: EditorLine[]
  onLinesChange?: (lines: EditorLine[]) => void
}) {
  const [lines, setLines] = React.useState(initialLines)
  const handleSetLines = React.useCallback((next: EditorLine[]) => {
    setLines(next)
    onLinesChange?.(next)
  }, [onLinesChange])
  return (
    <LineItemsEditor
      value={lines}
      setLines={handleSetLines}
      orderId={null}
      defaultWarrantyMonths={null}
      faultCodeOptions={[]}
      translations={TRANSLATIONS}
      t={((key: string, fallback?: string) => fallback ?? key) as EditorProps['t']}
    />
  )
}

let queryClient: QueryClient | null = null

async function renderEditor(lineCount: number, onLinesChange?: (lines: EditorLine[]) => void) {
  queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <EditorHost initialLines={buildLines(lineCount)} onLinesChange={onLinesChange} />
      </I18nProvider>
    </QueryClientProvider>,
  )
  await act(async () => {})
  return view
}

function renderedProductNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('tbody tr'))
    .map((row) => within(row as HTMLElement).queryByText(/^Widget \d+$/)?.textContent ?? '')
    .filter((name) => name.length > 0)
}

// FilterBar debounces for a full second before it calls onSearchChange, so every
// assertion that depends on a search term needs a window wider than RTL's default.
const SEARCH_DEBOUNCE_WINDOW = { timeout: 3000 }

function search(term: string) {
  fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: term } })
}

function goToPage(page: number) {
  fireEvent.click(screen.getByRole('button', { name: `Go to page ${page}` }))
}

beforeEach(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  }
  Element.prototype.scrollIntoView = jest.fn()
})

afterEach(() => {
  queryClient?.clear()
  queryClient = null
})

describe('LineItemsEditor', () => {
  it('renders only one page of rows for an order with hundreds of lines', async () => {
    const { container } = await renderEditor(250)

    const names = renderedProductNames(container)
    expect(names).toHaveLength(20)
    expect(names[0]).toBe('Widget 1')
    expect(names[19]).toBe('Widget 20')
    expect(screen.queryByText('Widget 21')).toBeNull()
  })

  it('reports the unfiltered total in the pagination summary', async () => {
    await renderEditor(45)

    expect(screen.getByText('Showing 1 to 20 of 45 results')).toBeTruthy()
  })

  it('pages forward without rendering the earlier rows', async () => {
    const { container } = await renderEditor(45)

    goToPage(3)

    const names = renderedProductNames(container)
    expect(names).toEqual(['Widget 41', 'Widget 42', 'Widget 43', 'Widget 44', 'Widget 45'])
    expect(screen.queryByText('Widget 20')).toBeNull()
  })

  it('filters on serial number and narrows the total to the matches', async () => {
    const { container } = await renderEditor(45)

    search('SN-4')

    await waitFor(() => {
      expect(renderedProductNames(container)).toEqual([
        'Widget 4', 'Widget 40', 'Widget 41', 'Widget 42', 'Widget 43',
        'Widget 44', 'Widget 45',
      ])
    }, SEARCH_DEBOUNCE_WINDOW)
    expect(screen.getByText('Showing 1 to 7 of 7 results')).toBeTruthy()
  })

  it('returns to page 1 when the search term changes while on a later page', async () => {
    const { container } = await renderEditor(45)

    goToPage(3)
    expect(renderedProductNames(container)[0]).toBe('Widget 41')

    search('Widget 1')

    await waitFor(() => expect(renderedProductNames(container)[0]).toBe('Widget 1'), SEARCH_DEBOUNCE_WINDOW)
    expect(screen.getByText('Showing 1 to 11 of 11 results')).toBeTruthy()
  })

  it('clamps to the last surviving page when the current page is emptied by deletes', async () => {
    const { container } = await renderEditor(21)

    goToPage(2)
    expect(renderedProductNames(container)).toEqual(['Widget 21'])

    const actionsTrigger = within(container.querySelector('tbody tr') as HTMLElement)
      .getByRole('button')
    fireEvent.click(actionsTrigger)
    fireEvent.click(await screen.findByText('Remove line'))

    await waitFor(() => expect(renderedProductNames(container)).toHaveLength(20))
    expect(screen.getByText('Showing 1 to 20 of 20 results')).toBeTruthy()
  })

  it('uses explicit warrantyExpiresAt first in the create-line dialog entitlement preview and persists it on Save (#15053)', async () => {
    let latestLines: EditorLine[] = []
    const { container } = await renderEditor(1, (next) => { latestLines = next })
    const actionsTrigger = within(container.querySelector('tbody tr') as HTMLElement).getByRole('button')
    fireEvent.click(actionsTrigger)
    fireEvent.click(await screen.findByText('Edit line'))

    const dialog = await screen.findByRole('dialog')
    const purchaseInput = within(dialog).getByLabelText('warranty_claims.form.purchaseDate') as HTMLInputElement
    const monthsInput = within(dialog).getByLabelText('warranty_claims.form.warrantyMonths') as HTMLInputElement
    const expiresInput = within(dialog).getByLabelText('warranty_claims.form.warrantyExpiresAt') as HTMLInputElement

    const futureDate = new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10)
    const pastDate = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
    const oldPurchaseDate = new Date(Date.now() - 800 * 86_400_000).toISOString().slice(0, 10)
    const recentPurchaseDate = new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 10)

    // Expired explicit date overrides future purchaseDate + warrantyMonths
    fireEvent.change(purchaseInput, { target: { value: recentPurchaseDate } })
    fireEvent.change(monthsInput, { target: { value: '12' } })
    expect(within(dialog).getByText('warranty_claims.form.entitlement.inWarranty')).toBeInTheDocument()

    fireEvent.change(expiresInput, { target: { value: pastDate } })
    expect(within(dialog).getByText('warranty_claims.form.entitlement.outOfWarranty')).toBeInTheDocument()

    // Future explicit date overrides expired purchaseDate + warrantyMonths
    fireEvent.change(purchaseInput, { target: { value: oldPurchaseDate } })
    fireEvent.change(monthsInput, { target: { value: '12' } })
    fireEvent.change(expiresInput, { target: { value: futureDate } })
    expect(within(dialog).getByText('warranty_claims.form.entitlement.inWarranty')).toBeInTheDocument()

    // Save persists warrantyExpiresAt on the line state
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(latestLines[0]?.warrantyExpiresAt).toBe(futureDate)

    // Reopen and clear explicit expiry -> preview falls back to purchaseDate + warrantyMonths
    const reopenTrigger = within(container.querySelector('tbody tr') as HTMLElement).getByRole('button')
    fireEvent.click(reopenTrigger)
    fireEvent.click(await screen.findByText('Edit line'))
    const reopenedDialog = await screen.findByRole('dialog')
    const reopenedExpires = within(reopenedDialog).getByLabelText('warranty_claims.form.warrantyExpiresAt') as HTMLInputElement
    expect(reopenedExpires.value).toBe(futureDate)
    fireEvent.change(reopenedExpires, { target: { value: '' } })
    expect(within(reopenedDialog).getByText('warranty_claims.form.entitlement.outOfWarranty')).toBeInTheDocument()

    // Escape already handled by a nested DatePicker popover (defaultPrevented) must not discard the line dialog
    const nestedPopoverEscape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    nestedPopoverEscape.preventDefault()
    fireEvent(reopenedExpires, nestedPopoverEscape)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
