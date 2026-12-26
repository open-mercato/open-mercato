/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type TableProps = {
  data: Array<{ id: string }>
  filters?: Array<{ id: string; loadOptions?: (query?: string) => Promise<Array<{ value: string }>> }>
  pagination?: { total: number; totalPages: number }
  actions?: React.ReactNode
}
const tableProps: TableProps[] = []
let currentOrganization: { id: string } | null = { id: 'A' }
let grantedFeatures: string[] = ['ledger.entries.view']

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures, currentOrganization } }),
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

beforeEach(() => {
  tableProps.length = 0
  grantedFeatures = ['ledger.entries.view']
  apiCallMock.mockReset()
  apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { items: [], total: 0, page: 1, totalPages: 1 } })
})

describe('journal entries list: New journal entry', () => {
  it('is hidden without ledger.entries.post', async () => {
    renderWithProviders(<JournalEntriesPage />)
    await waitFor(() => expect(tableProps.length).toBeGreaterThan(0))
    expect(lastTable().actions ?? null).toBeNull()
  })

  it('is hidden with ledger.entries.post but without ledger.accounts.view, since no account could be chosen', async () => {
    grantedFeatures = ['ledger.entries.view', 'ledger.entries.post']
    renderWithProviders(<JournalEntriesPage />)
    await waitFor(() => expect(tableProps.length).toBeGreaterThan(0))
    expect(lastTable().actions ?? null).toBeNull()
  })

  it('links to the manual entry form with ledger.entries.post and ledger.accounts.view', async () => {
    grantedFeatures = ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view']
    renderWithProviders(<JournalEntriesPage />)
    await waitFor(() => expect(tableProps.length).toBeGreaterThan(0))
    const { container } = render(<>{lastTable().actions}</>)
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/backend/ledger/journal-entries/create')
  })

  it('accepts the wildcard grant', async () => {
    grantedFeatures = ['ledger.*']
    renderWithProviders(<JournalEntriesPage />)
    await waitFor(() => expect(tableProps.length).toBeGreaterThan(0))
    expect(lastTable().actions).toBeTruthy()
  })
})
