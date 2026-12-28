/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OrderWatch } from '../OrderWatch'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useCurrentOrganization: () => ({ id: 'org' }) }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ LoadingMessage: () => null, ErrorMessage: ({ label }: { label: string }) => <div>{label}</div> }))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation() }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(), withScopedApiRequestHeaders: (_headers: unknown, fn: () => Promise<unknown>) => fn(),
}))
jest.mock('../OrderWatchTasks', () => ({ OrderWatchTasks: () => null }))

it('keeps the reviewed baseline until acknowledged and resolves exited orders with current permissions', async () => {
  const record = (id: string) => ({ id, orderNumber: 'Order ' + id })
  const current = ['A', 'B', 'F', 'G', 'H']
  const saved = { name: 'paid-orders-awaiting-shipment', id: 'perspective', updatedAt: '2026-11-09T01:00:00Z', settings: { recordWatch: { hours: 48, reviewedIds: ['A', 'B', 'C', 'D', 'E'] } } }
  const call = jest.mocked(apiCallOrThrow)
  call.mockImplementation(async (url, init) => {
    const path = String(url)
    let result: unknown
    if (path.endsWith('scopeOnly=1')) result = { scopeKey: 'scope', records: [] }
    else if (path.endsWith('hours=48')) result = { scopeKey: 'scope', records: current.map(record) }
    else if (path.endsWith('ids=C,D,E')) result = { scopeKey: 'scope', records: ['C', 'D'].map(record) }
    else if (init?.method === 'POST') {
      saved.settings = JSON.parse(String(init.body)).settings
      result = { perspective: saved }
    } else result = { perspectives: [saved] }
    return { ok: true, status: 200, result } as Awaited<ReturnType<typeof apiCallOrThrow>>
  })
  render(<OrderWatch mode="brief" context={{ userId: 'user' }} />)
  expect(await screen.findByRole('radio', { name: 'dashboards.watch.still (2)' })).toBeTruthy()
  expect(screen.getByRole('radio', { name: 'dashboards.watch.new (3)' })).toBeChecked()
  fireEvent.click(screen.getByRole('radio', { name: 'dashboards.watch.exited (2)' }))
  expect(screen.getByRole('link', { name: 'Order C' })).toHaveAttribute('href', '/backend/sales/orders/C')
  expect(screen.queryByText('Order E')).toBeNull()
  expect(call.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'dashboards.watch.review' }))
  await waitFor(() => expect(saved.settings.recordWatch.reviewedIds).toEqual(current))
})
