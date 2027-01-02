/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../DataTable'
import { APP_EVENT_DOM_NAME } from '../injection/useAppEvent'
import { registerComponentOverrides } from '@open-mercato/shared/modules/widgets/component-registry'

const mockRouterRefresh = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: mockRouterRefresh }),
}))

const useInjectionDataWidgetsMock = jest.fn()
const flashMock = jest.fn()
jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: (spotId: string) => useInjectionDataWidgetsMock(spotId),
}))
// InjectionSpot/useInjectionSpotEvents (rendered whenever injectionSpotId is
// set) load spot widgets through the real async registry loader; unmocked it
// resolves at an arbitrary point of the test run, racing waitFor() flushes
// and firing setState outside act().
jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: jest.fn(async () => []),
  loadInjectionDataWidgetsForSpot: jest.fn(async () => []),
}))
jest.mock('../FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))
jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn().mockResolvedValue(true),
    ConfirmDialogElement: null,
  }),
}))

type Row = { id: string; name: string }

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function renderTable(elementProps: Record<string, unknown>, dict: Record<string, string> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const renderElement = (props: Record<string, unknown>) => React.createElement(
    QueryClientProvider as any,
    { client: queryClient },
    React.createElement(
      I18nProvider as any,
      { locale: 'en', dict },
      React.createElement(DataTable as any, props),
    ),
  )
  const view = render(
    renderElement(elementProps),
  )
  return {
    ...view,
    rerenderTable: (nextProps: Record<string, unknown>) => view.rerender(renderElement(nextProps)),
    cleanupQueryClient: () => queryClient.clear(),
  }
}

