/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type TableProps = {
  data: Array<{ id: string }>
  filters?: Array<{ id: string; loadOptions?: (query?: string) => Promise<Array<{ value: string }>> }>
  pagination?: { total: number; totalPages: number }
}
const tableProps: TableProps[] = []
let currentOrganization: { id: string } | null = { id: 'A' }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['ledger.entries.view'], currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: TableProps) => {
    tableProps.push(props)
    return null
  },
}))

import JournalEntriesPage from '../page'

const lastTable = () => tableProps[tableProps.length - 1]
const entry = (id: string, organizationId: string) => ({
  id, sequenceNumber: 1, postedAt: '2026-09-20T10:00:00Z', operationDate: '2026-09-20', documentType: null, documentNumber: null,
  description: `Entry ${id}`, type: 'NORMAL', currencyId: 'pln', referenceType: null, referenceId: null, organizationId,
})

beforeEach(() => {
  tableProps.length = 0
  currentOrganization = { id: 'A' }
  apiCallMock.mockReset()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/journal-entries?')) {
      return { ok: true, status: 200, result: { items: [entry('ea', 'A'), entry('eb', 'B')], total: 2, page: 1, totalPages: 1 } }
    }
    if (url.startsWith('/api/ledger/accounts?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'aa', number: '101-1', description: 'Kasa', organizationId: 'A' },
        { id: 'ab', number: '101-1', description: 'Kasa', organizationId: 'B' },
      ] } }
    }
    if (url.startsWith('/api/ledger/fiscal-periods?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'pa', startDate: '2026-09-01', endDate: '2026-09-30', organizationId: 'A' },
        { id: 'pb', startDate: '2026-09-01', endDate: '2026-09-30', organizationId: 'B' },
      ] } }
    }
    return { ok: false, status: 404, result: null }
  })
})

const filterOptions = async (id: string) => {
  const filter = lastTable().filters?.find((entryFilter) => entryFilter.id === id)
  return (await filter?.loadOptions?.())?.map((option) => option.value)
}

it('lists the entries of the selected organization only and filters by its accounts and periods', async () => {
  renderWithProviders(<JournalEntriesPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['ea']))
  expect(lastTable().pagination).toMatchObject({ total: 1, totalPages: 1 })
  await expect(filterOptions('accountId')).resolves.toEqual(['aa'])
  await expect(filterOptions('periodId')).resolves.toEqual(['pa'])
})

it('lists the entries of every organization under all organizations', async () => {
  currentOrganization = null
  renderWithProviders(<JournalEntriesPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['ea', 'eb']))
  expect(apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/ledger/journal-entries?'))).toEqual(['/api/ledger/journal-entries?page=1&pageSize=50'])
})
