/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { parseAmountUnits } from '../../../../../lib/decimalAmount'

const apiCallMock = jest.fn()
let currentOrganization: { id: string; name: string } | null = { id: 'org-b', name: 'Acme' }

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
  DataTable: () => null,
}))

import TrialBalancePage from '../page'

const money = (amount: string) => ({ amount, currencyCode: 'PLN' })
const figures = (debit: string, credit: string, closing: string) => ({
  openingBalance: money('0.0000'), periodDebit: money(debit), periodCredit: money(credit), ytdDebit: money(debit), ytdCredit: money(credit), closingBalance: money(closing),
})
const rows = [
  { rowKind: 'type', accountTypeId: 't1', accountTypeNumber: '101', accountId: null, accountNumber: null, description: 'Kasa', normalBalance: 'DEBIT', ...figures('1234.5678', '0.0000', '1234.5678') },
  { rowKind: 'account', accountTypeId: 't1', accountTypeNumber: '101', accountId: 'a1', accountNumber: '101-1', description: 'Kasa główna', normalBalance: 'DEBIT', ...figures('1234.5678', '0.0000', '1234.5678') },
  { rowKind: 'type', accountTypeId: 't2', accountTypeNumber: '801', accountId: null, accountNumber: null, description: 'Kapitał', normalBalance: 'CREDIT', ...figures('0.0000', '1234.5678', '-1234.5678') },
  { rowKind: 'account', accountTypeId: 't2', accountTypeNumber: '801', accountId: 'a2', accountNumber: '801-1', description: 'Kapitał zakładowy', normalBalance: 'CREDIT', ...figures('0.0000', '1234.5678', '-1234.5678') },
]
const totals = { periodDebit: '1234.5678', periodCredit: '1234.5678', ytdDebit: '1234.5678', ytdCredit: '1234.5678' }
const reportPage = (page: number, totalPages: number) => ({
  ok: true,
  status: 200,
  result: {
    periodId: 'p1', periodStart: '2026-09-01', periodEnd: '2026-09-30', fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
    goLiveDate: '2026-01-02', currencyId: 'pln', reportVersion: 'v1', zeroSumCheck: true,
    totals: { periodDebit: money(totals.periodDebit), periodCredit: money(totals.periodCredit), ytdDebit: money(totals.ytdDebit), ytdCredit: money(totals.ytdCredit) },
    rows: page === 1 ? rows : [], page, pageSize: 100, total: rows.length, totalPages,
  },
})

let reportTotalPages = 1
let createdBlob: Blob | null = null
let downloadedName: string | null = null

function readBlob(blob: Blob, as: 'text' | 'bytes'): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string | ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    if (as === 'text') reader.readAsText(blob)
    else reader.readAsArrayBuffer(blob)
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  currentOrganization = { id: 'org-b', name: 'Acme' }
  reportTotalPages = 1
  createdBlob = null
  downloadedName = null
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: jest.fn((blob: Blob) => {
      createdBlob = blob
      return 'blob:trial-balance'
    }),
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: jest.fn() })
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloadedName = this.download
  })
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/fiscal-periods')) {
      return {
        ok: true,
        status: 200,
        result: { items: [{ id: 'p1', organizationId: 'org-b', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: false }], totalPages: 1 },
      }
    }
    if (url.startsWith('/api/ledger/reports/trial-balance')) {
      const page = Number(new URL(url, 'http://x').searchParams.get('page'))
      return reportPage(page, reportTotalPages)
    }
    if (url.startsWith('/api/currencies/currencies')) return { ok: true, status: 200, result: { items: [{ id: 'pln', code: 'PLN' }] } }
    return { ok: false, status: 404, result: null }
  })
})

afterEach(() => {
  jest.restoreAllMocks()
})

it('downloads the report on screen as a CSV whose totals equal the report totals', async () => {
  renderWithProviders(<TrialBalancePage />)
  await screen.findByText('Balanced')
  await waitFor(() => expect(screen.getByText('Amounts in PLN')).toBeTruthy())
  const button = screen.getByTestId('trial-balance-export-csv')
  expect(button).toBeEnabled()

  fireEvent.click(button)

  expect(downloadedName).toBe('trial-balance-acme-2026-09.csv')
  expect(createdBlob).not.toBeNull()
  const bytes = new Uint8Array((await readBlob(createdBlob as Blob, 'bytes')) as ArrayBuffer)
  expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf])
  const lines = String(await readBlob(createdBlob as Blob, 'text')).replace(/^\uFEFF/, '').split('\r\n')
  expect(lines).toContain('Organization;Acme')
  expect(lines).toContain('Currency;PLN')
  const totalCells = lines.find((line) => line.startsWith('Total;'))?.split(';') ?? []
  const units = (cell: string) => parseAmountUnits(cell.replace(',', '.'))
  expect(units(totalCells[4])).toBe(parseAmountUnits(totals.periodDebit))
  expect(units(totalCells[5])).toBe(parseAmountUnits(totals.periodCredit))
  expect(units(totalCells[6])).toBe(parseAmountUnits(totals.ytdDebit))
  expect(units(totalCells[7])).toBe(parseAmountUnits(totals.ytdCredit))
  expect(totalCells[4]).toBe('1234,5678')
})

it('disables the export when the report is cut to its first pages', async () => {
  reportTotalPages = 51
  renderWithProviders(<TrialBalancePage />)
  await screen.findByText('Only the first pages of the report are shown')
  const button = screen.getByTestId('trial-balance-export-csv')
  expect(button).toBeDisabled()
  expect(button).toHaveAttribute('title', 'The report is too long to export in full.')
})

it('has no export under "All organizations"', async () => {
  currentOrganization = null
  renderWithProviders(<TrialBalancePage />)
  await screen.findByTestId('trial-balance-problem-organization_required')
  expect(screen.queryByTestId('trial-balance-export-csv')).toBeNull()
})
