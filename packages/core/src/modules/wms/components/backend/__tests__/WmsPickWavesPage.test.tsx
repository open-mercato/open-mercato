/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import WmsPickWavesPage, { parsePickWaveOrderIds } from '../WmsPickWavesPage'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

let lastMutationContext: { retryLastMutation?: unknown } | undefined

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({
      operation,
      context,
    }: {
      operation: () => Promise<unknown>
      context?: { retryLastMutation?: unknown }
    }) => {
      lastMutationContext = context
      return operation()
    },
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('../useWmsInventoryMutationAccess', () => ({
  useWmsInventoryMutationAccess: () => ({
    canManagePickWaves: true,
    organizationId: '22222222-2222-4222-8222-222222222222',
    tenantId: '11111111-1111-4111-8111-111111111111',
    loading: false,
  }),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    data,
    rowActions,
  }: {
    data: Array<{ id: string; name?: string | null }>
    rowActions?: (row: { id: string; name?: string | null; status?: string | null; updated_at?: string | null }) => React.ReactNode
  }) => (
    <div>
      {data.map((row) => (
        <div key={row.id}>
          <span>{row.name}</span>
          {rowActions?.(row)}
        </div>
      ))}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/backend/inputs/ComboboxInput', () => ({
  ComboboxInput: ({ onChange }: { onChange: (value: string) => void }) => (
    <button type="button" onClick={() => onChange('33333333-3333-4333-8333-333333333333')}>
      Pick warehouse
    </button>
  ),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <div>
      {items.map((item) => (
        <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>
      ))}
    </div>
  ),
}))

const mockApiCall = apiCall as jest.Mock
const WAVE_ID = '55555555-5555-4555-8555-555555555555'
const ORDER_ID = '66666666-6666-4666-8666-666666666666'

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <WmsPickWavesPage />
    </QueryClientProvider>,
  )
}

describe('parsePickWaveOrderIds', () => {
  it('accepts order ids separated by commas or whitespace', () => {
    expect(parsePickWaveOrderIds(` ${ORDER_ID}, ${ORDER_ID} `)).toEqual([ORDER_ID, ORDER_ID])
    expect(parsePickWaveOrderIds('not-a-uuid')).toBeNull()
    expect(parsePickWaveOrderIds('   ')).toBeNull()
  })
})

describe('WmsPickWavesPage', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    lastMutationContext = undefined
  })

  it('lists waves and releases a draft with the entered orders', async () => {
    mockApiCall.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
      if (path.startsWith('/api/wms/pick-waves?')) {
        return {
          ok: true,
          result: {
            items: [{
              id: WAVE_ID,
              name: 'Morning',
              status: 'draft',
              priority: 1,
              warehouse_name: 'Main',
              updated_at: '2026-12-04T00:00:00.000Z',
            }],
            total: 1,
            totalPages: 1,
          },
        }
      }
      if (options?.method === 'POST' && path === `/api/wms/pick-waves/${WAVE_ID}/release`) {
        return { ok: true, result: { ok: true, pickTaskIds: [] } }
      }
      return { ok: false, status: 500, result: null, response: {} }
    })

    renderPage()
    expect(await screen.findByText('Morning')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))
    fireEvent.change(screen.getByPlaceholderText('One order id per line'), { target: { value: ORDER_ID } })
    fireEvent.click(screen.getByRole('button', { name: 'Release' }))

    await waitFor(() => {
      const release = mockApiCall.mock.calls.find((call) => String(call[0]).endsWith('/release'))
      expect(release).toBeTruthy()
      expect(JSON.parse(release?.[1].body).orderIds).toEqual([ORDER_ID])
    })
  })

  it('creates a draft without sending a status', async () => {
    mockApiCall.mockImplementation(async (path: string, options?: { method?: string; body?: string }) => {
      if (path.startsWith('/api/wms/pick-waves?')) {
        return { ok: true, result: { items: [], total: 0, totalPages: 1 } }
      }
      if (options?.method === 'POST' && path === '/api/wms/pick-waves') {
        return { ok: true, result: { id: WAVE_ID } }
      }
      return { ok: false, status: 500, result: null, response: {} }
    })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Create draft' }))
    const dialog = await screen.findByRole('dialog')
    const nameInput = dialog.querySelector('input')
    if (!nameInput) throw new Error('name input missing')
    fireEvent.change(nameInput, { target: { value: 'Afternoon' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick warehouse' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))

    await waitFor(() => {
      const create = mockApiCall.mock.calls.find((call) => call[1]?.method === 'POST' && call[0] === '/api/wms/pick-waves')
      expect(create).toBeTruthy()
      const body = JSON.parse(create?.[1].body)
      expect(body.name).toBe('Afternoon')
      expect(body.warehouseId).toBe('33333333-3333-4333-8333-333333333333')
      expect(body.status).toBeUndefined()
      expect(typeof lastMutationContext?.retryLastMutation).toBe('function')
    })
  })

  it('rejects a non-integer priority before creating the draft', async () => {
    mockApiCall.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/wms/pick-waves?')) {
        return { ok: true, result: { items: [], total: 0, totalPages: 1 } }
      }
      return { ok: false, status: 500, result: null, response: {} }
    })

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: 'Create draft' }))
    const dialog = await screen.findByRole('dialog')
    const [nameInput, priorityInput] = dialog.querySelectorAll('input')
    if (!nameInput || !priorityInput) throw new Error('create inputs missing')
    fireEvent.change(nameInput, { target: { value: 'Afternoon' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick warehouse' }))
    fireEvent.change(priorityInput, { target: { value: '1.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))

    expect(await screen.findByText('Priority must be a whole number.')).toBeTruthy()
    expect(mockApiCall.mock.calls.some((call) => call[1]?.method === 'POST')).toBe(false)
  })
})
