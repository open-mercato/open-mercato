/** @jest-environment jsdom */

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))

type MockCall = { ok: boolean; status: number; result: unknown }

const mockApiCall = jest.fn(async (..._args: unknown[]): Promise<MockCall> => ({ ok: false, status: 404, result: null }))
const mockApiCallOrThrow = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, status: 200, result: {} }))
const mockRunDocumentMutation = jest.fn(async (operation: () => Promise<unknown>, _payload?: unknown) => operation())
const mockFlash = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('../../../../components/documents/useSalesDocumentMutation', () => ({
  useSalesDocumentMutation: () => mockRunDocumentMutation,
}))

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import RecurrenceSectionWidget from '../widget.client'
import { formatRecurrenceDate } from '../../../../lib/recurrenceLabel'
import { localToday } from '../../../../lib/recurrence'
import { emitSalesDocumentDataRefresh } from '../../../../lib/frontend/documentDataEvents'
import type { CancelPreview, RecurrenceDetail } from '../recurrenceDetail'

const order = {
  id: 'order-1',
  updatedAt: '2026-11-09T10:00:00.000Z',
  canManageRecurrence: true,
  recurrence: {
    frequency: 'monthly' as const,
    startsOn: '2026-10-01',
    anchorDay: 1,
    periodCount: 12,
    endsOn: '2027-09-30',
    nextInvoiceOn: '2027-01-01',
    status: 'active' as const,
    locked: true,
  },
}

function buildDetail(overrides: Partial<RecurrenceDetail> = {}, recurrence: Partial<RecurrenceDetail['recurrence']> = {}): RecurrenceDetail {
  return {
    recurrence: {
      frequency: 'monthly',
      startsOn: '2026-10-01',
      anchorDay: 1,
      periodCount: 12,
      endsOn: '2027-09-30',
      nextInvoiceOn: '2027-01-01',
      status: 'active',
      scheduleVersion: 3,
      nextPeriodIndex: 3,
      cancelEffectiveOn: null,
      cancelSettlement: null,
      cancelRequestedAt: null,
      creditMemoIds: [],
      ...recurrence,
    },
    periods: [
      { periodIndex: 0, periodStart: '2026-10-01', periodEnd: '2026-10-31', billedFactor: '1', invoiceId: 'inv-1', invoiceNumber: 'INV-1', creditMemoId: null, creditMemoNumber: null },
      { periodIndex: 1, periodStart: '2026-11-01', periodEnd: '2026-11-30', billedFactor: '0.5', invoiceId: 'inv-2', invoiceNumber: 'INV-2', creditMemoId: 'cm-1', creditMemoNumber: 'CM-1' },
      { periodIndex: 2, periodStart: '2026-12-01', periodEnd: '2026-12-31', billedFactor: '0', invoiceId: null, invoiceNumber: null, creditMemoId: null, creditMemoNumber: null },
    ],
    outstanding: { amount: '240.00', currencyCode: 'USD' },
    canCancel: true,
    defaultCancelSettlement: 'prorate',
    schedulerAvailable: true,
    scheduleActive: true,
    ...overrides,
  }
}

const preview: CancelPreview = {
  effectiveOn: '2027-01-16',
  settlement: 'prorate',
  finalPeriod: { periodIndex: 3, periodStart: '2027-01-01', periodEnd: '2027-01-31', daysUsed: 15, daysInPeriod: 31, factor: '0.4839' },
  creditMemos: [{ invoiceId: 'inv-1', invoiceNumber: 'INV-1', periodIndex: 0, factor: '1', total: { amount: '120.00', currencyCode: 'USD' } }],
  prorateNextInvoice: { periodIndex: 3, factor: '0.4839' },
  skipPeriods: [4],
  resultingStatus: 'cancelling',
  scheduleVersion: 3,
}

type Routes = {
  detail?: () => MockCall
  settings?: () => MockCall
  preview?: () => MockCall
}

