/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { SalesDocumentPaymentsSection } from '../PaymentsSection'
import type { SectionAction } from '@open-mercato/ui/backend/detail'

const mockApiCall = jest.fn()
let mockGrantedFeatures = ['sales.payments.manage']
let mockChromeReady = true

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: () => ({ features: mockGrantedFeatures, state: mockChromeReady ? 'ready' : 'pending' }),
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

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: any[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_header: unknown, callback: any) => callback?.(),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  deleteCrud: jest.fn(),
  buildCrudExportUrl: () => '/export.csv',
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('../PaymentDialog', () => ({ PaymentDialog: ({ open }: { open: boolean }) => open ? <div role="dialog" /> : null }))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeDetail: () => ({ organizationId: 'org-1', tenantId: 'tenant-1' }),
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
}))

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// In UTC the local and UTC readings coincide, so this case can only fail west of UTC. It stays a
// real guard because `jest.config.base.cjs` pins the whole suite to `America/New_York` — see the
// note there for why the zone cannot be set from inside a test file.
//
// `received_at` is a `timestamptz` written from a date input: `PaymentDialog` sends
// `new Date('2026-07-01')`, `z.coerce.date()` stores UTC midnight, and the API returns it
// with a `Z`. The Edit dialog seeds itself from `receivedAt.slice(0, 10)` — the UTC day — so
// the cell must name that same day, or one row contradicts itself with no reload.
const STORED_RECEIVED_AT = '2026-07-01T00:00:00.000Z'
// `pl` on purpose: it renders a day the en-US default never produces, so a component that
// stops threading the locale fails here instead of merely looking plausible — the rule in
// `.ai/lessons/tests-asserting-intl-output-must-pin-locale-and-date.md`.
const DIALOG_SEEDS_DAY = '1 lip 2026'
const LOCAL_READING_WOULD_SAY = '30 cze 2026'

function renderSection(onTotalsChange?: () => void, onActionChange?: (action: SectionAction | null) => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } })
  const dict = {}
  const section = (refreshTotals?: () => void) => (
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="pl" dict={dict}>
        <SalesDocumentPaymentsSection orderId="order-1" currencyCode="EUR" onTotalsChange={refreshTotals} onActionChange={onActionChange} />
      </I18nProvider>
    </QueryClientProvider>
  )
  const { rerender } = render(section(onTotalsChange))
  return (refreshTotals: () => void) => rerender(section(refreshTotals))
}

describe('sales payments table', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserverMock }).ResizeObserver =
      ResizeObserverMock
    jest.clearAllMocks()
    mockGrantedFeatures = ['sales.payments.manage']
    mockChromeReady = true
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          {
            id: 'payment-1',
            amount: 100,
            currency_code: 'EUR',
            status: 'paid',
            payment_reference: 'REF-1',
            received_at: STORED_RECEIVED_AT,
          },
        ],
      },
    })
  })

  it('keeps payment actions open when the parent refreshes its callbacks', async () => {
    const refreshSection = renderSection(jest.fn())
    const trigger = await screen.findByRole('button', { name: 'Open actions' })
    fireEvent.click(trigger)
    const edit = await screen.findByRole('menuitem', { name: 'Edit payment' })
    expect(edit).toHaveFocus()

    refreshSection(jest.fn())

    expect(screen.getByRole('menuitem', { name: 'Edit payment' })).toBe(edit)
    expect(edit).toHaveFocus()
    expect(screen.getByRole('menuitem', { name: 'Delete payment' })).toBeVisible()
  })

  // Reading the stored instant's LOCAL day names 30 June anywhere west of UTC, while the Edit
  // dialog on the same row still seeds 2026-07-01. The assertion is on the *day*, not on the
  // format: which convention renders it is a separate decision (locale by default here).
  it('names the day the Edit dialog seeds, not the viewer-local day', async () => {
    renderSection()

    await waitFor(() => {
      expect(screen.getByText('REF-1')).toBeInTheDocument()
    })
    expect(screen.getByText(DIALOG_SEEDS_DAY)).toBeInTheDocument()
    expect(screen.queryByText(LOCAL_READING_WOULD_SAY)).toBeNull()
  })
})

describe('sales payment mutation permissions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockChromeReady = true
    mockGrantedFeatures = ['sales.orders.view']
  })

  it('hides both create entry points from an orders-view-only user', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    const onActionChange = jest.fn()
    renderSection(undefined, onActionChange)
    await screen.findByText('No payments yet.')
    expect(screen.queryByRole('button', { name: 'Add payment' })).toBeNull()
    expect(onActionChange).toHaveBeenLastCalledWith(null)
  })

  it('keeps existing payments readable without edit, delete, or row-click dialogs', async () => {
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [{ id: 'payment-1', amount: 25.5, currency_code: 'EUR', payment_reference: 'Read-only payment' }] } })
    renderSection()
    const payment = await screen.findByText('Read-only payment')
    expect(screen.queryByRole('button', { name: 'Open actions' })).toBeNull()
    fireEvent.click(payment)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([['sales.payments.manage'], ['sales.*'], ['*']])('retains create controls for matching grants %j', async (...features) => {
    mockGrantedFeatures = features
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    const onActionChange = jest.fn()
    renderSection(undefined, onActionChange)
    await screen.findByText('No payments yet.')
    expect(screen.queryByRole('button', { name: 'Add payment' })).toBeNull()
    const action = onActionChange.mock.lastCall?.[0]
    expect(action).toEqual(expect.objectContaining({ label: 'Add payment' }))
    act(() => action.onClick())
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('provides an empty-state create action when no host action is registered', async () => {
    mockGrantedFeatures = ['sales.payments.manage']
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    renderSection()
    fireEvent.click(await screen.findByRole('button', { name: 'Add payment', exact: true }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('withholds create controls until scoped capabilities are ready', async () => {
    mockGrantedFeatures = ['sales.payments.manage']
    mockChromeReady = false
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
    renderSection()
    await screen.findByText('No payments yet.')
    expect(screen.queryByRole('button', { name: 'Add payment' })).toBeNull()
  })
})
