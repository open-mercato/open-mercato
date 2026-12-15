/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import type { ColumnDef } from '@tanstack/react-table'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DataTable, type BulkAction, type BulkActionExecuteResult } from '../DataTable'
import { CrudForm } from '../CrudForm'

const flashMock = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    prefetch: jest.fn(),
    refresh: jest.fn(),
  }),
  usePathname: () => '/backend/example',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('../FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(async () => true),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('../injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn(async () => ({ ok: true })) }),
}))

jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

jest.mock('../utils/customFieldForms', () => ({
  ...jest.requireActual('../utils/customFieldForms'),
  fetchCustomFieldFormStructure: async () => ({ definitions: [], metadata: {} }),
}))

jest.mock('../utils/customFieldDefs', () => ({
  ...jest.requireActual('../utils/customFieldDefs'),
  fetchCustomFieldDefs: async () => [],
}))

type RowItem = { id?: string; name: string; children?: RowItem[] }

const columns: ColumnDef<RowItem>[] = [{ id: 'name', accessorKey: 'name', header: 'Name' }]

describe('DataTable embedded controls, row identity, and bulk actions (UI-06, UI-08, UI-09, UI-10)', () => {
  beforeEach(() => {
    flashMock.mockReset()
  })

  it('UI-06: embedded DataTable toolbar, filter chips, and FilterOverlay buttons never submit the parent form', async () => {
    const onParentSubmit = jest.fn()
    const filters = [{ id: 'live', label: 'Live', type: 'checkbox' as const }]

    const view = renderWithProviders(
      <CrudForm
        title="Parent"
        initialValues={{ title: 'Draft' }}
        onSubmit={onParentSubmit}
        fields={[
          { id: 'title', label: 'Title', type: 'text' },
          {
            id: 'related',
            label: 'Related',
            type: 'custom',
            component: () => (
              <DataTable<RowItem>
                embedded
                sortable
                columns={columns}
                data={[{ id: '1', name: 'Alpha' }]}
                filters={filters}
                filterValues={{ live: true }}
                onFiltersApply={() => {}}
                onFiltersClear={() => {}}
              />
            ),
          },
        ]}
      />,
    )

    const clickAndAssert = async (name: string | RegExp) => {
      const btn = view.getAllByRole('button', { name })[0] as HTMLButtonElement
      expect(btn.type).toBe('button')
      await act(async () => {
        fireEvent.click(btn)
        await new Promise((resolve) => setTimeout(resolve, 5))
      })
      expect(onParentSubmit).not.toHaveBeenCalled()
    }

    await clickAndAssert('Name')
    await clickAndAssert(/Live: Yes/)
    await clickAndAssert(/Filters/)
    await clickAndAssert(/^Clear$/)
    await clickAndAssert(/^Apply$/)

    // Parent Save still submits once
    await act(async () => {
      fireEvent.submit(view.container.querySelector('form')!)
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
    expect(onParentSubmit).toHaveBeenCalledTimes(1)
  })

  it('UI-08: uses collision-safe row identity on flat mixed IDs and refuses ambiguous duplicate IDs', async () => {
    const mixed: RowItem[] = [{ id: '1', name: 'First' }, { name: 'Second' }]
    const calls: string[][] = []
    const bulkActions: BulkAction<RowItem>[] = [{
      id: 'mark',
      label: 'Mark',
      onExecute: (rows) => {
        calls.push(rows.map((row) => row.name))
        return false
      },
    }]

    const view = renderWithProviders(
      <DataTable<RowItem> columns={columns} data={mixed} bulkActions={bulkActions} />,
    )

    const checkboxes = () => view.getAllByRole('checkbox')
    fireEvent.click(checkboxes()[1])
    expect(checkboxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['mixed', 'true', 'false'])
    fireEvent.click(view.getByRole('button', { name: 'Mark' }))
    await act(async () => {})
    expect(calls).toEqual([['First']])

    // Select all selects both exact rows
    fireEvent.click(checkboxes()[0])
    expect(checkboxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'true', 'true'])
    fireEvent.click(view.getByRole('button', { name: 'Mark' }))
    await act(async () => {})
    expect(calls).toEqual([['First'], ['First', 'Second']])

    view.unmount()

    // Duplicate explicit IDs refuse ambiguous selection with actionable feedback
    const duplicates: RowItem[] = [{ id: 'dup', name: 'One' }, { id: 'dup', name: 'Two' }]
    const dupCalls: string[][] = []
    const dupView = renderWithProviders(
      <DataTable<RowItem>
        columns={columns}
        data={duplicates}
        bulkActions={[{
          id: 'mark',
          label: 'Mark',
          onExecute: (rows) => {
            dupCalls.push(rows.map((r) => r.name))
            return false
          },
        }]}
      />,
    )
    const dupBoxes = dupView.getAllByRole('checkbox')
    fireEvent.click(dupBoxes[1])
    expect(dupBoxes.map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Duplicate row IDs'), 'error')
    expect(dupCalls).toEqual([])
  })

  it('UI-09: locks repeated bulk clicks synchronously, preserves newer selections, and allows retry after rejection', async () => {
    const pending = Promise.withResolvers<void>()
    const calls: string[][] = []
    const data: RowItem[] = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }]

    const view = renderWithProviders(
      <DataTable<RowItem>
        columns={columns}
        data={data}
        bulkActions={[{
          id: 'mark',
          label: 'Mark',
          onExecute: async (rows) => {
            calls.push(rows.map((row) => row.id!))
            await pending.promise
          },
        }]}
      />,
    )

    const boxes = () => view.getAllByRole('checkbox')
    fireEvent.click(boxes()[1]) // select A
    const btn = view.getByRole('button', { name: 'Mark' })
    fireEvent.click(btn)
    fireEvent.click(btn) // synchronous repeat must be ignored
    expect(calls).toEqual([['A']])

    // Switch selection to B while A is in flight
    fireEvent.click(boxes()[1]) // uncheck A
    fireEvent.click(boxes()[2]) // check B
    expect(boxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['mixed', 'false', 'true'])

    await act(async () => {
      pending.resolve()
    })

    // B must remain selected after A finishes
    expect(boxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['mixed', 'false', 'true'])

    // Rejection unlocks so retry executes cleanly
    view.unmount()
    let attempt = 0
    const retryView = renderWithProviders(
      <DataTable<RowItem>
        columns={columns}
        data={data}
        bulkActions={[{
          id: 'mark',
          label: 'Mark',
          onExecute: async () => {
            attempt += 1
            if (attempt === 1) throw new Error('Transient error')
            return { ok: true, message: 'Done' }
          },
        }]}
      />,
    )
    fireEvent.click(retryView.getAllByRole('checkbox')[1])
    fireEvent.click(retryView.getByRole('button', { name: 'Mark' }))
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Transient error', 'error'))
    // Row A stays selected; retry succeeds
    fireEvent.click(retryView.getByRole('button', { name: 'Mark' }))
    await waitFor(() => expect(attempt).toBe(2))
    expect(retryView.getAllByRole('checkbox').map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
  })

  it('UI-10: preserves failed rows for retry on partial bulk failure without retrying succeeded rows', async () => {
    const data: RowItem[] = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }]
    const executedBatches: string[][] = []
    let runCount = 0

    const view = renderWithProviders(
      <DataTable<RowItem>
        columns={columns}
        data={data}
        bulkActions={[{
          id: 'delete',
          label: 'Delete',
          onExecute: async (rows): Promise<BulkActionExecuteResult> => {
            runCount += 1
            executedBatches.push(rows.map((r) => r.id!))
            if (runCount === 1) {
              return {
                ok: false,
                succeededIds: ['A'],
                failedIds: ['B'],
                failures: [{ id: 'B', message: 'Locked' }],
              }
            }
            return { ok: true, succeededIds: ['B'], failedIds: [] }
          },
        }]}
      />,
    )

    const boxes = () => view.getAllByRole('checkbox')
    fireEvent.click(boxes()[0]) // select all (A, B)
    fireEvent.click(view.getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(boxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['mixed', 'false', 'true'])
    })
    expect(flashMock).toHaveBeenCalledWith(expect.stringContaining('Locked'), 'warning')

    // Retry executes ONLY failed row B (never succeeded row A)
    fireEvent.click(view.getByRole('button', { name: 'Delete' }))
    await waitFor(() => {
      expect(boxes().map((el) => el.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false'])
    })
    expect(executedBatches).toEqual([['A', 'B'], ['B']])
  })
})
