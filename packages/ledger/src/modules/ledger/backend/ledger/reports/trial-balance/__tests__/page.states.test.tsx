/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type TableRow = { label: string; accountCount?: number; subRows?: TableRow[] }
type TableProps = {
  data: TableRow[]
  columns?: Array<{ id?: string; cell?: (context: { row: { original: unknown } }) => React.ReactNode }>
}
const tableProps: TableProps[] = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['ledger.reports.view', 'ledger.periods.view', 'currencies.view'], currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, actions }: { title: string; actions?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: TableProps) => {
    tableProps.push(props)
    return null
  },
}))

import TrialBalancePage from '../page'

const money = (amount: string) => ({ amount, currencyCode: 'PLN' })
const zero = { openingBalance: money('0.0000'), periodDebit: money('0.0000'), periodCredit: money('0.0000'), ytdDebit: money('0.0000'), ytdCredit: money('0.0000'), closingBalance: money('0.0000') }
const reportPage = (page: number, totalPages: number, rows: unknown[]) => ({
  ok: true,
  status: 200,
  result: {
    periodId: 'p1', periodStart: '2026-09-01', periodEnd: '2026-09-30', fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
    goLiveDate: '2026-01-02', currencyId: 'pln', reportVersion: 'v1', zeroSumCheck: true,
    totals: { periodDebit: money('15.0000'), periodCredit: money('15.0000'), ytdDebit: money('15.0000'), ytdCredit: money('15.0000') },
    rows, page, pageSize: 100, total: rows.length, totalPages,
  },
})
const typeRow = { rowKind: 'type', accountTypeId: 't1', accountTypeNumber: '101', accountId: null, accountNumber: null, description: 'Kasa', normalBalance: 'DEBIT', ...zero }
const account = (id: string) => ({ rowKind: 'account', accountTypeId: 't1', accountTypeNumber: '101', accountId: id, accountNumber: `101-${id}`, description: null, normalBalance: 'DEBIT', ...zero })

let reportResponses: Array<(url: string) => unknown> = []
let currentOrganization: { id: string; name: string } | null = { id: 'org-b', name: 'B' }

beforeEach(() => {
  apiCallMock.mockReset()
  tableProps.length = 0
  reportResponses = []
  currentOrganization = { id: 'org-b', name: 'B' }
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/fiscal-periods')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            { id: 'a-oct', organizationId: 'org-a', startDate: '2026-10-01', endDate: '2026-10-31', isLocked: true },
            { id: 'p1', organizationId: 'org-b', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: false },
          ],
          totalPages: 1,
        },
      }
    }
    if (url.startsWith('/api/ledger/reports/trial-balance')) {
      const next = reportResponses.shift()
      return next ? next(url) : { ok: false, status: 500, result: { error: 'internal_error' } }
    }
    if (url.startsWith('/api/currencies/currencies')) return { ok: true, status: 200, result: { items: [{ id: 'pln', code: 'PLN' }] } }
    return { ok: false, status: 404, result: null }
  })
})

const reportUrls = () => apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/ledger/reports/trial-balance'))

it('joins every page with the page-one reportVersion and shows the balanced badge', async () => {
  reportResponses = [() => reportPage(1, 2, [typeRow, account('1')]), () => reportPage(2, 2, [account('2')])]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('Balanced')).toBeTruthy()
  expect(tableProps[tableProps.length - 1].data.map((row) => [row.label, row.accountCount])).toEqual([['101 Kasa', 2]])
  const urls = reportUrls()
  expect(new URL(urls[0], 'http://x').searchParams.get('reportVersion')).toBeNull()
  expect(new URL(urls[1], 'http://x').searchParams.get('reportVersion')).toBe('v1')
  await waitFor(() => expect(screen.getByText('Amounts in PLN')).toBeTruthy())
})

