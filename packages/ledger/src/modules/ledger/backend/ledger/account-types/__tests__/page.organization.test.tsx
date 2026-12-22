/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type TableProps = {
  data: Array<{ id: string }>
  filters?: Array<{ id: string; options?: Array<{ value: string }> }>
  pagination?: { total: number; totalPages: number }
}
const tableProps: TableProps[] = []
let currentOrganization: { id: string } | null = { id: 'A' }

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['ledger.accounts.view'], currentOrganization } }),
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

import LedgerAccountTypesPage from '../page'

const lastTable = () => tableProps[tableProps.length - 1]

beforeEach(() => {
  tableProps.length = 0
  currentOrganization = { id: 'A' }
  apiCallMock.mockReset()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/account-types?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'ta', number: '101', name: 'Kasa', normalBalance: 'DEBIT', accountGroupId: 'ga', organizationId: 'A', tenantId: 't', createdAt: null, updatedAt: null },
        { id: 'tb', number: '101', name: 'Kasa', normalBalance: 'DEBIT', accountGroupId: 'gb', organizationId: 'B', tenantId: 't', createdAt: null, updatedAt: null },
      ], total: 2, page: 1, totalPages: 1 } }
    }
    if (url.startsWith('/api/ledger/account-groups?')) {
      return { ok: true, status: 200, result: { items: [
        { id: 'ga', code: '1', name: 'Aktywa trwałe', organizationId: 'A' },
        { id: 'gb', code: '1', name: 'Aktywa trwałe', organizationId: 'B' },
      ] } }
    }
    return { ok: false, status: 404, result: null }
  })
})

const groupFilter = () => lastTable().filters?.find((filter) => filter.id === 'accountGroupId')?.options?.map((option) => option.value)

it('lists the account types and groups of the selected organization only', async () => {
  renderWithProviders(<LedgerAccountTypesPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['ta']))
  expect(lastTable().pagination).toMatchObject({ total: 1, totalPages: 1 })
  await waitFor(() => expect(groupFilter()).toEqual(['', 'ga']))
})

it('lists the account types of every organization under all organizations', async () => {
  currentOrganization = null
  renderWithProviders(<LedgerAccountTypesPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['ta', 'tb']))
  expect(lastTable().pagination).toMatchObject({ total: 2 })
  expect(apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api/ledger/account-types?'))).toEqual(['/api/ledger/account-types?page=1&pageSize=50'])
})
