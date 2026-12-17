/** @jest-environment jsdom */
import * as React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ColumnDef } from '@tanstack/react-table'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable, type DataTableViewApi } from '../DataTable'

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

const mockApiCall = jest.fn(async (
  _input?: unknown,
  _init?: { method?: string; body?: string },
) => ({
  ok: true,
  status: 200,
  result: undefined,
  response: { ok: true, status: 200 } as Response,
  cacheStatus: null as const,
}))

jest.mock('../utils/apiCall', () => ({
  apiCall: (...args: unknown[]) =>
    mockApiCall(...(args as [unknown, { method?: string; body?: string }?])),
  withScopedApiRequestHeaders: async (
    _headers: Record<string, string>,
    run: () => Promise<unknown>,
  ) => run(),
}))

type Row = {
  id: string
  first: string
  second: string
  fixed: string
}

const columns: ColumnDef<Row>[] = [
  { accessorKey: 'first', header: 'First' },
  { accessorKey: 'second', header: 'Second' },
  { accessorKey: 'fixed', header: 'Fixed' },
]

describe('DataTable column chooser', () => {
  it('hides all non-pinned columns in one click', () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { staleTime: Infinity, gcTime: Infinity, retry: false },
        mutations: { retry: false },
      },
    })

    queryClient.setQueryData(['feature-check', 'perspectives'], {
      use: true,
      roleDefaults: true,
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

    const viewApiRef: React.MutableRefObject<DataTableViewApi | null> = {
      current: null,
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider locale="en" dict={{}}>
          <DataTable<Row>
            columns={columns}
            data={[
              {
                id: '1',
                first: 'A',
                second: 'B',
                fixed: 'Pinned',
              },
            ]}
            perspective={{ tableId: 'test-table' }}
            viewApiRef={viewApiRef}
            columnChooser={{
              availableColumns: [
                { key: 'first', label: 'First', group: 'Test' },
                { key: 'second', label: 'Second', group: 'Test' },
                {
                  key: 'fixed',
                  label: 'Fixed',
                  group: 'Test',
                  alwaysVisible: true,
                },
              ],
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    )

    try {
      act(() => {
        viewApiRef.current?.openViewsSidebar()
      })

      fireEvent.click(screen.getByRole('button', { name: 'Hide all' }))

      const headerLabels = Array.from(document.querySelectorAll('thead th')).map(
        (cell) => cell.textContent?.trim() ?? '',
      )
      expect(headerLabels.some((label) => label.startsWith('First'))).toBe(false)
      expect(headerLabels.some((label) => label.startsWith('Second'))).toBe(false)
      expect(headerLabels.some((label) => label.startsWith('Fixed'))).toBe(true)
    } finally {
      view.unmount()
      queryClient.clear()
    }
  })
})
