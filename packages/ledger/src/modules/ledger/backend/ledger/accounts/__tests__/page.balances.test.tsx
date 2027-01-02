/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type TableProps = {
  columns: Array<{ id?: string; cell?: (context: { row: { original: unknown } }) => React.ReactNode }>
  data: Array<{ id?: string; balance?: unknown; subRows?: Array<{ balance?: unknown }> }>
  filters?: Array<{ id: string; options?: Array<{ value: string }> }>
  expanded?: unknown
  onExpandedChange?: (updater: unknown) => void
}
const tableProps: TableProps[] = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
let grantedFeatures = ['ledger.accounts.view', 'ledger.reports.view']
let currentOrganization: { id: string } | null = { id: 'o' }
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures, currentOrganization } }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: () => null,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: TableProps) => {
    tableProps.push(props)
    return null
  },
}))

import LedgerAccountsPage from '../page'

const page = (items: unknown[]) => ({ ok: true, status: 200, result: { items, total: items.length, page: 1, totalPages: 1 } })

function mockChart(balance: (accountId: string) => { ok: boolean; status: number; result: unknown }) {
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/accounts?')) {
      return page([
        { id: 'a1', number: '101-1', accountTypeId: 't1', description: 'Kasa', organizationId: 'o', tenantId: 't', updatedAt: null },
        { id: 'a2', number: '101-2', accountTypeId: 't1', description: 'Bank', organizationId: 'o', tenantId: 't', updatedAt: null },
        { id: 'c1', number: '201-1', accountTypeId: 't2', description: 'Retail', organizationId: 'child', tenantId: 't', updatedAt: null },
      ])
    }
    if (url.startsWith('/api/ledger/account-types?')) {
      return page([
        { id: 't1', number: '101', name: 'Środki', normalBalance: 'DEBIT', accountGroupId: null, organizationId: 'o' },
        { id: 't2', number: '201', name: 'Rozrachunki', normalBalance: 'DEBIT', accountGroupId: null, organizationId: 'child' },
      ])
    }
    if (url.startsWith('/api/ledger/account-groups?')) return page([])
    const match = /\/api\/ledger\/accounts\/([^/]+)\/balance/.exec(url)
    if (match) return balance(match[1])
    if (url.startsWith('/api/currencies/currencies')) return page([{ id: 'pln', code: 'PLN' }])
    return { ok: false, status: 404, result: null }
  })
}

const lastTable = () => tableProps[tableProps.length - 1]

beforeEach(() => {
  apiCallMock.mockReset()
  tableProps.length = 0
  grantedFeatures = ['ledger.accounts.view', 'ledger.reports.view']
  currentOrganization = { id: 'o' }
})

it('shows the balance column and exact group sums when reports are activated', async () => {
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: id === 'a1' ? '10.5000' : '0.2500', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data[0]?.balance).toBe('10.7500'))
  expect(lastTable().columns.map((column) => column.id)).toContain('balance')
  expect(lastTable().data[0].subRows?.map((row) => row.balance)).toEqual(['10.5000', '0.2500'])
  expect(lastTable().expanded).toEqual({ 'type:t1': true })
  await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/currencies/currencies?id=pln'))
})