it('offers a refresh on 409 report_changed and restarts from page one', async () => {
  reportResponses = [
    () => reportPage(1, 2, [typeRow, account('1')]),
    () => ({ ok: false, status: 409, result: { error: 'report_changed', message: 'changed' } }),
    () => reportPage(1, 1, [typeRow, account('1')]),
  ]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('The data has changed')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Refresh report/ }))
  expect(await screen.findByText('Balanced')).toBeTruthy()
  expect(new URL(reportUrls()[2], 'http://x').searchParams.get('page')).toBe('1')
  expect(new URL(reportUrls()[2], 'http://x').searchParams.get('reportVersion')).toBeNull()
})

it.each([
  [503, 'reporting_not_activated', 'The trial balance is not active yet'],
  [422, 'report_future_date_unsupported', 'This period has not ended yet'],
  [422, 'go_live_reporting_unsupported', 'This period starts before the first posting'],
  [422, 'accounting_policy_unavailable', 'No single base currency'],
])('explains %s %s', async (status, error, title) => {
  reportResponses = [() => ({ ok: false, status, result: { error, message: 'x' } })]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText(title)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Refresh report/ })).toBeNull()
})

it('shows the empty state when the period has no rows', async () => {
  reportResponses = [() => reportPage(1, 1, [])]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('Balanced')).toBeTruthy()
  expect(tableProps[tableProps.length - 1].data).toEqual([])
})

it('offers only the periods of the selected organization', async () => {
  reportResponses = [() => reportPage(1, 1, [])]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('Balanced')).toBeTruthy()
  const urls = reportUrls()
  expect(urls).toHaveLength(1)
  expect(new URL(urls[0], 'http://x').searchParams.get('periodId')).toBe('p1')
  expect(screen.getByRole('combobox', { name: 'Period' }).textContent).toBe('September 2026')
})

it('asks for one organization under "All organizations" and does not request the report', async () => {
  currentOrganization = null
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('Choose one organization')).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: 'Period' })).toBeNull()
  expect(reportUrls()).toEqual([])
})

it('shows the full range label of a partial-month period in the period picker without a fixed width', async () => {
  const base = apiCallMock.getMockImplementation() as (url: string) => Promise<unknown>
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/fiscal-periods')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [{ id: 'p-short', organizationId: 'org-b', startDate: '2026-03-15', endDate: '2026-03-31', isLocked: false }],
          totalPages: 1,
        },
      }
    }
    return base(url)
  })
  reportResponses = [() => reportPage(1, 1, [])]
  renderWithProviders(<TrialBalancePage />)
  const trigger = await screen.findByRole('combobox', { name: 'Period' })
  await waitFor(() => expect(trigger.textContent).toBe('March 15, 2026 – March 31, 2026'))
  expect(trigger.className).not.toMatch(/(^|\s)w-56(\s|$)/)
  expect(trigger.className).toMatch(/(^|\s)w-auto(\s|$)/)
  expect(trigger.className).toMatch(/(^|\s)min-w-56(\s|$)/)
})

it('keeps account and account type names on one line so a narrow screen scrolls the table', async () => {
  reportResponses = [() => reportPage(1, 1, [typeRow, account('1')])]
  renderWithProviders(<TrialBalancePage />)
  expect(await screen.findByText('Balanced')).toBeTruthy()
  const last = tableProps[tableProps.length - 1]
  const accountColumn = last.columns?.find((column) => column.id === 'account')
  const group = last.data[0]
  const accountRow = group.subRows?.[0]
  const { container: groupCell } = renderWithProviders(<>{accountColumn?.cell?.({ row: { original: group } })}</>)
  const { container: accountCell } = renderWithProviders(<>{accountColumn?.cell?.({ row: { original: accountRow } })}</>)
  const groupWrapper = groupCell.firstElementChild as HTMLElement
  expect(groupWrapper.className).toMatch(/(^|\s)whitespace-nowrap(\s|$)/)
  expect(groupWrapper.className).not.toMatch(/flex-wrap/)
  expect(groupWrapper.textContent).toContain('101 Kasa')
  expect((accountCell.firstElementChild as HTMLElement).className).toMatch(/(^|\s)whitespace-nowrap(\s|$)/)
  expect(accountCell.textContent).toBe(accountRow?.label)
})

