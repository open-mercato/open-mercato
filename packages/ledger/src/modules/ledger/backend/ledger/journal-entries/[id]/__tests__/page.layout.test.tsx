/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
let grantedFeatures: string[] = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, description }: { title: string; description?: string }) => (
    <header>
      <h1>{title}</h1>
      <p>{description}</p>
    </header>
  ),
}))

import JournalEntryDetailPage from '../page'

const line = (id: string, debit: string, credit: string, extra: Record<string, unknown> = {}) => ({
  id,
  accountId: `acc-${id}`,
  accountNumber: id === 'l1' ? '402-10' : '202-04',
  accountName: id === 'l1' ? 'Usługi obce' : 'Dostawcy',
  debit,
  credit,
  currencyId: 'pln',
  currencyCode: 'PLN',
  exchangeRate: '1.00000000',
  amountCurrency: debit !== '0.0000' ? debit : credit,
  ...extra,
})

function mockEntry(lines: unknown[]) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/journal-entries?id=')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [{
            id: 'e1', organizationId: 'org-b', sequenceNumber: 7, postedAt: '2026-09-25T10:00:00.000Z', operationDate: '2026-09-25',
            documentType: 'FV', documentNumber: '09/2026/118', documentDate: null, postedBy: null,
            description: 'Korekta kosztu usług IT', type: 'NORMAL', currencyId: 'pln', referenceType: null, referenceId: null, lines,
          }],
        },
      }
    }
    if (url.startsWith('/api/ledger/journal-entries?type=REVERSAL')) return { ok: true, status: 200, result: { items: [] } }
    if (url.startsWith('/api/ledger/fiscal-periods')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            { id: 'a-sep', organizationId: 'org-a', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: true },
            { id: 'b-sep', organizationId: 'org-b', startDate: '2026-09-01', endDate: '2026-09-30', isLocked: false },
          ],
          totalPages: 1,
        },
      }
    }
    return { ok: false, status: 404, result: null }
  })
}

beforeEach(() => {
  apiCallMock.mockReset()
  grantedFeatures = ['ledger.entries.view', 'ledger.periods.view', 'ledger.accounts.view']
})

it('lays out document data, lines and a balanced summary without write actions', async () => {
  mockEntry([line('l1', '12300.0000', '0.0000'), line('l2', '0.0000', '12300.0000')])
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  expect(await screen.findByRole('heading', { name: 'Journal entry #7' })).toBeTruthy()
  expect(screen.getByText('Normal · Korekta kosztu usług IT')).toBeTruthy()
  expect(screen.getByRole('region', { name: 'Document details' })).toBeTruthy()
  await waitFor(() => expect(screen.getByText('Period open')).toBeTruthy())
  expect(screen.queryByText('Period locked')).toBeNull()
  expect(screen.getByText('September 2026')).toBeTruthy()
  expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['#', 'Account', 'Line description', 'Debit', 'Credit'])
  expect(screen.getByText('Balanced')).toBeTruthy()
  expect(screen.getByTestId('journal-entry-total-difference').textContent).toMatch(/^0[.,]00$/)
  expect(screen.queryByRole('button', { name: /save|post/i })).toBeNull()
  expect(screen.getByRole('link', { name: /Open chart of accounts/ }).getAttribute('href')).toBe('/backend/ledger/accounts')
  expect(screen.queryByRole('link', { name: 'Audit log' })).toBeNull()
})

it('shows the cost center column only when line dimension data exists', async () => {
  mockEntry([line('l1', '5.0000', '0.0000', { costCenter: 'Dział IT' }), line('l2', '0.0000', '5.0000')])
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  await screen.findByRole('heading', { name: 'Journal entry #7' })
  expect(screen.getByRole('columnheader', { name: 'Cost center' })).toBeTruthy()
  expect(screen.getByText('Dział IT')).toBeTruthy()
})

it('warns when debit and credit differ instead of showing the balanced badge', async () => {
  mockEntry([line('l1', '100.0000', '0.0000'), line('l2', '0.0000', '99.0000')])
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  await screen.findByRole('heading', { name: 'Journal entry #7' })
  expect(screen.queryByText('Balanced')).toBeNull()
  expect(screen.getByText('Not balanced')).toBeTruthy()
  expect(screen.getByText(/differ by 1[.,]00/)).toBeTruthy()
})

it('leaves the period empty without ledger.periods.view and sends no period request', async () => {
  grantedFeatures = ['ledger.entries.view']
  mockEntry([line('l1', '1.0000', '0.0000'), line('l2', '0.0000', '1.0000')])
  renderWithProviders(<JournalEntryDetailPage params={{ id: 'e1' }} />)
  await screen.findByRole('heading', { name: 'Journal entry #7' })
  expect(screen.queryByText('Period open')).toBeNull()
  expect(apiCallMock.mock.calls.some(([url]) => String(url).startsWith('/api/ledger/fiscal-periods'))).toBe(false)
  expect(screen.queryByRole('link', { name: 'Audit log' })).toBeNull()
  expect(screen.queryByRole('link', { name: /Open chart of accounts/ })).toBeNull()
})
