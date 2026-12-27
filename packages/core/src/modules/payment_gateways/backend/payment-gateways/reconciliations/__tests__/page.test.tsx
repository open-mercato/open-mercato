/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ReconciliationsPage from '../page'

const mockApi = jest.fn()
const mockCreate = jest.fn()
const mockHeaders = jest.fn()
const mockPagination = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockTranslate = (key: string) => key
type Row = { id: string }
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApi(...args),
  withScopedApiRequestHeaders: async (headers: unknown, run: () => Promise<unknown>) => { mockHeaders(headers); return run() },
}))
jest.mock('@open-mercato/ui/backend/utils/crud', () => ({ createCrud: (...args: unknown[]) => mockCreate(...args) }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>, PageHeader: () => null,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, onRowClick, pagination }: { data: Row[]; onRowClick: (row: Row) => void; pagination: unknown }) => {
    mockPagination(pagination)
    return <div>{data.map((row) => <button key={row.id} onClick={() => onRowClick(row)}>{row.id}</button>)}</div>
  },
}))
jest.mock('@open-mercato/ui/backend/CrudForm', () => ({ CrudForm: ({ initialValues, onSubmit }: { initialValues: Record<string, unknown>; onSubmit: (values: Record<string, unknown>) => Promise<void> }) => <button onClick={() => void onSubmit({ ...initialValues, confirmed: true, refundReference: 'fixture', confirmedAt: '2026-01-01T00:00:00.000Z' })}>Submit evidence</button> }))

const required = { id: 'case-fixture', transactionId: 'transaction', providerKey: 'fixture', updatedAt: '2026-01-01T00:00:00.000Z',
  paymentId: 'internal-payment-fixture', providerSessionId: 'provider-session-fixture', gatewayPaymentId: 'provider-charge-fixture', parentDeleted: true,
  reconciliation: { status: 'required', capture: { amount: '100.000000000000000001', currencyCode: 'USD' } } }

beforeEach(() => {
  jest.clearAllMocks()
  mockCreate.mockResolvedValue({ ok: true })
})

function mockListAndAccess(listResponse: unknown, granted: string[] = ['payment_gateways.refund']) {
  mockApi.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') {
      return { ok: true, result: { ok: granted.length > 0, granted } }
    }
    return listResponse
  })
}

it('keeps an actionable case visible and sends its own version and exact amount', async () => {
  mockListAndAccess({ ok: true, result: { items: [required], total: 1, totalPages: 1 } })
  render(<ReconciliationsPage />)
  fireEvent.click(await screen.findByText(required.id))
  expect(screen.getByText('transaction')).toBeTruthy()
  expect(screen.getByText('provider-session-fixture')).toBeTruthy()
  expect(screen.getByText('provider-charge-fixture')).toBeTruthy()
  expect(screen.getByText('internal-payment-fixture')).toBeTruthy()
  expect(screen.getByText('payment_gateways.reconciliation.deletedParent')).toBeTruthy()
  fireEvent.click(await screen.findByText('Submit evidence'))
  await waitFor(() => expect(mockCreate).toHaveBeenCalledWith('payment_gateways/reconciliations/case-fixture/resolve', expect.objectContaining({
    refund: { amount: '100.000000000000000001', currencyCode: 'USD' }, confirmed: true,
  }), expect.anything()))
  expect(mockHeaders).toHaveBeenCalledWith({ 'x-om-ext-optimistic-lock-expected-updated-at': required.updatedAt })
})

it('hides refund attestation controls for view-only users lacking payment_gateways.refund', async () => {
  mockListAndAccess({ ok: true, result: { items: [required], total: 1, totalPages: 1 } }, [])
  render(<ReconciliationsPage />)
  fireEvent.click(await screen.findByText(required.id))
  expect(await screen.findByText('payment_gateways.reconciliation.errors.forbidden')).toBeTruthy()
  expect(screen.queryByText('Submit evidence')).toBeNull()
})

it('forwards a capped count and clears it when the unflagged list is refreshed', async () => {
  mockListAndAccess({ ok: true, result: { items: [required], total: 20, totalPages: 1, totalIsCapped: true } })
  render(<ReconciliationsPage />)
  await waitFor(() => expect(mockPagination).toHaveBeenLastCalledWith(expect.objectContaining({ totalIsCapped: true })))

  mockListAndAccess({ ok: true, result: { items: [required], total: 1, totalPages: 1 } })
  fireEvent.click(screen.getByText('payment_gateways.reconciliation.refresh'))
  await waitFor(() => expect(mockPagination).toHaveBeenLastCalledWith(expect.objectContaining({ totalIsCapped: false })))
})

it('surfaces a worklist failure rather than displaying an empty successful result', async () => {
  mockListAndAccess({ ok: false, result: null })
  render(<ReconciliationsPage />)
  expect(await screen.findByText('payment_gateways.reconciliation.loadError')).toBeTruthy()
})

it('reports rejected browser requests through the shared client reporter', async () => {
  const requestError = new Error('[internal] Browser request failed')
  mockApi.mockRejectedValue(requestError)
  render(<ReconciliationsPage />)

  expect(await screen.findByText('payment_gateways.reconciliation.loadError')).toBeTruthy()
  expect(mockReportTelemetryError).toHaveBeenCalledWith(
    requestError,
    { module: 'payment_gateways', code: 'payment_gateways.reconciliation_list_failed' },
  )
  expect(mockReportTelemetryError).toHaveBeenCalledWith(
    requestError,
    { module: 'payment_gateways', code: 'payment_gateways.reconciliation_feature_check_failed' },
  )
})

it('shows resolved evidence without offering another mutation', async () => {
  mockListAndAccess({ ok: true, result: { items: [{ ...required, reconciliation: { ...required.reconciliation, status: 'resolved', resolution: { refundReference: 'settled-refund', actorUserId: 'finance-fixture' } } }], total: 1, totalPages: 1 } })
  render(<ReconciliationsPage />)
  fireEvent.click(await screen.findByText(required.id))
  expect(screen.getByText(/settled-refund/)).toBeTruthy()
  expect(screen.queryByText('Submit evidence')).toBeNull()
})
