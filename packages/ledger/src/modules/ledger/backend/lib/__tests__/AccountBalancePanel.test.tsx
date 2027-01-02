/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
let grantedFeatures: string[] = []
let currentOrganization: { id: string } | null = null
let pickedDate: Date | null = null
let pickerMaxDate: Date | null = null

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures, currentOrganization } }),
}))
jest.mock('@open-mercato/ui/primitives/date-picker', () => ({
  DatePicker: ({ onChange, maxDate }: { onChange: (value: Date | null) => void; maxDate?: Date }) => {
    pickerMaxDate = maxDate ?? null
    return <button type="button" data-testid="as-of-picker" onClick={() => onChange(pickedDate)}>pick</button>
  },
}))

import { AccountBalancePanel } from '../AccountBalancePanel'
import { toIsoDay } from '../accountBalanceView'

function renderPanel() {
  return renderWithProviders(<AccountBalancePanel accountId="acc-1" accountOrganizationId="org-a" />)
}

function respond(balance: { status: number; result: unknown }) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/accounts/')) return { ok: balance.status === 200, ...balance }
    if (url.startsWith('/api/currencies/currencies')) return { ok: true, status: 200, result: { items: [{ id: 'cur-1', code: 'PLN' }] } }
    return { ok: false, status: 404, result: null }
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  grantedFeatures = ['ledger.reports.view', 'currencies.view']
  currentOrganization = { id: 'org-a' }
  pickedDate = null
  pickerMaxDate = null
})

afterEach(() => {
  jest.useRealTimers()
})

describe('AccountBalancePanel', () => {
  it('shows the balance as of today with the base currency code', async () => {
    respond({ status: 200, result: { accountId: 'acc-1', asOf: '2026-12-02', balance: { amount: '1234.5000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    renderPanel()

    const value = await screen.findByTestId('account-balance-value')
    expect(value).toHaveTextContent('Balance as of December 2, 2026')
    expect(value).toHaveTextContent(/1,234\.50/)
    await waitFor(() => expect(value).toHaveTextContent('PLN'))
    expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/accounts/acc-1/balance', undefined, { fallback: null })
  })

  it('keeps the "As of" label on one line next to the date picker', async () => {
    respond({ status: 200, result: { asOf: '2026-12-02', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    renderPanel()
    await screen.findByTestId('account-balance-value')

    const label = screen.getByTestId('account-balance-as-of-label')
    expect(label).toHaveTextContent('As of')
    expect(label).toHaveClass('whitespace-nowrap', 'shrink-0')
  })

  it('shows the balance without a currency code and never asks the currencies API without currencies.view', async () => {
    grantedFeatures = ['ledger.reports.view']
    respond({ status: 200, result: { accountId: 'acc-1', asOf: '2026-12-02', balance: { amount: '1234.5000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    renderPanel()

    const value = await screen.findByTestId('account-balance-value')
    expect(value).toHaveTextContent(/1,234\.50/)
    expect(value).not.toHaveTextContent('PLN')
    expect(apiCallMock.mock.calls.some(([url]) => String(url).startsWith('/api/currencies/'))).toBe(false)
  })

  it.each([
    ['late evening UTC', '2026-12-02T23:30:00Z', '2026-12-02'],
    ['early morning UTC', '2026-12-03T02:00:00Z', '2026-12-03'],
  ])('offers days up to today in UTC, the day the server checks against (%s)', async (_case, now, expected) => {
    jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    respond({ status: 200, result: { asOf: expected, balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    renderPanel()
    await screen.findByTestId('account-balance-value')

    expect(pickerMaxDate).not.toBeNull()
    expect(toIsoDay(pickerMaxDate as Date)).toBe(expected)
  })

  it('asks again for the picked day', async () => {
    respond({ status: 200, result: { asOf: '2026-12-02', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    renderPanel()
    await screen.findByTestId('account-balance-value')

    pickedDate = new Date(2026, 5, 30)
    fireEvent.click(screen.getByTestId('as-of-picker'))

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/accounts/acc-1/balance?asOf=2026-06-30', undefined, { fallback: null }))
  })

  it('renders nothing and asks nothing without ledger.reports.view', () => {
    grantedFeatures = []
    const { container } = renderPanel()
    expect(container).toBeEmptyDOMElement()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('shows the organization notice under "All organizations" without a request', () => {
    currentOrganization = null
    renderPanel()
    expect(screen.getByTestId('account-balance-organization-required')).toHaveTextContent('Choose one organization')
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('tells to switch organization for an account of another organization', () => {
    currentOrganization = { id: 'org-b' }
    renderPanel()
    expect(screen.getByTestId('account-balance-other-organization')).toBeTruthy()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('shows the route message when reports are not activated', async () => {
    respond({ status: 503, result: { error: 'reporting_not_activated', message: 'Ledger reports are not enabled yet.' } })
    renderPanel()
    const problem = await screen.findByTestId('account-balance-problem-reporting_not_activated')
    expect(problem).toHaveTextContent('Balances are not active yet')
    expect(problem).toHaveTextContent('Ledger reports are not enabled yet.')
  })

  it('offers a retry after a failure', async () => {
    respond({ status: 500, result: { error: 'internal_error' } })
    renderPanel()
    await screen.findByTestId('account-balance-failed')

    respond({ status: 200, result: { asOf: '2026-12-02', balance: { amount: '5.0000', currencyCode: 'PLN' }, currencyId: 'cur-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByTestId('account-balance-value')).toHaveTextContent(/5\.00/)
  })
})
