/**
 * @jest-environment jsdom
 *
 * `rowSelectionLabel` (#12294) — the bulk-selection checkbox used to carry the
 * same accessible name ("Select row") for every row, so a screen-reader user
 * could not tell which record a checkbox selects. This file pins the new
 * per-row accessible name and confirms the generic fallback stays when the
 * prop is absent.
 */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import type { ColumnDef } from '@tanstack/react-table'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { DataTable } from '../DataTable'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('../FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))

type Row = { id: string; name: string }

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const columns: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }]

function renderTable(props: Record<string, unknown>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const view = render(
    React.createElement(
      QueryClientProvider as any,
      { client: queryClient },
      React.createElement(
        I18nProvider as any,
        { locale: 'en', dict: {} },
        React.createElement(DataTable as any, props)
      )
    )
  )
  return { ...view, cleanupQueryClient: () => queryClient.clear() }
}

describe('DataTable rowSelectionLabel', () => {
  beforeEach(() => {
    ;(globalThis as typeof globalThis & { ResizeObserver?: typeof ResizeObserverMock }).ResizeObserver =
      ResizeObserverMock
  })

  it('gives each row checkbox the label returned by rowSelectionLabel', () => {
    const rendered = renderTable({
      columns,
      data: [
        { id: 'r1', name: 'Anna Nowak' },
        { id: 'r2', name: 'Bartek Kowalski' },
      ],
      bulkActions: [{ id: 'delete', label: 'Delete selected', onExecute: async () => true }],
      rowSelectionLabel: (row: Row) => `Select: ${row.name}`,
    })

    try {
      expect(screen.getByRole('checkbox', { name: 'Select: Anna Nowak' })).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: 'Select: Bartek Kowalski' })).toBeInTheDocument()
    } finally {
      rendered.cleanupQueryClient()
    }
  })

  it('falls back to the generic "Select row" label when rowSelectionLabel is absent', () => {
    const rendered = renderTable({
      columns,
      data: [
        { id: 'r1', name: 'Anna Nowak' },
        { id: 'r2', name: 'Bartek Kowalski' },
      ],
      bulkActions: [{ id: 'delete', label: 'Delete selected', onExecute: async () => true }],
    })

    try {
      const checkboxes = screen.getAllByRole('checkbox', { name: 'Select row' })
      expect(checkboxes).toHaveLength(2)
    } finally {
      rendered.cleanupQueryClient()
    }
  })
})
