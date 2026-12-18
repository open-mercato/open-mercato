/** @jest-environment jsdom */
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { DataTable } from '../DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

// Mock next/navigation for SSR compatibility of client components
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

type Row = { id: string; name: string }

describe('DataTable SSR render', () => {
  it.each([
    [320, '320px'],
    ['300px', '300px'],
    [undefined, '250px'],
    [0, '250px'],
    [Number.NaN, '250px'],
  ])('renders maxWidth %s as %s on the cell content', (maxWidth, expectedWidth) => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name', meta: { maxWidth } },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable columns={columns} data={[{ id: '1', name: 'Ada' }]} />
          </I18nProvider>
        </QueryClientProvider>,
      )
      const cell = screen.getByRole('cell', { name: 'Ada' })
      expect(cell.querySelector('.text-ellipsis')).toHaveStyle({ maxWidth: expectedWidth })
    } finally {
      queryClient.clear()
    }
  })

  it('keeps section-level title semantics by default and supports an explicit page heading', () => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable columns={columns} data={[]} title="People" />
          </I18nProvider>
        </QueryClientProvider>,
      )

      expect(screen.getByRole('heading', { level: 2, name: 'People' })).toBeInTheDocument()

      rerender(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable columns={columns} data={[]} title="People" titleHeadingLevel={1} embedded />
          </I18nProvider>
        </QueryClientProvider>,
      )

      expect(screen.getByRole('heading', { level: 1, name: 'People' })).toBeInTheDocument()
    } finally {
      queryClient.clear()
    }
  })

  it('hides pagination from the last successful read while displaying a list error', () => {
    const queryClient = new QueryClient()
    const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]
    const renderTable = (error?: string) => (
      <QueryClientProvider client={queryClient}>
        <I18nProvider locale="en" dict={{}}>
          <DataTable
            columns={columns}
            data={[{ id: 'test', name: 'Before refresh' }]}
            pagination={{ page: 1, pageSize: 10, total: 1, totalPages: 1, onPageChange: jest.fn(), cacheStatus: 'hit' }}
            error={error}
          />
        </I18nProvider>
      </QueryClientProvider>
    )
    try {
      const { rerender } = render(renderTable())
      expect(screen.getByLabelText('Cache HIT')).toBeVisible()
      rerender(renderTable('Unable to load list'))
      expect(screen.getByRole('alert')).toHaveTextContent('Unable to load list')
      expect(screen.queryByLabelText('Cache HIT')).toBeNull()
      rerender(renderTable())
      expect(screen.getByLabelText('Cache HIT')).toBeVisible()
    } finally {
      queryClient.clear()
    }
  })

  it('renders built-in FilterBar when search/filters provided', () => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      const html = renderToString(
        React.createElement(
          QueryClientProvider as any,
          { client: queryClient },
          React.createElement(
            I18nProvider as any,
            { locale: 'en', dict: {} },
            React.createElement(DataTable as any, {
              columns,
              data: [],
              title: 'Test',
              searchValue: 'abc',
              onSearchChange: () => {},
              filters: [{ id: 'created_at', label: 'Created', type: 'dateRange' }],
              filterValues: {},
              onFiltersApply: () => {},
            }),
          ),
        )
      )
      expect(html).toContain('Filters')
      expect(html).toContain('Name')
    } finally {
      queryClient.clear()
    }
  })

  it('keeps rows-per-page controls on one line', () => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      const html = renderToString(
        React.createElement(
          QueryClientProvider as any,
          { client: queryClient },
          React.createElement(
            I18nProvider as any,
            { locale: 'en', dict: {} },
            React.createElement(DataTable as any, {
              columns,
              data: [{ id: '1', name: 'Ada' }],
              pagination: {
                page: 1,
                pageSize: 20,
                total: 1,
                totalPages: 1,
                onPageChange: () => {},
                onPageSizeChange: () => {},
                pageSizeOptions: [10, 20, 50],
              },
            }),
          ),
        )
      )
      expect(html).toContain('whitespace-nowrap')
      expect(html).toContain('per page')
    } finally {
      queryClient.clear()
    }
  })

  it('renders no expand toggle when expansion props are absent (back-compat)', () => {
    const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable columns={columns} data={[{ id: '1', name: 'Ada' }]} />
          </I18nProvider>
        </QueryClientProvider>,
      )
      expect(screen.queryByRole('button', { name: /expand row/i })).toBeNull()
      expect(screen.queryByRole('button', { name: /collapse row/i })).toBeNull()
    } finally {
      queryClient.clear()
    }
  })

  it.each([true, false])('retains refetched expansion only for stable row ids (stable: %s)', async (stable) => {
    type TreeRow = { id?: string; name: string; children?: TreeRow[] }
    const columns: ColumnDef<TreeRow>[] = [{ accessorKey: 'name', header: 'Name' }]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    try {
      const table = (childName: string) => (
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable<TreeRow>
              columns={columns}
              data={[{ id: stable ? 'parent' : undefined, name: 'Parent', children: [{ id: 'child', name: childName }] }]}
              getSubRows={(row) => row.children}
              expandable={(row) => Boolean(row.children?.length)}
            />
          </I18nProvider>
        </QueryClientProvider>
      )

      const { rerender } = render(table('Child'))
      await act(async () => {})

      // Child hidden until expanded.
      expect(screen.queryByText('Child')).toBeNull()
      const toggle = screen.getByRole('button', { name: /expand row/i })
      fireEvent.click(toggle)
      expect(screen.getByText('Child')).toBeInTheDocument()
      await act(async () => rerender(table('Updated child')))
      if (stable) {
        expect(screen.getByText('Updated child')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /collapse row/i })).toBeInTheDocument()
      } else {
        expect(screen.queryByText('Updated child')).toBeNull()
        expect(screen.getByRole('button', { name: /expand row/i })).toBeInTheDocument()
      }
    } finally {
      queryClient.clear()
    }
  })

  it.each([false, true])('keeps expansion independent when a positional key collides with an explicit row ID (controlled: %s)', async (controlled) => {
    type TreeRow = { id?: string; name: string; children?: TreeRow[] }
    const columns: ColumnDef<TreeRow>[] = [{ accessorKey: 'name', header: 'Name' }]
    const client = new QueryClient()
    function MixedTree({ version }: { version: number }) {
      const [expanded, setExpanded] = React.useState<import('@tanstack/react-table').ExpandedState>({ 'parent.0': true })
      const data = React.useMemo(() => [
        {
          id: 'parent',
          name: 'Parent',
          children: [{ name: 'Positional parent', children: [{ name: `Positional child ${version}` }] }],
        },
        { id: 'parent.0', name: 'Stable parent', children: [{ name: `Stable child ${version}` }] },
      ], [version])
      return (
        <QueryClientProvider client={client}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable<TreeRow>
              columns={columns}
              data={data}
              getSubRows={(row) => row.children}
              {...(controlled ? { expanded, onExpandedChange: setExpanded } : {})}
            />
          </I18nProvider>
        </QueryClientProvider>
      )
    }
    try {
      const { rerender } = render(<MixedTree version={1} />)
      const expandRow = (name: string) => {
        fireEvent.click(within(screen.getByRole('row', { name })).getByRole('button', { name: /expand row/i }))
      }
      if (!controlled) expandRow('Stable parent')
      expandRow('Parent')
      expect(screen.getByText('Stable child 1')).toBeVisible()
      expect(screen.queryByText('Positional child 1')).toBeNull()
      expandRow('Positional parent')
      expect(screen.getByText('Stable child 1')).toBeVisible()
      expect(screen.getByText('Positional child 1')).toBeVisible()
      rerender(<MixedTree version={2} />)
      await act(async () => { await Promise.resolve() })
      expect(screen.getByText('Stable child 2')).toBeVisible()
      expect(screen.queryByText('Positional child 2')).toBeNull()
    } finally {
      client.clear()
    }
  })

  it('uses controlled expanded state and reports changes for lazy loading', () => {
    type TreeRow = { id: string; name: string; children?: TreeRow[] }
    const columns: ColumnDef<TreeRow>[] = [{ accessorKey: 'name', header: 'Name' }]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    const onExpandedChange = jest.fn()
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable<TreeRow>
              columns={columns}
              data={[{ id: 'parent', name: 'Parent' }]}
              getSubRows={(row) => row.children}
              expandable={() => true}
              expanded={{}}
              onExpandedChange={onExpandedChange}
            />
          </I18nProvider>
        </QueryClientProvider>,
      )
      // A row with no loaded children still shows a toggle (lazy-load affordance).
      fireEvent.click(screen.getByRole('button', { name: /expand row/i }))
      expect(onExpandedChange).toHaveBeenCalled()
    } finally {
      queryClient.clear()
    }
  })

  it('keeps provided row order in manual sorting mode and reports sorting changes', () => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    const onSortingChange = jest.fn()
    try {
      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable
              columns={columns}
              data={[
                { id: '2', name: 'Zed' },
                { id: '1', name: 'Ada' },
              ]}
              sortable
              manualSorting
              sorting={[]}
              onSortingChange={onSortingChange}
            />
          </I18nProvider>
        </QueryClientProvider>,
      )

      const beforeText = container.textContent ?? ''
      expect(beforeText.indexOf('Zed')).toBeGreaterThanOrEqual(0)
      expect(beforeText.indexOf('Zed')).toBeLessThan(beforeText.indexOf('Ada'))

      fireEvent.click(screen.getByRole('button', { name: /name/i }))

      expect(onSortingChange).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: 'name' })]),
      )
      const afterText = container.textContent ?? ''
      expect(afterText.indexOf('Zed')).toBeLessThan(afterText.indexOf('Ada'))
    } finally {
      queryClient.clear()
    }
  })

  it('forwards the click event to onRowClick, and skips it when clicking the actions cell', () => {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'name', header: 'Name' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    let capturedRowTagName: string | null = null
    const onRowClick = jest.fn((_row: Row, event: React.MouseEvent<HTMLTableRowElement>) => {
      capturedRowTagName = event.currentTarget.tagName
    })
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider locale="en" dict={{}}>
            <DataTable
              columns={columns}
              data={[{ id: '1', name: 'Ada' }]}
              onRowClick={onRowClick}
              rowActions={() => <button type="button">Edit</button>}
            />
          </I18nProvider>
        </QueryClientProvider>,
      )

      fireEvent.click(screen.getByText('Ada'))
      expect(onRowClick).toHaveBeenCalledTimes(1)
      const [row, event] = onRowClick.mock.calls[0]
      expect(row).toEqual({ id: '1', name: 'Ada' })
      expect(event.type).toBe('click')
      expect(capturedRowTagName).toBe('TR')

      fireEvent.click(screen.getByText('Edit'))
      expect(onRowClick).toHaveBeenCalledTimes(1)
    } finally {
      queryClient.clear()
    }
  })
})
