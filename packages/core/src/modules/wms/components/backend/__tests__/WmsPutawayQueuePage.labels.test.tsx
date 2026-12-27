/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { ForbiddenError } from '@open-mercato/ui/backend/utils/api'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import WmsPutawayQueuePage from '../WmsPutawayQueuePage'

const apiCallMock = jest.fn()

type MockColumn = {
  id?: string
  accessorKey?: string
  header?: React.ReactNode
  cell?: (context: { row: { original: Record<string, unknown> } }) => React.ReactNode
}

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: {
    columns: MockColumn[]
    data: Array<Record<string, unknown> & { id: string }>
  }) => (
    <table>
      <tbody>
        {props.data.map((row) => (
          <tr key={row.id} data-testid={`row-${row.id}`}>
            {props.columns.map((column) => (
              <td key={column.id ?? column.accessorKey} data-column={column.id ?? column.accessorKey}>
                {column.cell ? column.cell({ row: { original: row } }) : null}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: jest.fn(), retryLastMutation: jest.fn() }),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({
    loading: false,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    scopeReady: true,
    canAdjust: false,
    canManagePutaway: false,
    canMove: false,
  }),
}))

jest.mock('../AssignPutawayTaskDialog', () => ({ AssignPutawayTaskDialog: () => null }))
jest.mock('../CompletePutawayTaskDialog', () => ({ CompletePutawayTaskDialog: () => null }))
jest.mock('../MoveInventoryDialog', () => ({ MoveInventoryDialog: () => null }))

const VARIANT_ID = '5acafbd2-0000-4000-8000-000000000001'
const VARIANT_ID_2 = '5acafbd2-0000-4000-8000-000000000004'
const SOURCE_ID = '885fd76f-0000-4000-8000-000000000002'
const TARGET_ID = '39f8199b-0000-4000-8000-000000000003'
const TARGET_ID_2 = '39f8199b-0000-4000-8000-000000000005'

const LOCATION_CODES: Record<string, string> = {
  [SOURCE_ID]: 'DOCK-01',
  [TARGET_ID]: 'A1',
  [TARGET_ID_2]: 'B2',
}

function pagedResult<T>(items: T[]) {
  return { ok: true, status: 200, result: { items, total: items.length, totalPages: 1 } }
}

function readRequestedIds(params: URLSearchParams): string[] {
  const ids = params.get('ids')
  if (ids) return ids.split(',').filter(Boolean)
  const id = params.get('id')
  return id ? [id] : []
}

function mockApi(
  resolveVariants: (ids: string[]) => Array<{ id: string; sku: string }>,
  tasks: Array<Record<string, unknown>> = [
    {
      id: 'task-1',
      status: 'open',
      catalog_variant_id: VARIANT_ID,
      source_location_id: SOURCE_ID,
      target_location_id: TARGET_ID,
      quantity: 1,
    },
  ],
) {
  let taskVersion = 0
  apiCallMock.mockImplementation(async (url: string) => {
    const params = new URLSearchParams(url.split('?')[1])
    if (url.startsWith('/api/wms/putaway-tasks')) {
      taskVersion += 1
      return pagedResult(
        tasks.map((task) => ({
          ...task,
          updated_at: `2026-11-29T10:00:0${taskVersion}.000Z`,
        })),
      )
    }
    if (url.startsWith('/api/wms/catalog-variant-labels')) {
      return pagedResult(resolveVariants(readRequestedIds(params)))
    }
    if (url.startsWith('/api/wms/locations')) {
      const ids = readRequestedIds(params).filter((id) => LOCATION_CODES[id])
      return pagedResult(ids.map((id) => ({ id, code: LOCATION_CODES[id] })))
    }
    return pagedResult([])
  })
}

function calledUrls(prefix: string): string[] {
  return apiCallMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(prefix))
}

function locationUrlCountFor(id: string): number {
  return calledUrls('/api/wms/locations').filter((url) => url.includes(id)).length
}

function cell(rowId: string, columnId: string): HTMLElement {
  const element = screen.getByTestId(`row-${rowId}`).querySelector<HTMLElement>(`[data-column="${columnId}"]`)
  if (!element) throw new Error(`cell ${columnId} not rendered`)
  return element
}

describe('WMS putaway queue labels', () => {
  beforeEach(() => {
    apiCallMock.mockReset()
  })

  it('shows location codes when the catalog variant lookup is forbidden', async () => {
    mockApi(() => {
      throw new ForbiddenError('Forbidden', { requiredFeatures: ['catalog.products.view'] })
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsPutawayQueuePage />, { queryClient })

    await waitFor(() => expect(cell('task-1', 'source').textContent).toBe('DOCK-01'))
    expect(cell('task-1', 'target').textContent).toBe('A1')
    expect(cell('task-1', 'variant').textContent).toBe(VARIANT_ID.slice(0, 8))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)

    const tasksBefore = calledUrls('/api/wms/putaway-tasks').length
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] })
    })
    await waitFor(() => expect(calledUrls('/api/wms/putaway-tasks').length).toBeGreaterThan(tasksBefore))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)
    expect(cell('task-1', 'source').textContent).toBe('DOCK-01')
  })

  it('retries a failed location lookup after refetch, unlike a permanently forbidden one', async () => {
    let locationCallCount = 0
    let taskVersion = 0
    apiCallMock.mockImplementation(async (url: string) => {
      const params = new URLSearchParams(url.split('?')[1])
      if (url.startsWith('/api/wms/putaway-tasks')) {
        taskVersion += 1
        return pagedResult([
          {
            id: 'task-1',
            status: 'open',
            updated_at: `2026-11-29T10:00:0${taskVersion}.000Z`,
            catalog_variant_id: VARIANT_ID,
            source_location_id: SOURCE_ID,
            target_location_id: TARGET_ID,
            quantity: 1,
          },
        ])
      }
      if (url.startsWith('/api/wms/catalog-variant-labels')) {
        return pagedResult([{ id: VARIANT_ID, sku: 'LO-SENS-IND-5M' }])
      }
      if (url.startsWith('/api/wms/locations')) {
        locationCallCount += 1
        // The first lookup (the source location) fails transiently; every other call succeeds.
        if (locationCallCount === 1) return { ok: false, status: 500, result: null }
        const ids = (params.get('ids') ?? '').split(',').filter((id) => LOCATION_CODES[id])
        return pagedResult(ids.map((id) => ({ id, code: LOCATION_CODES[id] })))
      }
      return pagedResult([])
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsPutawayQueuePage />, { queryClient })

    await waitFor(() => expect(cell('task-1', 'variant').textContent).toBe('LO-SENS-IND-5M'))
    await waitFor(() => expect(locationCallCount).toBe(1))
    expect(cell('task-1', 'source').textContent).toBe(SOURCE_ID.slice(0, 8))
    expect(cell('task-1', 'target').textContent).toBe(TARGET_ID.slice(0, 8))

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] })
    })
    await waitFor(() => expect(cell('task-1', 'source').textContent).toBe('DOCK-01'))
    expect(cell('task-1', 'target').textContent).toBe('A1')
    expect(locationUrlCountFor(SOURCE_ID)).toBeGreaterThan(1)
  })

  it('sends variants and locations to their respective WMS endpoints in a single batched call each', async () => {
    const variantSkus: Record<string, string> = {
      [VARIANT_ID]: 'LO-SENS-IND-5M',
      [VARIANT_ID_2]: 'LO-VALVE-24V',
    }
    mockApi(
      (ids) => ids.filter((id) => variantSkus[id]).map((id) => ({ id, sku: variantSkus[id] })),
      [
        {
          id: 'task-1',
          status: 'open',
          catalog_variant_id: VARIANT_ID,
          source_location_id: SOURCE_ID,
          target_location_id: TARGET_ID,
          quantity: 1,
        },
        {
          id: 'task-2',
          status: 'in_progress',
          catalog_variant_id: VARIANT_ID_2,
          source_location_id: SOURCE_ID,
          target_location_id: TARGET_ID_2,
          quantity: 2,
        },
      ],
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderWithProviders(<WmsPutawayQueuePage />, { queryClient })

    await waitFor(() => expect(cell('task-1', 'variant').textContent).toBe('LO-SENS-IND-5M'))
    await waitFor(() => expect(cell('task-2', 'variant').textContent).toBe('LO-VALVE-24V'))
    await waitFor(() => expect(cell('task-1', 'target').textContent).toBe('A1'))
    await waitFor(() => expect(cell('task-2', 'target').textContent).toBe('B2'))
    expect(cell('task-1', 'source').textContent).toBe('DOCK-01')
    expect(cell('task-2', 'source').textContent).toBe('DOCK-01')

    const catalogUrls = calledUrls('/api/wms/catalog-variant-labels')
    const locationUrls = calledUrls('/api/wms/locations')
    expect(catalogUrls).toHaveLength(1)
    expect(readRequestedIds(new URLSearchParams(catalogUrls[0].split('?')[1]))).toEqual([
      VARIANT_ID,
      VARIANT_ID_2,
    ])
    expect(locationUrls).toHaveLength(1)
    expect(readRequestedIds(new URLSearchParams(locationUrls[0].split('?')[1]))).toEqual([
      SOURCE_ID,
      TARGET_ID,
      TARGET_ID_2,
    ])
    expect(locationUrls.some((url) => url.includes(VARIANT_ID))).toBe(false)

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['wms-putaway-queue'] })
    })
    await waitFor(() => expect(calledUrls('/api/wms/putaway-tasks').length).toBeGreaterThan(1))
    expect(calledUrls('/api/wms/catalog-variant-labels')).toHaveLength(1)
    expect(calledUrls('/api/wms/locations')).toHaveLength(1)
  })
})
