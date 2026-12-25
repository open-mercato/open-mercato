/** @jest-environment jsdom */
import * as React from 'react'
import { DataTable } from '../DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { render } from '@testing-library/react'
import { RowActions } from '../RowActions'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

type Row = { id: string; title: string; status: string }

const COLUMN_RESIZE_GRIP_Z_INDEX = 10

const tokensOf = (el: Element | null): string[] =>
  (el?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)

const mdZIndexOf = (el: Element | null): number | null => {
  const token = tokensOf(el).find((value) => /^md:z-\d+$/.test(value))
  return token ? Number(token.slice('md:z-'.length)) : null
}

describe('DataTable pinned header cells stay above scrolled column resize grips', () => {
  function renderPinnedTable() {
    const columns: ColumnDef<Row>[] = [
      { accessorKey: 'title', header: 'Title' },
      { accessorKey: 'status', header: 'Status' },
    ]
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    const result = render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider locale="en" dict={{}}>
          <DataTable
            columns={columns}
            data={[{ id: '1', title: 'Solar rollout', status: 'open' }]}
            stickyFirstColumn
            stickyActionsColumn
            rowActions={() => (
              <RowActions items={[{ id: 'edit', label: 'Edit', onSelect: () => {} }]} />
            )}
          />
        </I18nProvider>
      </QueryClientProvider>,
    )
    return { ...result, queryClient }
  }

  it('layers the pinned first header cell above the resize grips of scrolled columns', () => {
    const { container, queryClient } = renderPinnedTable()
    try {
      const pinnedHeader = container.querySelector('thead th')
      expect(tokensOf(pinnedHeader)).toContain('md:sticky')
      const headerLayer = mdZIndexOf(pinnedHeader)
      expect(headerLayer).not.toBeNull()
      expect(headerLayer as number).toBeGreaterThan(COLUMN_RESIZE_GRIP_Z_INDEX)
    } finally {
      queryClient.clear()
    }
  })

  it('keeps pinned body cells on their existing layer', () => {
    const { container, queryClient } = renderPinnedTable()
    try {
      const pinnedBodyCell = container.querySelector('tbody td')
      expect(tokensOf(pinnedBodyCell)).toContain('md:sticky')
      expect(mdZIndexOf(pinnedBodyCell)).toBe(10)
    } finally {
      queryClient.clear()
    }
  })
})
