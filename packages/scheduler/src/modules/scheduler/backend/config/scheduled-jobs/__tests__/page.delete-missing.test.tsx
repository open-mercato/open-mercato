/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import SchedulerPage from '../page'

const mockTranslate = (key: string, fallback?: string) => fallback ?? key
const mockSchedule = {
  id: 'schedule-1',
  name: 'Nightly sync',
  scopeType: 'organization',
  scheduleType: 'cron',
  scheduleValue: '0 0 * * *',
  timezone: 'UTC',
  targetType: 'queue',
  targetQueue: 'sync',
  isEnabled: true,
  nextRunAt: null,
  sourceType: 'user',
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/backend/config/scheduled-jobs',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => 'en',
  useOptionalLocale: () => 'en',
  useT: () => mockTranslate,
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: { grantedFeatures: ['scheduler.jobs.view', 'scheduler.jobs.manage'], canAccessInstallationAdmin: false },
  }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, rowActions }: {
    data: Array<typeof mockSchedule>
    rowActions?: (row: typeof mockSchedule) => React.ReactNode
  }) => <div>{data.map((row) => <div key={row.id}>{rowActions?.(row)}</div>)}</div>,
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect?: () => void }> }) => (
    <div>
      {items.map(({ id, label, onSelect }) => (
        <button key={id} type="button" onClick={onSelect}>{label}</button>
      ))}
    </div>
  ),
}))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({ ListEmptyState: () => null }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))
jest.mock('../../../../components/TriggerStatusPanel', () => ({ TriggerStatusPanel: () => null }))

const mockApiCallOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
}))

function httpError(status: number) {
  return Object.assign(new Error('Request failed'), { status })
}

function listCallCount() {
  return mockApiCallOrThrow.mock.calls.filter(([url]) => String(url).startsWith('/api/scheduler/jobs?')).length
}

describe('Scheduled Jobs delete of an already removed schedule (issue #14311)', () => {
  beforeEach(() => {
    jest.mocked(flash).mockReset()
    mockApiCallOrThrow.mockReset()
  })

  it.each([
    [404, 'Schedule not found', 2],
    [500, 'Failed to delete schedule', 1],
  ])('on a %i response flashes "%s" and loads the list %i time(s)', async (status, message, expectedListCalls) => {
    mockApiCallOrThrow.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw httpError(status)
      return { result: { items: [mockSchedule], total: 1, totalPages: 1 } }
    })
    render(<SchedulerPage />)

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(flash).toHaveBeenCalledWith(message, 'error'))
    await waitFor(() => expect(listCallCount()).toBe(expectedListCalls))
  })
})
