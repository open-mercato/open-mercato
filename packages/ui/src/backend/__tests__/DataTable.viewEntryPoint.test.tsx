/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type DataTableProps } from '../DataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('../injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => false,
  }),
}))

const mockApiCall = jest.fn(async () => ({
  ok: true,
  status: 200,
  result: undefined,
  response: { ok: true, status: 200 } as Response,
  cacheStatus: null as const,
}))

jest.mock('../utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...(args as [])),
  withScopedApiRequestHeaders: async (
    _headers: Record<string, string>,
    run: () => Promise<unknown>,
  ) => run(),
}))

type Row = { id: string; name: string }

const columns: ColumnDef<Row>[] = [
  { accessorKey: 'name', header: 'Name' },
]

function renderTable(
  props: Partial<DataTableProps<Row>> = {},
  { canUsePerspectives = true }: { canUsePerspectives?: boolean } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Infinity, gcTime: Infinity, retry: false },
      mutations: { retry: false },
    },
  })

  queryClient.setQueryData(['feature-check', 'perspectives'], {
    use: canUsePerspectives,
    roleDefaults: canUsePerspectives,
  })

  queryClient.setQueryData(['table-perspectives', 'test-table'], {
    tableId: 'test-table',
    perspectives: [],
    defaultPerspectiveId: null,
    rolePerspectives: [],
    manageableRolePerspectives: [],
    roles: [],
    canApplyToRoles: false,
  })

  const view = render(
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" dict={{}}>
        <DataTable<Row>
          columns={columns}
          data={[{ id: '1', name: 'Acme' }]}
          perspective={{ tableId: 'test-table' }}
          {...props}
        />
      </I18nProvider>
    </QueryClientProvider>,
  )

  return {
    ...view,
    cleanup() {
      view.unmount()
      queryClient.clear()
    },
  }
}

describe('DataTable single view customization entry point (#2035)', () => {
  it('renders only one Views control and omits the duplicate Customize columns button by default', () => {
    const rendered = renderTable({
      title: 'Companies',
      actions: <button type="button">Create</button>,
      onSearchChange: () => {},
    })
    try {
      const viewsButtons = screen.getAllByTestId('data-table-open-views-sidebar')
      expect(viewsButtons).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()

      fireEvent.click(viewsButtons[0])
      expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    } finally {
      rendered.cleanup()
    }
  })

  it('renders one right-aligned Views control when align="right" even without other header actions', () => {
    const rendered = renderTable({
      title: 'Agents',
      perspective: { tableId: 'test-table', align: 'right' },
    })
    try {
      const viewsButtons = screen.getAllByTestId('data-table-open-views-sidebar')
      expect(viewsButtons).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()

      fireEvent.click(viewsButtons[0])
      expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    } finally {
      rendered.cleanup()
    }
  })

  it('renders one Views control in header actions when a custom toolbar replaces FilterBar', () => {
    const rendered = renderTable({
      title: 'Custom Toolbar Table',
      toolbar: <div data-testid="custom-toolbar">Custom controls</div>,
    })
    try {
      expect(screen.getByTestId('custom-toolbar')).toBeInTheDocument()
      const viewsButtons = screen.getAllByTestId('data-table-open-views-sidebar')
      expect(viewsButtons).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()

      fireEvent.click(viewsButtons[0])
      expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
    } finally {
      rendered.cleanup()
    }
  })

  it('renders one Views control on embedded tables without a duplicate Customize columns button', () => {
    const rendered = renderTable({
      embedded: true,
      onSearchChange: () => {},
    })
    try {
      expect(screen.getAllByTestId('data-table-open-views-sidebar')).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()
    } finally {
      rendered.cleanup()
    }
  })

  it.each([null, false] as const)(
    'treats falsy toolbar (%s) like the default FilterBar and renders exactly one Views control',
    (falsyToolbar) => {
      const rendered = renderTable({
        title: 'Categories',
        toolbar: falsyToolbar,
        onSearchChange: () => {},
      })
      try {
        expect(screen.getAllByTestId('data-table-open-views-sidebar')).toHaveLength(1)
        expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()
      } finally {
        rendered.cleanup()
      }
    },
  )

  it.each(['left', 'right'] as const)(
    'renders exactly one Views control on a minimal table (no title/actions/search) with align="%s"',
    (align) => {
      const rendered = renderTable({
        perspective: { tableId: 'test-table', align },
      })
      try {
        const viewsButtons = screen.getAllByTestId('data-table-open-views-sidebar')
        expect(viewsButtons).toHaveLength(1)
        expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()

        fireEvent.click(viewsButtons[0])
        expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
      } finally {
        rendered.cleanup()
      }
    },
  )

  it('renders no view customization controls when perspectives are disabled', () => {
    const rendered = renderTable(
      { title: 'Users', actions: <button type="button">Add</button> },
      { canUsePerspectives: false },
    )
    try {
      expect(screen.queryByTestId('data-table-open-views-sidebar')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Customize columns' })).not.toBeInTheDocument()
    } finally {
      rendered.cleanup()
    }
  })
})