function route(routes: Routes) {
  mockApiCall.mockImplementation(async (...args: unknown[]) => {
    const url = String(args[0])
    if (url.endsWith('/recurrence/cancel/preview')) return routes.preview?.() ?? { ok: true, status: 200, result: preview }
    if (url.endsWith('/recurrence')) return routes.detail?.() ?? { ok: true, status: 200, result: buildDetail() }
    if (url === '/api/sales/settings/recurring') {
      return routes.settings?.() ?? { ok: true, status: 200, result: { cancelSettlement: 'prorate', updatedAt: null } }
    }
    return { ok: false, status: 404, result: null }
  })
}

function callsTo(suffix: string) {
  return mockApiCall.mock.calls.filter((call) => String(call[0]).endsWith(suffix))
}

function lastPreviewBody(): Record<string, unknown> {
  const calls = callsTo('/recurrence/cancel/preview')
  const init = calls.at(-1)?.[1] as { body: string }
  return JSON.parse(init.body)
}

function renderOrder(data: typeof order = order) {
  return renderWithProviders(<RecurrenceSectionWidget context={{ kind: 'order' }} data={data} />, { dict: {} })
}

async function openCancelDialog() {
  fireEvent.click(await screen.findByTestId('sales-recurrence-cancel'))
  await screen.findByTestId('sales-recurrence-cancel-dialog')
  await waitFor(() => expect(callsTo('/recurrence/cancel/preview').length).toBeGreaterThan(0))
}

