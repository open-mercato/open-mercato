/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import RulesListPage from '../rules/page'
import RuleSetsListPage from '../sets/page'

const mockPolicy = jest.fn()
const mockMutate = jest.fn()
let mockRecords: Array<Record<string, unknown>> = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: () => mockPolicy(),
}))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: () => ({ data: { items: mockRecords, total: mockRecords.length, totalPages: 1 }, isLoading: false }),
}))
jest.mock('../../components/useRuleListMutation', () => ({ useRuleListMutation: () => mockMutate }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, columns, emptyState }: {
    actions?: React.ReactNode
    emptyState?: React.ReactNode
    columns: Array<{ id: string; cell?: (ctx: { row: { original: Record<string, unknown> } }) => React.ReactNode }>
  }) => <div>{actions}{mockRecords.length ? mockRecords.map(record => <div key={String(record.id)}>
    {columns.filter(column => column.id === 'actions' || column.id === 'enabled').map(column =>
      <div key={column.id}>{column.cell?.({ row: { original: record } })}</div>)}
  </div>) : emptyState}</div>,
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; href?: string; onSelect?: () => void }> }) =>
    <div>{items.map(item => item.href ? <a key={item.id} href={item.href}>{item.label}</a>
      : <button key={item.id} onClick={item.onSelect}>{item.label}</button>)}</div>,
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockPolicy.mockReturnValue({ state: 'ready', features: ['business_rules.view'] })
  mockRecords = [{
    id: 'record-1', ruleName: 'Fixture rule', setName: 'Fixture set', enabled: false,
    updatedAt: '2026-12-01T12:00:00Z',
  }]
})

it.each([
  ['rules', RulesListPage], ['sets', RuleSetsListPage],
] as const)('keeps %s mutations unavailable to viewers, including the empty state', (kind, Component) => {
  const page = renderWithProviders(<Component />)
  expect(screen.queryByRole('link', { name: 'common.edit' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'common.delete' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'common.enable' })).toBeNull()
  const toggle = screen.getByRole('button', { name: 'common.no' })
  expect(toggle).toBeDisabled()
  fireEvent.click(toggle)
  expect(mockMutate).not.toHaveBeenCalled()
  page.unmount()
  mockRecords = []
  renderWithProviders(<Component />)
  expect(document.querySelector(`a[href="/backend/${kind}/create"]`)).toBeNull()
})

it.each([
  ['rules', RulesListPage], ['sets', RuleSetsListPage],
] as const)('allows wildcard managers to create and change %s', (kind, Component) => {
  mockPolicy.mockReturnValue({ state: 'ready', features: ['business_rules.*'] })
  renderWithProviders(<Component />)
  expect(document.querySelector(`a[href="/backend/${kind}/create"]`)).not.toBeNull()
  expect(screen.getByRole('link', { name: 'common.edit' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'common.no' }))
  expect(mockMutate).toHaveBeenCalledWith(mockRecords[0], { action: 'setEnabled', enabled: true })
})
