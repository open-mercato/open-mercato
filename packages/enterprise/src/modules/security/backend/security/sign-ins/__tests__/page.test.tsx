/**
 * @jest-environment jsdom
 */

import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import SignInActivityPage from '../page'

let mockSearch = ''
jest.mock('next/navigation.js', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ refreshButton }: { refreshButton: { onRefresh: () => void } }) => (
    <button onClick={refreshButton.onRefresh}>Refresh</button>
  ),
}))
jest.mock('../SignInDetail', () => ({ SignInDetail: () => null }))

const mockCall = apiCall as jest.Mock
const start = Date.parse('2026-12-01T10:00:00Z')
const hours = 3_600_000

function requestedRange() {
  const query = new URL(mockCall.mock.calls.at(-1)[0], 'https://example.test').searchParams
  return [query.get('from'), query.get('to')]
}

beforeEach(() => {
  jest.useFakeTimers({ now: start })
  mockCall.mockReset().mockResolvedValue({ ok: true, result: { items: [] } })
})

afterEach(() => { jest.useRealTimers() })

it.each([['24h', 24], ['7d', 168], ['30d', 720]] as const)('refreshes the %s preset and keeps a stable window while paging', async (period, length) => {
  mockSearch = `period=${period}&from=2026-01-01T00:00:00Z`
  const { rerender } = renderWithProviders(<SignInActivityPage />)
  await act(async () => {})
  const initial = [new Date(start - length * hours).toISOString(), new Date(start).toISOString()]
  expect(requestedRange()).toEqual(initial)
  const later = start + 12 * hours
  jest.setSystemTime(later)
  mockSearch += '&page=2'
  await act(async () => rerender(<SignInActivityPage />))
  expect(mockCall).toHaveBeenLastCalledWith(expect.stringContaining('page=2'), expect.anything())
  expect(requestedRange()).toEqual(initial)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
  expect(requestedRange()).toEqual([new Date(later - length * hours).toISOString(), new Date(later).toISOString()])
})

it('retains explicit custom dates on refresh', async () => {
  mockSearch = 'period=custom&from=2026-11-02T00:00:00Z&to=2026-11-06T09:30:00Z'
  renderWithProviders(<SignInActivityPage />)
  await act(async () => {})
  jest.setSystemTime(start + 12 * hours)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
  expect(mockCall).toHaveBeenCalledTimes(2)
  expect(requestedRange()).toEqual(['2026-11-02T00:00:00Z', '2026-11-06T09:30:00Z'])
})