it('hides the balance column on 503 reporting_not_activated and stops asking', async () => {
  mockChart(() => ({ ok: false, status: 503, result: { error: 'reporting_not_activated', message: 'not enabled' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().columns.map((column) => column.id)).not.toContain('balance'))
  expect(lastTable().columns.map((column) => column.id)).toEqual(['account', 'accountType', 'normalBalance', 'status', 'edit'])
  const balanceCalls = apiCallMock.mock.calls.filter(([url]) => String(url).includes('/balance'))
  expect(balanceCalls.length).toBeLessThanOrEqual(2)
})

it('shows "unavailable" for an account whose balance cannot be read, without a partial group sum', async () => {
  mockChart((id) => (id === 'a1'
    ? { ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }
    : { ok: false, status: 422, result: { error: 'accounting_policy_unavailable' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data[0]?.subRows?.map((row) => row.balance)).toEqual(['1.0000', null]))
  expect(lastTable().data[0].balance).toBeNull()
  expect(lastTable().columns.map((column) => column.id)).toContain('balance')
})

it('keeps groups expanded through TanStack resets and remembers groups the user collapsed', async () => {
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().expanded).toEqual({ 'type:t1': true }))
  act(() => lastTable().onExpandedChange?.({}))
  expect(lastTable().expanded).toEqual({ 'type:t1': true })
  act(() => lastTable().onExpandedChange?.({ 'type:t1': false }))
  await waitFor(() => expect(lastTable().expanded).toEqual({ 'type:t1': false }))
})

it('sends no balance request and hides the column without ledger.reports.view', async () => {
  grantedFeatures = ['ledger.accounts.view', 'ledger.accounts.manage']
  mockChart(() => ({ ok: true, status: 200, result: { balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data.length).toBe(1))
  expect(lastTable().columns.map((column) => column.id)).not.toContain('balance')
  expect(apiCallMock.mock.calls.filter(([url]) => String(url).includes('/balance'))).toHaveLength(0)
})

const balanceUrls = () => apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/balance'))
const accountIds = () => lastTable().data.flatMap((row) => (row.subRows ?? []).map((sub) => (sub as { id?: string }).id))

it('lists only the selected organization accounts and asks balances for them only, not for a child organization', async () => {
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data[0]?.balance).toBe('2.0000'))
  expect(accountIds()).toEqual(['a1', 'a2'])
  expect(lastTable().data.map((row) => row.id)).toEqual(['type:t1'])
  expect(balanceUrls().some((url) => url.includes('/c1/'))).toBe(false)
})

it('follows the organization switcher to the child organization', async () => {
  currentOrganization = { id: 'child' }
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '3.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data[0]?.balance).toBe('3.0000'))
  expect(accountIds()).toEqual(['c1'])
  expect(balanceUrls().every((url) => url.includes('/c1/'))).toBe(true)
})

it('lists every account without the balance column and sends no balance request under All organizations', async () => {
  currentOrganization = null
  mockChart(() => ({ ok: true, status: 200, result: { balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data.length).toBe(2))
  expect(accountIds()).toEqual(['a1', 'a2', 'c1'])
  expect(lastTable().columns.map((column) => column.id)).not.toContain('balance')
  expect(balanceUrls()).toHaveLength(0)
})

it('keeps account and group names on one line so a narrow screen scrolls the table instead of breaking names', async () => {
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(lastTable().data.length).toBe(1))
  const accountColumn = lastTable().columns.find((column) => column.id === 'account')
  const group = lastTable().data[0]
  const account = group.subRows?.[0]
  const { container: groupCell } = renderWithProviders(<>{accountColumn?.cell?.({ row: { original: group } })}</>)
  const { container: accountCell } = renderWithProviders(<>{accountColumn?.cell?.({ row: { original: account } })}</>)
  expect(groupCell.querySelector('.whitespace-nowrap')?.textContent).toBe('101 Środki')
  expect(accountCell.querySelector('.whitespace-nowrap')?.textContent).toBe('101-1 Kasa')
  const typeColumn = lastTable().columns.find((column) => column.id === 'accountType')
  const { container: typeCell } = renderWithProviders(<>{typeColumn?.cell?.({ row: { original: account } })}</>)
  expect(typeCell.querySelector('.whitespace-nowrap')?.textContent).toBe('101 Środki')
})

const filterOptions = (id: string) => (lastTable().filters ?? []).find((filter) => filter.id === id)?.options?.map((option) => option.value)

function withGroups() {
  const chart = apiCallMock.getMockImplementation()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/account-groups?')) {
      return page([
        { id: 'g1', code: '1', name: 'Aktywa trwałe', organizationId: 'o' },
        { id: 'g2', code: '1', name: 'Aktywa trwałe', organizationId: 'child' },
      ])
    }
    return chart?.(url)
  })
}

it('offers type and group filters of the selected organization only, not of a child organization', async () => {
  mockChart((id) => ({ ok: true, status: 200, result: { accountId: id, asOf: '2026-11-30', balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  withGroups()
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(filterOptions('accountGroupId')).toEqual(['g1']))
  expect(filterOptions('accountTypeId')).toEqual(['t1'])
})

it('offers type and group filters of every organization under all organizations', async () => {
  currentOrganization = null
  mockChart(() => ({ ok: true, status: 200, result: { balance: { amount: '1.0000', currencyCode: 'PLN' }, currencyId: 'pln' } }))
  withGroups()
  renderWithProviders(<LedgerAccountsPage />)
  await waitFor(() => expect(filterOptions('accountGroupId')).toEqual(['g1', 'g2']))
  expect(filterOptions('accountTypeId')).toEqual(['t1', 't2'])
})
