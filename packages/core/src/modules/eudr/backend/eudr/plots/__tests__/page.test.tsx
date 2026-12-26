/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import EudrPlotsPage from '../page'

type PlotRowStub = { id: string; name: string }

let mockGrantedFeatures: string[] = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: mockGrantedFeatures } }),
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string) => key
  return { useT: () => translate, useLocale: () => 'en' }
})
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('@open-mercato/ui/backend/hooks/useUrlSearchState', () => ({ useUrlSearchState: () => ['', jest.fn()] }))
jest.mock('@open-mercato/ui/backend/Page', () => ({ Page: React.Fragment, PageBody: React.Fragment }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ createHref }: { createHref?: string }) => createHref ? <a href={createHref}>Empty action</a> : null,
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string }> }) => (
    <>
      {items.map((item) => <button key={item.id} type="button" data-testid={`action-${item.id}`}>{item.label}</button>)}
    </>
  ),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({ useConfirmDialog: () => ({ ConfirmDialogElement: null }) }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({ useGuardedMutation: () => ({}) }))
jest.mock('../../../../components/PlotImportDialog', () => ({ PlotImportDialog: () => null }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn().mockResolvedValue({ ok: true, result: { items: [], total: 0, totalPages: 1 } }),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, emptyState, rowActions, onRowClick, columns }: {
    actions?: React.ReactNode
    emptyState?: React.ReactNode
    rowActions?: (row: PlotRowStub) => React.ReactNode
    onRowClick?: unknown
    columns: Array<{ cell: (context: { row: { original: PlotRowStub } }) => React.ReactNode }>
  }) => {
    const row: PlotRowStub = { id: 'plot-1', name: 'North field' }
    return (
      <div data-testid="plots-list" data-clickable={Boolean(onRowClick)}>
        {actions}
        {emptyState}
        {columns[1].cell({ row: { original: row } })}
        {rowActions?.(row)}
      </div>
    )
  },
}))

function linkHrefs(): Array<string | null> {
  return screen.queryAllByRole('link').map((link) => link.getAttribute('href'))
}

it('hides import, create, row actions and editor links from a plots viewer', async () => {
  mockGrantedFeatures = ['eudr.plots.view']
  render(<EudrPlotsPage />)
  expect(await screen.findByText('North field')).toBeInTheDocument()
  expect(linkHrefs()).toEqual([])
  expect(screen.queryByRole('button', { name: 'eudr.plots.list.actions.import' })).toBeNull()
  expect(screen.queryByTestId('action-edit')).toBeNull()
  expect(screen.queryByTestId('action-delete')).toBeNull()
  expect(screen.getByTestId('plots-list')).toHaveAttribute('data-clickable', 'false')
})

it('keeps import, create, row actions and editor links for a plots manager', async () => {
  mockGrantedFeatures = ['eudr.plots.*']
  render(<EudrPlotsPage />)
  expect(await screen.findByRole('link', { name: 'North field' })).toHaveAttribute('href', '/backend/eudr/plots/plot-1')
  expect(linkHrefs()).toEqual(expect.arrayContaining(['/backend/eudr/plots/create']))
  expect(screen.getByRole('button', { name: 'eudr.plots.list.actions.import' })).toBeInTheDocument()
  expect(screen.getByTestId('action-edit')).toBeInTheDocument()
  expect(screen.getByTestId('action-delete')).toBeInTheDocument()
  expect(screen.getByTestId('plots-list')).toHaveAttribute('data-clickable', 'true')
})
