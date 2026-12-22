/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type DataTableExportConfig, type DataTableExportFormat, type DataTableExportView } from '../DataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

const data = [
  { id: 'b', customer: { name: 'Bea' }, task: 'Call', secret: 'Private' },
  { id: 'a', customer: { name: 'Ann' }, task: 'Visit', secret: 'Private' },
]
const columns: ColumnDef<(typeof data)[number]>[] = [
  { accessorKey: 'task', header: 'Task' },
  { accessorKey: 'customer.name', header: 'Customer' },
  { id: 'code', accessorFn: (row) => row.id.toUpperCase(), header: 'Code', meta: { hidden: true } },
  { accessorKey: 'secret', header: 'Confidential', meta: { exportable: false } },
  { id: 'tools', header: 'Tools', cell: () => 'Open' },
]
const perspective = {
  tableId: 'test-export-current-view',
  initialState: { initialSettings: {
    columnVisibility: { task: false, code: true },
    columnOrder: ['code', 'customer_name', 'task', 'secret', 'tools'],
    sorting: [{ id: 'customer_name', desc: false }],
  } },
}

function mountTable(exporter: DataTableExportConfig, isLoading = false, tableColumns = columns) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  queryClient.setQueryData(['feature-check', 'perspectives'], { use: false, roleDefaults: false })
  return render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable columns={tableColumns} data={data} perspective={perspective} exporter={exporter} sortable isLoading={isLoading} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

async function chooseFormat(format = 'CSV') {
  const trigger = screen.getByRole('button', { name: 'Export' })
  fireEvent.click(trigger)
  fireEvent.click(within(screen.getByRole('menu')).getByRole('button', { name: format }))
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  await waitFor(() => expect(trigger).toBeEnabled())
}

it('exports accessor values and IDs from the ordered rows and visible columns of the saved perspective', async () => {
  const downloads: Blob[] = []
  const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const previousCreate = URL.createObjectURL
  const previousRevoke = URL.revokeObjectURL
  URL.createObjectURL = (blob: Blob | MediaSource) => {
    if (blob instanceof Blob) downloads.push(blob)
    return 'blob:view'
  }
  URL.revokeObjectURL = jest.fn()
  const prepare = jest.fn((_format: DataTableExportFormat, view?: DataTableExportView) => {
    if (!view) return null
    return { columns: view.columns, rows: view.rows.map((row) => ({ ...row, code: `#${row.code}` })) }
  })
  try {
    mountTable({ view: { formats: ['csv'], prepare } })
    const table = screen.getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Code', 'Customer', 'Confidential', 'Tools'])
    expect(within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[1].textContent)).toEqual(['Ann', 'Bea'])
    await chooseFormat()
    expect(prepare).toHaveBeenCalledWith('csv', {
      columns: [{ field: 'code', header: 'Code' }, { field: 'customer.name', header: 'Customer' }],
      rows: [{ code: 'A', 'customer.name': 'Ann' }, { code: 'B', 'customer.name': 'Bea' }],
      rowIds: ['a', 'b'],
    })
    expect(downloads).toHaveLength(1)
    const csv = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(downloads[0])
    })
    expect(csv.trim().split(/\r?\n/)).toEqual(['Code,Customer', '#A,Ann', '#B,Bea'])
  } finally {
    click.mockRestore()
    URL.createObjectURL = previousCreate
    URL.revokeObjectURL = previousRevoke
  }
})

it('supplies no stale rows while the table displays its loading state', async () => {
  const prepare = jest.fn(() => null)
  mountTable({ view: { prepare } }, true)
  await chooseFormat()
  expect(prepare).toHaveBeenCalledWith('csv', expect.objectContaining({ rowIds: [], rows: [] }))
})

it('supports one-argument view exporters and calls full and custom exporters with only the format', async () => {
  const legacyFormats: string[] = []
  const full = jest.fn(() => null)
  const custom = jest.fn(() => null)
  mountTable({
    view: { formats: ['csv'], prepare: (format) => { legacyFormats.push(format); return null } },
    full: { formats: ['json'], prepare: full },
    sections: [{ formats: ['xml'], prepare: custom }],
  })
  await chooseFormat()
  await chooseFormat('JSON')
  await chooseFormat('XML')
  expect(legacyFormats).toEqual(['csv'])
  expect(full).toHaveBeenCalledWith('json')
  expect(custom).toHaveBeenCalledWith('xml')
})

it('supplies the current view to explicit URL builders and preserves the legacy top-level URL call', async () => {
  const open = jest.spyOn(window, 'open').mockImplementation(() => null)
  const viewUrl = jest.fn((_format: DataTableExportFormat, view?: DataTableExportView) => '/view?ids=' + view?.rowIds.join(','))
  const legacyUrl = jest.fn(() => '/legacy')
  try {
    const table = mountTable({ view: { getUrl: viewUrl } })
    await chooseFormat()
    expect(open).toHaveBeenCalledWith('/view?ids=a,b', '_blank', 'noopener,noreferrer')
    table.unmount()
    mountTable({ getUrl: legacyUrl })
    await chooseFormat()
    expect(legacyUrl).toHaveBeenCalledWith('csv')
    expect(open).toHaveBeenCalledWith('/legacy', '_blank', 'noopener,noreferrer')
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    open.mockRestore()
  }
})

