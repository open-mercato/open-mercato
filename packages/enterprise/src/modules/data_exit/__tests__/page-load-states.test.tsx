/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import DataExitRunsPage from '../backend/config/data-exit/page'
import DataExitRunPage from '../backend/config/data-exit/[id]/page'

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <main>{children}</main>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({ useAppEvent: jest.fn() }))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({ RowActions: () => null }))
jest.mock('@open-mercato/ui/backend/charts', () => ({ KpiCard: () => null }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ error, emptyState, isLoading }: { error: React.ReactNode; emptyState: React.ReactNode; isLoading: boolean }) => (
    <>{isLoading ? null : error ?? emptyState}</>
  ),
}))
jest.mock('../components/useRunActions', () => ({ useRunActions: () => ({}) }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const mockApiCall = jest.mocked(apiCall)

function response(status: number, result: unknown = null) {
  return { ok: status >= 200 && status < 300, status, result, response: { status } as Response, cacheStatus: null }
}

function renderPage(page: React.ReactNode) {
  return render(<I18nProvider locale="en" dict={{}}>{page}</I18nProvider>)
}

beforeEach(() => {
  mockApiCall.mockReset()
})

test('shows a missing run as a not-found state with a link back to the list', async () => {
  mockApiCall.mockResolvedValue(response(404))

  renderPage(<DataExitRunPage params={{ id: 'missing-run' }} />)

  expect(await screen.findByText('The data exit was not found.')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Back to data exits' }).getAttribute('href')).toBe('/backend/config/data-exit')
  expect(screen.queryByRole('alert')).toBeNull()
})

test('offers a retry for a detail load failure and handles the retry response', async () => {
  const request = '/api/data_exit/runs/run-1'
  let attempts = 0
  mockApiCall.mockImplementation(async (path) => response(path === request && ++attempts === 1 ? 500 : 404))

  renderPage(<DataExitRunPage params={{ id: 'run-1' }} />)

  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the data exit.')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('The data exit was not found.')).toBeTruthy()
  expect(attempts).toBe(2)
})

test('offers a retry for a run list failure and shows the empty state after recovery', async () => {
  const request = '/api/data_exit/runs?page=1&pageSize=20'
  let attempts = 0
  mockApiCall.mockImplementation(async (path) => {
    if (path === request && ++attempts === 1) return response(500)
    return path === '/api/data_exit/options'
      ? response(404)
      : response(200, { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0, schedulerAvailable: true })
  })

  renderPage(<DataExitRunsPage />)

  expect((await screen.findByRole('alert')).textContent).toContain('Could not load data exits.')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText(/No data exits yet/)).toBeTruthy()
  expect(attempts).toBe(2)
})
