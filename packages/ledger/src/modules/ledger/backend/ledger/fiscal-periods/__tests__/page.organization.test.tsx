/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

const apiCallMock = jest.fn()
type Column = { accessorKey?: string; cell?: (context: { row: { original: unknown } }) => React.ReactNode }
type TableProps = {
  data: Array<{ id: string }>
  columns: Column[]
  actions?: React.ReactNode
  rowActions?: (row: unknown) => React.ReactElement<{ items: Array<{ id: string }> }>
  pagination?: { total: number }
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
  useBackendChrome: () => ({ payload: { grantedFeatures: ['ledger.periods.view', 'ledger.periods.manage'], currentOrganization } }),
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

import FiscalPeriodsPage from '../page'

const lastTable = () => tableProps[tableProps.length - 1]
const period = (id: string, organizationId: string) => ({
  id, startDate: '2026-01-01', endDate: '2026-01-31', isLocked: false, organizationId, tenantId: 't', createdAt: null, updatedAt: null,
})
const rowActionIds = (row: unknown) => lastTable().rowActions?.(row).props.items.map((item) => item.id)

beforeEach(() => {
  tableProps.length = 0
  currentOrganization = { id: 'A' }
  apiCallMock.mockReset()
  apiCallMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/ledger/fiscal-periods?')) {
      return { ok: true, status: 200, result: { items: [period('pa', 'A'), period('pb', 'B')], total: 2, page: 1, totalPages: 1 } }
    }
    if (url === '/api/directory/organization-switcher') {
      return { ok: true, status: 200, result: { items: [{ id: 'A', name: 'Acme Holding', children: [{ id: 'B', name: 'Acme Retail', children: [] }] }] } }
    }
    return { ok: false, status: 404, result: null }
  })
})

it('lists the periods of the selected organization with their lock actions', async () => {
  renderWithProviders(<FiscalPeriodsPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['pa']))
  expect(lastTable().pagination).toMatchObject({ total: 1 })
  expect(lastTable().columns.map((column) => column.accessorKey)).not.toContain('organizationId')
  expect(rowActionIds(period('pa', 'A'))).toEqual(['lock'])
  expect(lastTable().actions).toBeTruthy()
})

it('lists every period with its organization and no lock action under all organizations', async () => {
  currentOrganization = null
  renderWithProviders(<FiscalPeriodsPage />)
  await waitFor(() => expect(lastTable().data.map((row) => row.id)).toEqual(['pa', 'pb']))
  const organizationColumn = () => lastTable().columns.find((column) => column.accessorKey === 'organizationId')
  await waitFor(() => expect(organizationColumn()?.cell?.({ row: { original: period('pb', 'B') } })).toBe('Acme Retail'))
  expect(rowActionIds(period('pb', 'B'))).toEqual([])
  expect(lastTable().actions).toBeFalsy()
})
