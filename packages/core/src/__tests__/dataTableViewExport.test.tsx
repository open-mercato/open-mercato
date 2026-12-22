/** @jest-environment jsdom */
import * as React from 'react'
import { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { PerspectiveSettings } from '@open-mercato/shared/modules/perspectives/types'
import { CustomerTodosTable } from '../modules/customers/components/CustomerTodosTable'
import RecordsPage from '../modules/entities/backend/entities/user/[entityId]/records/page'

const mockRead = jest.fn()
const mockApiCall = jest.fn()
const mockDefinitions = [
  { key: 'name', label: 'Name', kind: 'text', listVisible: true },
  { key: 'status', label: 'Status', kind: 'text', listVisible: true },
]

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChrome: () => ({ payload: { grantedFeatures: ['entities.records.manage'] } }),
}))

jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockRead(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/customFieldDefs'),
  useCustomFieldDefs: () => ({ data: mockDefinitions }),
}))

function renderSavedView(element: React.ReactElement, tableId: string, settings: PerspectiveSettings) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  queryClient.setQueryData(['feature-check', 'perspectives'], { use: true, roleDefaults: false })
  queryClient.setQueryData(['table-perspectives', tableId], {
    tableId, perspectives: [{ id: 'my-view', name: 'My view', tableId, settings, isDefault: true }],
    defaultPerspectiveId: 'my-view', rolePerspectives: [], manageableRolePerspectives: [], roles: [],
    canApplyToRoles: false,
  })
  renderWithProviders(element, { queryClient, dict: {
    'customers.workPlan.customerTodos.table.column.customer': 'Customer',
    'customers.workPlan.customerTodos.table.column.todo': 'Task',
    'customers.workPlan.customerTodos.table.column.done': 'Done',
    'customers.workPlan.customerTodos.table.column.dueAt': 'Due date',
    'customers.workPlan.customerTodos.table.column.priority': 'Priority',
  } })
}

function selectCsv(scope: 'view' | 'full') {
  fireEvent.click(screen.getByRole('button', { name: 'Export', exact: true }))
  const formats = screen.getAllByRole('button', { name: 'CSV', exact: true })
  fireEvent.click(formats[scope === 'view' ? 0 : 1])
}

async function readDownload(scope: 'view' | 'full') {
  const createObjectURL = jest.fn((_blob: Blob) => 'blob:test-download')
  const previous = URL.createObjectURL
  const previousRevoke = URL.revokeObjectURL
  URL.createObjectURL = createObjectURL
  URL.revokeObjectURL = jest.fn()
  const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  try {
    selectCsv(scope)
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    const reader = new FileReader()
    return await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(createObjectURL.mock.calls[0][0])
    })
  } finally {
    click.mockRestore()
    URL.createObjectURL = previous
    URL.revokeObjectURL = previousRevoke
  }
}

function expectTableHeaders(expected: string[]) {
  const headers = screen.getAllByRole('columnheader')
  expect(headers.map((header) => header.textContent)).toEqual([...expected, 'Actions'])
}

describe('current-view CSV from saved DataTable perspectives', () => {
  beforeEach(() => {
    localStorage.clear()
    mockRead.mockReset()
    mockApiCall.mockReset().mockResolvedValue({ ok: true, status: 200, result: {} })
  })

  it('exports reordered Customer Tasks columns and keeps the full export independent', async () => {
    const task = {
      id: 'task-1', todoTitle: 'Call back', todoIsDone: false,
      todoDueAt: '2026-11-10T09:00:00.000Z', todoPriority: 40,
      customer: { displayName: 'Acme' },
    }
    const followUp = { ...task, id: 'task-2', todoTitle: 'Follow up', todoDueAt: '2026-11-11T09:00:00.000Z', todoPriority: 60 }
    mockRead.mockImplementation(async (path: string) => ({
      items: path.includes('all=true') ? [task, followUp] : [task],
      total: 2, page: 1, pageSize: 50, totalPages: 1,
    }))
    renderSavedView(<CustomerTodosTable />, 'customers.todos.list', {
      columnOrder: ['todoIsDone', 'customer_displayName', 'todoTitle', 'todoPriority', 'todoDueAt'],
      columnVisibility: { todoTitle: false },
    })
    await screen.findByText('Acme')
    await waitFor(() => expectTableHeaders(['Done', 'Customer', 'Priority', 'Due date']))
    expect(screen.queryByText('Call back')).not.toBeInTheDocument()
    expect(await readDownload('view')).toBe('Done,Customer,Priority,Due date\nfalse,Acme,40,2026-11-10T09:00:00.000Z')
    expect(await readDownload('full')).toBe([
      'Customer,Task,Due date,Priority,Done',
      'Acme,Call back,2026-11-10T09:00:00.000Z,40,false',
      'Acme,Follow up,2026-11-11T09:00:00.000Z,60,false',
    ].join('\n'))
  })

  it('exports the re-enabled record ID in perspective order and omits the hidden field', async () => {
    const entityId = 'custom:inventory'
    mockRead.mockResolvedValue({
      items: [{ id: 'record-1', name: 'Hidden name', status: 'Ready' }],
      total: 1, page: 1, pageSize: 50, totalPages: 1,
    })
    renderSavedView(<RecordsPage params={{ entityId }} />, `data-table:entities.user.records.${entityId}`, {
      columnOrder: ['status', 'id', 'name'], columnVisibility: { name: false, id: true },
    })
    await screen.findByText('Ready')
    await waitFor(() => expectTableHeaders(['Status', 'ID']))
    expect(screen.getByRole('cell', { name: 'record-1' })).toBeInTheDocument()
    expect(screen.queryByText('Hidden name')).not.toBeInTheDocument()
    expect(await readDownload('view')).toBe('Status,ID\nReady,record-1')

    const csv = 'ID,Name,Status\nrecord-1,Hidden name,Ready'
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      response: { headers: new Headers(), blob: async () => new Blob([csv], { type: 'text/csv' }) },
    })
    await expect(readDownload('full')).resolves.toBe(csv)
    const [requestUrl, requestInit] = mockApiCall.mock.lastCall ?? []
    expect(requestUrl).toBeInstanceOf(URL)
    expect(requestUrl.pathname).toBe('/api/entities/records')
    expect(Object.fromEntries(requestUrl.searchParams)).toMatchObject({ entityId, format: 'csv', all: 'true', exportScope: 'full' })
    expect(requestInit).toMatchObject({ mode: 'same-origin', redirect: 'manual' })
  })
})