describe('recurring billing section — billing details and cancellation', () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  beforeAll(() => {
    if (!originalScrollIntoView) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: jest.fn() })
    }
  })
  afterAll(() => {
    if (!originalScrollIntoView) Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  })
  beforeEach(() => {
    jest.clearAllMocks()
    route({})
  })

  it('renders the next invoice, outstanding amount and the period ledger', async () => {
    renderOrder()

    const ledger = await screen.findByTestId('sales-recurrence-periods')
    expect(ledger).toBeVisible()
    expect(screen.getByTestId('sales-recurrence-next-invoice')).toHaveTextContent(formatRecurrenceDate('2027-01-01', 'en'))
    expect(screen.getByTestId('sales-recurrence-outstanding')).toHaveTextContent('$240.00')
    expect(screen.getByTestId('sales-recurrence-period-0')).toHaveTextContent('INV-1')
    expect(screen.getByTestId('sales-recurrence-period-1')).toHaveTextContent('INV-2')
    expect(screen.getByTestId('sales-recurrence-period-1')).toHaveTextContent('Prorated')
    expect(screen.getByTestId('sales-recurrence-period-1')).toHaveTextContent('Credited by CM-1')
    expect(screen.getByTestId('sales-recurrence-period-2')).toHaveTextContent('Skipped')
    expect(callsTo('/api/sales/orders/order-1/recurrence')).toHaveLength(1)
  })

  it('renders period numbers as plain text without the view flags', async () => {
    renderOrder()

    await screen.findByTestId('sales-recurrence-periods')
    expect(screen.queryByTestId('sales-recurrence-period-0-invoice')).toBeNull()
    expect(screen.queryByTestId('sales-recurrence-period-1-credit-memo')).toBeNull()
  })

  it('links period invoices and credit memos to their pages with the view flags', async () => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail({ canViewInvoices: true, canViewCreditMemos: true }) }) })
    renderOrder()

    expect(await screen.findByTestId('sales-recurrence-period-0-invoice')).toHaveAttribute('href', '/backend/sales/invoices/inv-1')
    expect(screen.getByTestId('sales-recurrence-period-1-credit-memo')).toHaveAttribute('href', '/backend/sales/credit-memos/cm-1')
    expect(screen.getByTestId('sales-recurrence-period-1-credit-memo')).toHaveTextContent('Credited by CM-1')
    expect(screen.queryByTestId('sales-recurrence-period-2-invoice')).toBeNull()
  })

  it('links only the documents the user can view', async () => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail({ canViewInvoices: true, canViewCreditMemos: false }) }) })
    renderOrder()

    expect(await screen.findByTestId('sales-recurrence-period-1-invoice')).toBeInTheDocument()
    expect(screen.queryByTestId('sales-recurrence-period-1-credit-memo')).toBeNull()
    expect(screen.getByTestId('sales-recurrence-period-1')).toHaveTextContent('Credited by CM-1')
  })

  it('does not request recurring details for quotes', () => {
    renderWithProviders(<RecurrenceSectionWidget context={{ kind: 'quote' }} data={order} />, { dict: {} })
    expect(callsTo('/recurrence')).toHaveLength(0)
  })

  it('refetches the details when the document refresh event fires', async () => {
    renderOrder()
    await screen.findByTestId('sales-recurrence-periods')
    act(() => emitSalesDocumentDataRefresh({ documentId: 'order-1', kind: 'order' }))
    await waitFor(() => expect(callsTo('/recurrence')).toHaveLength(2))
  })

  it('labels a pending cancellation with the last billed day', async () => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail({}, { status: 'cancelling', cancelEffectiveOn: '2027-01-01' }) }) })
    renderOrder()

    await waitFor(() =>
      expect(screen.getByTestId('sales-recurrence-status')).toHaveTextContent(
        `Cancelling — billing ends ${formatRecurrenceDate('2026-12-31', 'en')}`,
      ),
    )
  })

  it.each([
    ['the scheduler is not registered', { schedulerAvailable: false, scheduleActive: false }, {}, true],
    ['the schedule is inactive', { scheduleActive: false }, {}, true],
    ['the schedule is active', {}, {}, false],
    ['the recurrence is finished', { scheduleActive: false }, { status: 'completed' as const }, false],
  ])('shows the scheduler banner only when %s', async (_label, overrides, recurrence, visible) => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail(overrides, recurrence) }) })
    renderOrder()
    await screen.findByTestId('sales-recurrence-periods')

    if (visible) expect(screen.getByTestId('sales-recurrence-scheduler-banner')).toBeVisible()
    else expect(screen.queryByTestId('sales-recurrence-scheduler-banner')).not.toBeInTheDocument()
  })

  it.each([
    ['a user without cancel features', { canCancel: false }, {}, false],
    ['a cancelled recurrence', {}, { status: 'cancelled' as const }, false],
    ['a completed recurrence', {}, { status: 'completed' as const }, false],
    ['a pending cancellation', {}, { status: 'cancelling' as const, cancelEffectiveOn: '2027-02-01' }, true],
    ['an active recurrence', {}, {}, true],
  ])('shows Cancel recurring order for %s: %s', async (_label, overrides, recurrence, visible) => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail(overrides, recurrence) }) })
    renderOrder()
    await screen.findByTestId('sales-recurrence-periods')

    if (visible) expect(screen.getByTestId('sales-recurrence-cancel')).toBeVisible()
    else expect(screen.queryByTestId('sales-recurrence-cancel')).not.toBeInTheDocument()
  })

  it('previews the cancellation with the organization default settlement', async () => {
    renderOrder()
    await openCancelDialog()

    const previewSection = screen.getByTestId('sales-recurrence-cancel-preview')
    await waitFor(() => expect(previewSection).toHaveTextContent('Credit $120.00 on INV-1'))
    expect(previewSection).toHaveTextContent(
      `The invoice for ${formatRecurrenceDate('2027-01-01', 'en')} – ${formatRecurrenceDate('2027-01-31', 'en')} will be prorated (15/31)`,
    )
    expect(previewSection).toHaveTextContent(
      `The invoice for ${formatRecurrenceDate('2027-02-01', 'en')} – ${formatRecurrenceDate('2027-02-28', 'en')} will not be issued`,
    )
    expect(previewSection).toHaveTextContent(`Billing ends on ${formatRecurrenceDate('2027-01-15', 'en')}`)
    expect(lastPreviewBody()).toEqual({ effectiveOn: localToday(), settlement: 'prorate' })
    expect(screen.getByTestId('sales-recurrence-cancel-settlement-prorate')).toHaveAttribute('data-state', 'checked')
  })

  it('falls back to keep without an organization default and re-previews on a settlement change', async () => {
    route({
      detail: () => ({ ok: true, status: 200, result: buildDetail({ defaultCancelSettlement: undefined }) }),
      preview: () => ({
        ok: true,
        status: 200,
        result: { ...preview, creditMemos: [], prorateNextInvoice: null, skipPeriods: [], resultingStatus: 'cancelled' },
      }),
    })
    renderOrder()
    await openCancelDialog()

    expect(lastPreviewBody()).toEqual({ effectiveOn: localToday(), settlement: 'keep' })
    const previewSection = screen.getByTestId('sales-recurrence-cancel-preview')
    await waitFor(() => expect(previewSection).toHaveTextContent('Billing stops now'))
    expect(previewSection).toHaveTextContent('No credit memo will be issued.')

    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-settlement-credit_full'))
    await waitFor(() => expect(lastPreviewBody()).toEqual({ effectiveOn: localToday(), settlement: 'credit_full' }))
  })

  it.each([
    ['a cancelled open-ended order', { periodCount: null, endsOn: null }, 'cancelled' as const, '2026-12-21', '2026-12-20'],
    ['a pending cancellation before the schedule end', {}, 'cancelling' as const, '2027-02-01', '2027-01-31'],
    ['a cancellation after the schedule end', {}, 'cancelled' as const, '2027-12-01', '2027-09-30'],
  ])('shows the billing end date for %s', async (_label, schedule, status, cancelEffectiveOn, expectedEnd) => {
    route({ detail: () => ({ ok: true, status: 200, result: buildDetail({}, { ...schedule, status, cancelEffectiveOn }) }) })
    renderOrder({ ...order, recurrence: { ...order.recurrence, ...schedule } })

    await waitFor(() =>
      expect(screen.getByTestId('sales-recurrence-ends-on')).toHaveTextContent(formatRecurrenceDate(expectedEnd, 'en')),
    )
  })

  it('keeps Confirm disabled while the preview is calculating', async () => {
    let resolvePreview: (call: MockCall) => void = () => {}
    route({ preview: () => ({ ok: true, status: 200, result: preview }) })
    mockApiCall.mockImplementation(async (...args: unknown[]) => {
      const url = String(args[0])
      if (url.endsWith('/recurrence/cancel/preview')) return new Promise<MockCall>((resolve) => { resolvePreview = resolve })
      if (url.endsWith('/recurrence')) return { ok: true, status: 200, result: buildDetail() }
      return { ok: false, status: 404, result: null }
    })
    renderOrder()
    await openCancelDialog()

    const confirmButton = screen.getByTestId('sales-recurrence-cancel-confirm')
    expect(confirmButton).toBeDisabled()
    fireEvent.click(confirmButton)
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()

    await act(async () => resolvePreview({ ok: true, status: 200, result: preview }))
    await waitFor(() => expect(confirmButton).toBeEnabled())
  })

  it('keeps Confirm disabled after the preview failed', async () => {
    route({ preview: () => ({ ok: false, status: 503, result: { error: 'Service unavailable' } }) })
    renderOrder()
    await openCancelDialog()

    await screen.findByTestId('sales-recurrence-cancel-preview-error')
    const confirmButton = screen.getByTestId('sales-recurrence-cancel-confirm')
    expect(confirmButton).toBeDisabled()
    fireEvent.keyDown(screen.getByTestId('sales-recurrence-cancel-dialog'), { key: 'Enter', metaKey: true })
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()
  })

  it('shows preview refusals inline', async () => {
    route({
      preview: () => ({
        ok: false,
        status: 409,
        result: { error: 'server text', code: 'recurring_order_cancel_later' },
      }),
    })
    renderOrder()
    await openCancelDialog()

    expect(await screen.findByTestId('sales-recurrence-cancel-preview-error')).toHaveTextContent(
      'A cancellation is already pending. You can only move it to an earlier date.',
    )
  })

  it('confirms through the document guarded mutation, then refreshes and closes', async () => {
    mockApiCallOrThrow.mockResolvedValueOnce({ ok: true, status: 200, result: { status: 'cancelled', cancelEffectiveOn: localToday() } })
    const refreshListener = jest.fn()
    window.addEventListener('sales:document:data:refresh', refreshListener)
    renderOrder()
    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())

    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-confirm'))

    await waitFor(() => expect(mockRunDocumentMutation).toHaveBeenCalledTimes(1))
    const payload = mockRunDocumentMutation.mock.calls[0][1] as Record<string, unknown>
    expect(payload).toEqual({
      effectiveOn: localToday(),
      settlement: 'prorate',
      idempotencyKey: expect.any(String),
      scheduleVersion: 3,
    })
    expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/sales/orders/order-1/recurrence/cancel',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(payload) }),
      expect.any(Object),
    )
    await waitFor(() => expect(screen.queryByTestId('sales-recurrence-cancel-dialog')).not.toBeInTheDocument())
    expect(mockFlash).toHaveBeenCalledWith('Recurring order cancelled.', 'success')
    expect(refreshListener).toHaveBeenCalled()
    window.removeEventListener('sales:document:data:refresh', refreshListener)
  })

  it('uses a fresh idempotency key each time the dialog opens', async () => {
    renderOrder()
    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())
    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-confirm'))
    await waitFor(() => expect(screen.queryByTestId('sales-recurrence-cancel-dialog')).not.toBeInTheDocument())

    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())
    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-confirm'))
    await waitFor(() => expect(mockRunDocumentMutation).toHaveBeenCalledTimes(2))

    const [first, second] = mockRunDocumentMutation.mock.calls.map((call) => (call[1] as { idempotencyKey: string }).idempotencyKey)
    expect(first).not.toEqual(second)
  })

  it('submits on Cmd+Enter', async () => {
    renderOrder()
    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())

    fireEvent.keyDown(screen.getByTestId('sales-recurrence-cancel-dialog'), { key: 'Enter', metaKey: true })

    await waitFor(() => expect(mockRunDocumentMutation).toHaveBeenCalledTimes(1))
  })

  it('keeps the dialog open and refreshes the section on a stale schedule version', async () => {
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(new Error('Stale'), { status: 409, code: 'recurring_order_stale' }))
    renderOrder()
    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())
    expect(callsTo('/recurrence')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-confirm'))

    expect(await screen.findByTestId('sales-recurrence-cancel-stale')).toBeVisible()
    expect(screen.getByTestId('sales-recurrence-cancel-dialog')).toBeInTheDocument()
    await waitFor(() => expect(callsTo('/recurrence')).toHaveLength(2))
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('shows other cancel refusals inline', async () => {
    mockApiCallOrThrow.mockRejectedValueOnce(Object.assign(new Error('Already'), { status: 409, code: 'recurring_order_already_cancelled' }))
    renderOrder()
    await openCancelDialog()
    await waitFor(() => expect(screen.getByTestId('sales-recurrence-cancel-confirm')).toBeEnabled())

    fireEvent.click(screen.getByTestId('sales-recurrence-cancel-confirm'))

    expect(await screen.findByTestId('sales-recurrence-cancel-error')).toHaveTextContent('This recurring order is already cancelled.')
    expect(screen.queryByTestId('sales-recurrence-cancel-stale')).not.toBeInTheDocument()
  })
})