describe('DataTable extensions', () => {
  beforeEach(() => {
    registerComponentOverrides([])
    ;(globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserverMock }).ResizeObserver = ResizeObserverMock
    useInjectionDataWidgetsMock.mockImplementation(() => ({ widgets: [], isLoading: false, error: null }))
    flashMock.mockReset()
    mockRouterRefresh.mockReset()
  })

  afterEach(() => {
    registerComponentOverrides([])
  })

  it.each(['parent', 'injected'])('waits for all initial columns when %s columns finish first', (firstReady) => {
    let columnsLoading = true
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => ({
      widgets: spotId.endsWith(':columns') && !columnsLoading
        ? [{ metadata: { id: 'test.delayed-column' }, columns: [{ id: 'gateway_status', header: 'Gateway status', accessorKey: 'name' }] }]
        : [],
      isLoading: spotId.endsWith(':columns') && columnsLoading,
      error: null,
    }))
    const props = {
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      extensionTableId: 'tests.delayed-columns',
      isLoading: true,
    }
    const view = renderTable(props)
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0)
    expect(screen.getByText('Loading data...')).toBeInTheDocument()

    columnsLoading = firstReady === 'parent'
    view.rerenderTable({ ...props, isLoading: firstReady !== 'parent' })
    expect(screen.queryAllByRole('columnheader')).toHaveLength(0)

    columnsLoading = false
    view.rerenderTable({
      ...props,
      isLoading: false,
      columns: [...props.columns, { accessorKey: 'cf_role', header: 'Buying role' }],
    })
    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Name', 'Buying role', 'Gateway status'])

    columnsLoading = true
    view.rerenderTable({ ...props, isLoading: true })
    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    view.cleanupQueryClient()
  })

  it('does not wait for disabled column injection on a table without an extension ID', () => {
    useInjectionDataWidgetsMock.mockImplementation(() => ({ widgets: [], isLoading: true, error: null }))
    const view = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
    })

    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    view.cleanupQueryClient()
  })

  it('translates an injected column header from headerKey and keeps header as the key for older widgets', () => {
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => ({
      widgets: spotId.endsWith(':columns')
        ? [{
            metadata: { id: 'test.header-columns' },
            columns: [
              { id: 'stock', headerKey: 'tests.columns.stock', header: 'Stock', accessorKey: 'name' },
              { id: 'stock_fallback', headerKey: 'tests.columns.missing', header: 'Reserved', accessorKey: 'name' },
              { id: 'legacy', header: 'tests.columns.legacy', accessorKey: 'name' },
            ],
          }]
        : [],
      isLoading: false,
      error: null,
    }))
    const view = renderTable(
      {
        columns: [{ accessorKey: 'name', header: 'Name' }],
        data: [{ id: 'r1', name: 'Alice' }],
        extensionTableId: 'tests.header-columns',
      },
      { 'tests.columns.stock': 'Stan magazynowy', 'tests.columns.legacy': 'Kolumna' },
    )

    expect(screen.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Name',
      'Stan magazynowy',
      'Reserved',
      'Kolumna',
    ])
    view.cleanupQueryClient()
  })

  it('shows the table when column injection finishes with an error', () => {
    useInjectionDataWidgetsMock.mockImplementation(() => ({ widgets: [], isLoading: false, error: 'Load failed' }))
    const view = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      extensionTableId: 'tests.failed-columns',
    })

    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument()
    view.cleanupQueryClient()
  })

  // With no widgets registered, the header/footer injection spots render
  // nothing; their wrappers must collapse instead of leaving an empty gap
  // under the filter bar and an empty bordered strip above the pagination.
  it.each([false, true])('collapses empty header and footer injection spot wrappers (embedded: %s)', async (embedded) => {
    const view = renderTable({
      title: 'People',
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      extensionTableId: 'tests.empty-slots',
      embedded,
    })

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument())
    const slotWrappers = Array.from(view.container.querySelectorAll('div.empty\\:hidden'))
    expect(slotWrappers).toHaveLength(2)
    slotWrappers.forEach((wrapper) => expect(wrapper).toBeEmptyDOMElement())

    const widget = document.createElement('div')
    widget.textContent = 'Injected footer widget'
    slotWrappers[1].appendChild(widget)
    expect(slotWrappers[1]).not.toBeEmptyDOMElement()
    view.cleanupQueryClient()
  })

  it('executes transforms and wrappers at the derived DataTable handle', () => {
    registerComponentOverrides([
      {
        target: { componentId: 'data-table:catalog.products.list' },
        priority: 10,
        propsTransform: (props: Record<string, unknown>) => ({ ...props, title: 'Transformed title' }),
      },
      {
        target: { componentId: 'data-table:catalog.products.list' },
        priority: 20,
        wrapper: (Original: React.ComponentType<Record<string, unknown>>) => function Wrapped(props) {
          return <section data-testid="registered-table-wrapper"><Original {...props} /></section>
        },
      },
    ])
    renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Product' }],
      extensionTableId: 'catalog.products.list',
    })
    expect(screen.getByTestId('registered-table-wrapper')).toBeInTheDocument()
    expect(screen.getByText('Transformed title')).toBeInTheDocument()
  })

  it('renders injected columns from data-table extension surface', () => {
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:customers.people:columns') {
        return {
          widgets: [
            {
              metadata: { id: 'test.columns' },
              columns: [
                {
                  id: 'ext_col',
                  header: 'Injected',
                  accessorKey: 'name',
                  sortable: false,
                },
              ],
            },
          ],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    const html = renderToString(
      React.createElement(
        QueryClientProvider as any,
        { client: queryClient },
        React.createElement(
          I18nProvider as any,
          { locale: 'en', dict: {} },
          React.createElement(DataTable as any, {
            columns,
            data: [{ id: 'r1', name: 'Alice' }],
            injectionSpotId: 'data-table:customers.people',
          }),
        ),
      ),
    )

    expect(html).toContain('Injected')
    queryClient.clear()
  })

  it('renders injected bulk action button when bulk extension exists', () => {
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:customers.people:bulk-actions') {
        return {
          widgets: [
            {
              metadata: { id: 'test.bulk-actions' },
              bulkActions: [
                {
                  id: 'bulk-normal',
                  label: 'Set normal',
                  onExecute: async () => ({ ok: true }),
                },
              ],
            },
          ],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    const html = renderToString(
      React.createElement(
        QueryClientProvider as any,
        { client: queryClient },
        React.createElement(
          I18nProvider as any,
          { locale: 'en', dict: {} },
          React.createElement(DataTable as any, {
            columns,
            data: [{ id: 'r1', name: 'Alice' }],
            injectionSpotId: 'data-table:customers.people',
          }),
        ),
      ),
    )

    expect(html).toContain('Set normal')
    expect(html).toContain('Select all rows')
    queryClient.clear()
  })

  it('allows filter-scope bulk actions without selected rows and forwards injection context', async () => {
    const onExecute = jest.fn(async () => ({ ok: true }))
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:customers.people:bulk-actions') {
        return {
          widgets: [
            {
              metadata: { id: 'test.bulk-actions' },
              bulkActions: [
                {
                  id: 'bulk-delete-filtered',
                  label: 'Delete all filtered',
                  requiresSelection: false,
                  onExecute,
                },
              ],
            },
          ],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]
    const rendered = renderTable({
      columns,
      data: [{ id: 'r1', name: 'Alice' }],
      injectionSpotId: 'data-table:customers.people',
      injectionContext: { search: 'alice', filters: { isActive: true } },
    })

    try {
      const button = screen.getByRole('button', { name: 'Delete all filtered' })
      expect(button).toBeEnabled()

      fireEvent.click(button)

      await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1))
      expect(onExecute).toHaveBeenCalledWith(
        [],
        expect.objectContaining({
          tableId: 'customers.people',
          injectionContext: { search: 'alice', filters: { isActive: true } },
          confirm: expect.any(Function),
          translate: expect.any(Function),
        }),
      )
      expect(flashMock).toHaveBeenCalledWith('Bulk action completed.', 'success')
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('acknowledges bulk action progress jobs without local polling', async () => {
    const onExecute = jest.fn(async () => ({ ok: true, progressJobId: 'job-1' }))

    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:customers.people:bulk-actions') {
        return {
          widgets: [
            {
              metadata: { id: 'test.bulk-actions' },
              bulkActions: [
                {
                  id: 'bulk-delete-filtered',
                  label: 'Delete all filtered',
                  requiresSelection: false,
                  onExecute,
                },
              ],
            },
          ],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      injectionSpotId: 'data-table:customers.people',
    })

    try {
      const button = screen.getByRole('button', { name: 'Delete all filtered' })
      fireEvent.click(button)

      await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1))
      expect(flashMock).toHaveBeenCalledWith('Bulk action started. Track progress in the top bar.', 'success')
      expect(screen.queryByText('1 / 2')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Delete all filtered' })).toBeEnabled()
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('refreshes the table when a tracked bulk action progress job completes', async () => {
    const onExecute = jest.fn(async () => ({ ok: true, progressJobId: 'job-1' }))
    const refreshButtonMock = jest.fn()

    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => {
      if (spotId === 'data-table:customers.people:bulk-actions') {
        return {
          widgets: [
            {
              metadata: { id: 'test.bulk-actions' },
              bulkActions: [
                {
                  id: 'bulk-delete-filtered',
                  label: 'Delete all filtered',
                  requiresSelection: false,
                  onExecute,
                },
              ],
            },
          ],
          isLoading: false,
          error: null,
        }
      }
      return { widgets: [], isLoading: false, error: null }
    })

    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      injectionSpotId: 'data-table:customers.people',
      refreshButton: { label: 'Refresh', onRefresh: refreshButtonMock },
    })

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Delete all filtered' }))

      // onExecute being CALLED is not enough — job-1 is registered as tracked
      // in the click handler's continuation after `await onExecute()`. The
      // "started" flash is the observable proof that continuation ran; without
      // it the completion event below can race the registration and be ignored.
      await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith(expect.any(String), 'success'))
      refreshButtonMock.mockClear()
      mockRouterRefresh.mockClear()

      act(() => {
        window.dispatchEvent(new CustomEvent(APP_EVENT_DOM_NAME, {
          detail: {
            id: 'progress.job.completed',
            payload: { jobId: 'job-1' },
            timestamp: Date.now(),
            organizationId: 'org-1',
          },
        }))
      })

      await waitFor(() => expect(refreshButtonMock).toHaveBeenCalledTimes(1))
      expect(mockRouterRefresh).not.toHaveBeenCalled()
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('keeps count, native rows, and widget IDs aligned across page, filter, order, and refresh changes', async () => {
    const native = jest.fn(() => false)
    const extension = jest.fn(async () => ({ ok: false }))
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => ({
      widgets: spotId.endsWith(':bulk-actions') ? [{
        metadata: { id: 'test.selection' },
        bulkActions: [{ id: 'inspect', label: 'Inspect extension', requiresSelection: false, onExecute: extension }],
      }] : [],
      isLoading: false,
      error: null,
    }))
    const alice = { id: 'a', name: 'Alice' }
    const bob = { id: 'b', name: 'Bob' }
    const clara = { id: 'c', name: 'Clara' }
    const props = {
      columns: [{ accessorKey: 'name', header: 'Name' }],
      extensionTableId: 'tests.selection',
      injectionContext: { search: '' },
      bulkActions: [{ id: 'native', label: 'Inspect native', onExecute: native }],
      pagination: { page: 1, pageSize: 2, total: 3, totalPages: 2, onPageChange: jest.fn() },
    }
    const view = renderTable({ ...props, data: [alice] })
    const showRows = (page: number, data: Row[]) => view.rerenderTable({
      ...props, pagination: { ...props.pagination, page }, data,
    })
    const checkSelection = async (expected: Row[]) => {
      if (expected.length) {
        expect(screen.getByText(`${expected.length} selected`)).toBeInTheDocument()
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Inspect native' })) })
        expect(native).toHaveBeenLastCalledWith(expected)
      } else {
        expect(screen.queryByText(/^[1-9]\d* selected$/)).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Inspect native' })).not.toBeInTheDocument()
      }
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Inspect extension' })) })
      expect(extension).toHaveBeenLastCalledWith(expected, expect.objectContaining({
        injectionContext: expected.length ? {
          ...props.injectionContext, selectedRowIds: expected.map((row) => row.id), selectedCount: expected.length,
        } : props.injectionContext,
      }))
    }
    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }))
      await checkSelection([alice])
      showRows(2, [bob, clara])
      await checkSelection([])
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }))
      await checkSelection([bob, clara])
      const refreshedBob = { ...bob, name: 'Robert' }
      showRows(2, [clara, refreshedBob])
      await checkSelection([clara, refreshedBob])
      showRows(2, [refreshedBob])
      await checkSelection([refreshedBob])
      showRows(2, [bob, clara])
      await checkSelection([bob])
      showRows(1, [alice])
      await checkSelection([])
    } finally {
      view.cleanupQueryClient()
    }
  })

  it('suspends selection during loading or errors and restores it only in the original page and scope', async () => {
    const inspect = jest.fn(async () => ({ ok: false }))
    const native = jest.fn(() => false)
    useInjectionDataWidgetsMock.mockImplementation((spotId: string) => ({
      widgets: spotId.endsWith(':bulk-actions') ? [{
        metadata: { id: 'test.suspended' },
        bulkActions: [{ id: 'inspect', label: 'Inspect', requiresSelection: false, onExecute: inspect }],
      }] : [],
      isLoading: false,
      error: null,
    }))
    const props = {
      columns: [{ accessorKey: 'name', header: 'Name' }],
      extensionTableId: 'tests.suspended',
      injectionContext: { filter: 'active' },
      bulkActions: [{ id: 'native', label: 'Native', onExecute: native }],
      data: [{ id: 'a', name: 'Alice' }],
      selectionScopeKey: 'first',
      pagination: { page: 1, pageSize: 1, total: 2, totalPages: 2, onPageChange: jest.fn() },
    }
    const view = renderTable(props)
    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }))
      for (const placeholder of [{ isLoading: true }, { error: 'Unable to load' }, { isLoading: true, data: [] }]) {
        view.rerenderTable({ ...props, ...placeholder })
        expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Native' })).not.toBeInTheDocument()
        const selectAll = screen.getByRole('checkbox', { name: 'Select all rows' })
        expect(selectAll).toBeDisabled()
        expect(selectAll).not.toBeChecked()
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Inspect' })) })
        expect(inspect).toHaveBeenLastCalledWith([], expect.objectContaining({ injectionContext: props.injectionContext }))
      }
      const updated = [{ id: 'a', name: 'Updated' }]
      view.rerenderTable({ ...props, data: updated })
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Native' }))
      expect(native).toHaveBeenLastCalledWith(updated)

      for (const changedScope of [{ pagination: { ...props.pagination, page: 2 } }, { selectionScopeKey: 'second' }]) {
        view.rerenderTable({ ...props, ...changedScope, isLoading: true })
        view.rerenderTable(props)
        expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }))
      }
    } finally {
      view.cleanupQueryClient()
    }
  })

  it('selects and clears only displayed rows when a tree has collapsed children', () => {
    const child = { id: 'child', name: 'Child' }
    const parent = { id: 'parent', name: 'Parent', children: [child] }
    const native = jest.fn(() => false)
    const view = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }], data: [parent],
      getSubRows: (row: { children?: Row[] }) => row.children,
      bulkActions: [{ id: 'native', label: 'Native', onExecute: native }],
    })
    try {
      expect(screen.queryByText('Child')).not.toBeInTheDocument()
      const selectAll = screen.getByRole('checkbox', { name: 'Select all rows' })
      fireEvent.click(selectAll)
      expect(selectAll).toBeChecked()
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Native' }))
      expect(native).toHaveBeenCalledWith([parent])
      fireEvent.click(selectAll)
      expect(selectAll).not.toBeChecked()
      expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
    } finally {
      view.cleanupQueryClient()
    }
  })

  it('does not transfer an index-based selection to a replacement row', () => {
    const props = {
      columns: [{ accessorKey: 'name', header: 'Name' }],
      bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
    }
    const view = renderTable({ ...props, data: [{ name: 'First' }] })
    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }))
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      view.rerenderTable({ ...props, data: [{ name: 'Second' }] })
      expect(screen.getByRole('checkbox', { name: 'Select row' })).not.toBeChecked()
      expect(screen.queryByRole('button', { name: 'Bulk' })).not.toBeInTheDocument()
    } finally {
      view.cleanupQueryClient()
    }
  })

  it('clears selection when selectionScopeKey changes', async () => {
    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
      selectionScopeKey: 'scope-1',
    })

    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }))

      await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())

      rendered.rerenderTable({
        columns: [{ accessorKey: 'name', header: 'Name' }],
        data: [{ id: 'r1', name: 'Alice' }],
        bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
        selectionScopeKey: 'scope-2',
      })

      await waitFor(() => expect(screen.queryByText('1 selected')).not.toBeInTheDocument())
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('adopts the first defined scope key and clears selection when that key changes', () => {
    const props = {
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
    }
    const view = renderTable(props)
    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select row' }))
      view.rerenderTable({ ...props, selectionScopeKey: 'first' })
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      view.rerenderTable(props)
      view.rerenderTable({ ...props, selectionScopeKey: 'second' })
      expect(screen.getByText('1 selected')).toBeInTheDocument()
      view.rerenderTable({ ...props, selectionScopeKey: 'third' })
      expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
    } finally {
      view.cleanupQueryClient()
    }
  })

  it('keeps selection unchanged when selectionScopeKey is omitted', async () => {
    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
    })

    try {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }))

      await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())

      rendered.rerenderTable({
        columns: [{ accessorKey: 'name', header: 'Name' }],
        data: [{ id: 'r1', name: 'Alice' }],
        bulkActions: [{ id: 'bulk', label: 'Bulk', onExecute: jest.fn() }],
        title: 'Messages',
      })

      await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('applies sticky positioning to the actions column when enabled', () => {
    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      rowActions: () => <button type="button">Open</button>,
      stickyActionsColumn: true,
    })

    try {
      const actionsHeader = screen.getByRole('columnheader', { name: 'Actions' })
      expect(actionsHeader.className).toContain('sticky')
      expect(actionsHeader.className).toContain('right-0')

      const actionsCell = rendered.container.querySelector('[data-actions-cell]')
      expect(actionsCell).not.toBeNull()
      expect(actionsCell?.className).toContain('sticky')
      expect(actionsCell?.className).toContain('right-0')
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('does not expose saved filters through the perspectives action row', async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/auth/feature-check')) {
        return new Response(JSON.stringify({ granted: ['perspectives.use'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/perspectives/customers.people.list')) {
        return new Response(JSON.stringify({
          tableId: 'customers.people.list',
          perspectives: [],
          rolePerspectives: [],
          roles: [],
          defaultPerspectiveId: null,
          canApplyToRoles: false,
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    })
    ;(globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch

    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      searchValue: '',
      onSearchChange: () => {},
      perspective: { tableId: 'customers.people.list' },
      advancedFilter: {
        value: {
          root: {
            id: 'root',
            type: 'group',
            combinator: 'and',
            children: [
              { id: 'rule-1', type: 'rule', field: 'name', operator: 'contains', value: 'Alice' },
            ],
          },
        },
        fields: [{ key: 'name', label: 'Name', type: 'text' }],
        onChange: () => {},
        onApply: () => {},
        onClear: () => {},
        externalPopover: true,
      },
    })

    try {
      await screen.findByRole('button', { name: /All views/ })
      expect(screen.queryByTestId('advanced-filter-save-trigger')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Save filter' })).not.toBeInTheDocument()
      expect(fetchMock.mock.calls.some(([input, init]) =>
        String(input).includes('/api/perspectives/customers.people.list') && init?.method === 'POST'
      )).toBe(false)
    } finally {
      if (originalFetch) {
        globalThis.fetch = originalFetch
      } else {
        delete (globalThis as typeof globalThis & { fetch?: typeof fetch }).fetch
      }
      rendered.cleanupQueryClient()
    }
  })

  it('clears the advanced filter tree when No view is selected', async () => {
    const originalFetch = globalThis.fetch
    const savedTree = {
      v: 2,
      root: {
        id: 'saved-root',
        type: 'group',
        combinator: 'and',
        children: [
          { id: 'saved-rule', type: 'rule', field: 'name', operator: 'contains', value: 'Alice' },
        ],
      },
    }
    const perspectiveResponse = {
      tableId: 'customers.people.list.clear-test',
      perspectives: [
        {
          id: 'saved-filter-1',
          name: 'Owned leads',
          tableId: 'customers.people.list.clear-test',
          isDefault: false,
          settings: { filters: savedTree },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      rolePerspectives: [],
      roles: [],
      defaultPerspectiveId: null,
      canApplyToRoles: false,
    }
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/auth/feature-check')) {
        return new Response(JSON.stringify({ granted: ['perspectives.use'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/perspectives/customers.people.list.clear-test')) {
        return new Response(JSON.stringify(perspectiveResponse), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({}), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    })
    ;(globalThis as typeof globalThis & { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch
    window.localStorage.clear()

    const onApplyTree = jest.fn()
    const rendered = renderTable({
      columns: [{ accessorKey: 'name', header: 'Name' }],
      data: [{ id: 'r1', name: 'Alice' }],
      searchValue: '',
      onSearchChange: () => {},
      perspective: {
        tableId: 'customers.people.list.clear-test',
        initialState: { response: perspectiveResponse },
      },
      advancedFilter: {
        value: savedTree,
        fields: [{ key: 'name', label: 'Name', type: 'text' }],
        onChange: () => {},
        onApply: () => {},
        onClear: () => {},
        externalPopover: true,
        onApplyTree,
      },
    })

    try {
      await waitFor(() => expect(onApplyTree).toHaveBeenCalled())
      const activeViewButton = await screen.findByRole('button', { name: /Owned leads/ })
      fireEvent.click(activeViewButton)
      fireEvent.click(screen.getByRole('button', { name: /No view/ }))

      await waitFor(() => {
        const calls = onApplyTree.mock.calls
        const lastTree = calls[calls.length - 1]?.[0]
        expect(lastTree?.root.children).toHaveLength(0)
      })
      await waitFor(() => expect(screen.getByRole('button', { name: /All views/ })).toBeInTheDocument())
      const calls = onApplyTree.mock.calls
      expect(calls[calls.length - 1]?.[0]?.root.children).toHaveLength(0)
    } finally {
      if (originalFetch) {
        globalThis.fetch = originalFetch
      } else {
        delete (globalThis as typeof globalThis & { fetch?: typeof fetch }).fetch
      }
      rendered.cleanupQueryClient()
    }
  })
})