const fullExportHref = '/api/customers/companies?exportScope=full&all=true&format=csv'

function interceptFullExport(respond: () => Promise<Response>) {
  const browser = window as Window & { __omOriginalFetch?: typeof fetch }
  const previousFetch = browser.__omOriginalFetch
  const fetchMock = jest.fn(async (input: RequestInfo | URL) => (
    String(input).endsWith(fullExportHref) ? respond() : new Response('{}')
  ))
  browser.__omOriginalFetch = fetchMock
  return {
    fetchMock,
    restore: () => { browser.__omOriginalFetch = previousFetch },
  }
}

it.each([
  [422, 'EXPORT_SORT_ROW_CAP_EXCEEDED', 'Too many rows to export with this sort. Narrow your filters or sort by a non-encrypted column, such as ID.'],
  [422, 'OTHER_FAILURE', 'Could not export the data. Please try again.'],
  [500, 'EXPORT_SORT_ROW_CAP_EXCEEDED', 'Could not export the data. Please try again.'],
])('reports CRUD export failure (%s, %s) in the current page', async (status, code, message) => {
  const request = interceptFullExport(async () => (
    new Response(JSON.stringify({ code }), { status, headers: { 'content-type': 'application/json' } })
  ))
  const open = jest.spyOn(window, 'open').mockImplementation(() => null)
  const listener = jest.fn()
  window.addEventListener('flash', listener)
  try {
    mountTable({ full: { getUrl: () => fullExportHref } })
    await chooseFormat()
    expect(request.fetchMock).toHaveBeenCalledWith(new URL(fullExportHref, window.location.href), expect.anything())
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ detail: { message, type: 'error' } }))
    expect(open).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('flash', listener)
    open.mockRestore()
    request.restore()
  }
})

it('keeps formatted custom URLs on the navigation path', async () => {
  const href = '/api/custom-file?format=csv'
  const request = interceptFullExport(async () => new Response('{}'))
  const open = jest.spyOn(window, 'open').mockImplementation(() => null)
  try {
    mountTable({ full: { getUrl: () => href } })
    await chooseFormat()
    expect(request.fetchMock.mock.calls.some(([input]) => String(input).endsWith(href))).toBe(false)
    expect(open).toHaveBeenCalledWith(href, '_blank', 'noopener,noreferrer')
  } finally {
    open.mockRestore()
    request.restore()
  }
})

it('guards the full export until it completes and navigates to redirected downloads', async () => {
  let finishRequest: (response: Response) => void = () => undefined
  const pendingResponse = new Promise<Response>((resolve) => { finishRequest = resolve })
  const request = interceptFullExport(() => pendingResponse)
  const open = jest.spyOn(window, 'open').mockImplementation(() => null)
  try {
    mountTable({ full: { getUrl: () => fullExportHref } })
    const trigger = screen.getByRole('button', { name: 'Export' })
    fireEvent.click(trigger)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('button', { name: 'CSV' }))
    expect(trigger).toBeDisabled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(request.fetchMock).toHaveBeenCalledWith(
      new URL(fullExportHref, window.location.href),
      expect.objectContaining({ mode: 'same-origin', redirect: 'manual' }),
    )

    const redirect = new Response('', { status: 302 })
    Object.defineProperty(redirect, 'type', { value: 'opaqueredirect' })
    finishRequest(redirect)
    await waitFor(() => expect(trigger).toBeEnabled())
    expect(open).toHaveBeenCalledWith(fullExportHref, '_blank', 'noopener,noreferrer')
  } finally {
    open.mockRestore()
    request.restore()
  }
})

it('keeps distinct values when an explicit ID matches another visible column’s nested accessor key', async () => {
  const prepare = jest.fn(() => null)
  const uppercase = jest.fn((row: (typeof data)[number]) => row.customer.name.toUpperCase())
  mountTable({ view: { prepare } }, false, [
    { accessorKey: 'customer.name', header: 'Customer' },
    { id: 'customer.name', accessorFn: uppercase, header: 'Uppercase' },
  ])
  expect(uppercase).toHaveBeenCalledTimes(2)
  await chooseFormat()
  expect(prepare).toHaveBeenCalledWith('csv', {
    columns: [{ field: 'customer_name', header: 'Customer' }, { field: 'customer.name', header: 'Uppercase' }],
    rows: [{ customer_name: 'Ann', 'customer.name': 'ANN' }, { customer_name: 'Bea', 'customer.name': 'BEA' }],
    rowIds: ['a', 'b'],
  })
  expect(uppercase).toHaveBeenCalledTimes(2)
})
