/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import ScheduleDetailPage from '../[id]/page'
import SchedulerPage from '../page'
import schedulerPolish from '../../../../i18n/pl.json'

let mockGrantedFeatures: string[]
let mockCanAccessInstallationAdmin = false
let mockLocale: 'en' | 'pl' = 'en'
const mockTranslate = (key: string, fallback?: string) =>
  (mockLocale === 'pl' ? schedulerPolish[key as keyof typeof schedulerPolish] : undefined) ?? fallback ?? key
const mockPush = jest.fn()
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
  nextRunAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
  sourceType: 'user',
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => '/backend/config/scheduled-jobs',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useLocale: () => mockLocale,
  useOptionalLocale: () => mockLocale,
  useT: () => mockTranslate,
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({
    payload: {
      grantedFeatures: mockGrantedFeatures,
      canAccessInstallationAdmin: mockCanAccessInstallationAdmin,
    },
  }),
}))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageHeader: ({ title, actions }: { title: string; actions?: React.ReactNode }) => (
    <header>
      <h1>{title}</h1>
      {actions}
    </header>
  ),
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ actions, columns, data, rowActions, emptyState, pagination }: {
    actions?: React.ReactNode
    columns: Array<{ id?: string; accessorKey?: string; cell?: (context: { row: { original: typeof mockSchedule } }) => React.ReactNode }>
    data: Array<typeof mockSchedule>
    rowActions?: (row: typeof mockSchedule) => React.ReactNode
    pagination?: { page: number; totalPages: number; totalIsCapped?: boolean; onPageChange: (page: number) => void }
    emptyState: React.ReactNode
  }) => (
    <div>
      {actions}
      {emptyState}
      {data.map((row) => (
        <div key={row.id}>
          {columns.map((column) => <div key={column.id ?? column.accessorKey}>{column.cell?.({ row: { original: row } })}</div>)}
          {rowActions?.(row)}
        </div>
      ))}
      {pagination?.totalIsCapped && <span>Capped total</span>}
      {pagination && pagination.page < pagination.totalPages && (
        <button type="button" onClick={() => pagination.onPageChange(pagination.page + 1)}>Next page</button>
      )}
    </div>
  ),
}))
jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string }> }) => (
    <div>{items.map(({ id, label }) => <span key={id}>{label}</span>)}</div>
  ),
}))
jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ createHref }: { createHref?: string }) =>
    createHref ? <a href={createHref}>Create from empty state</a> : null,
}))
jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div role="status">{label}</div>,
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div role="alert">{label}{action}</div>,
  RecordNotFoundState: () => <div role="alert" />,
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))
const mockApiCall = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  apiCallOrThrow: async (url: string) => ({
    result: { items: url.startsWith('/api/scheduler/jobs?') ? [mockSchedule] : [] },
  }),
}))

const permissionCases = [
  { grants: [], manage: false, trigger: false },
  { grants: ['scheduler.jobs.manage'], manage: true, trigger: false },
  { grants: ['scheduler.jobs.trigger'], manage: false, trigger: true },
  { grants: ['scheduler.*'], manage: true, trigger: true },
]

describe('Scheduled Jobs controls', () => {
  beforeEach(() => {
    mockLocale = 'en'
    mockCanAccessInstallationAdmin = false
    mockApiCall.mockReset()
  })

  it.each(permissionCases)('shows only list actions granted by $grants', async ({ grants, manage, trigger }) => {
    mockGrantedFeatures = ['scheduler.jobs.view', ...grants]
    render(<SchedulerPage />)

    await screen.findByText('View Details')
    expect(Boolean(screen.queryByText('New Schedule'))).toBe(manage)
    expect(Boolean(screen.queryByText('Create from empty state'))).toBe(manage)
    expect(Boolean(screen.queryByText('Edit'))).toBe(manage)
    expect(Boolean(screen.queryByText('Delete'))).toBe(manage)
    expect(Boolean(screen.queryByText('Run Now'))).toBe(trigger)
  })

  it.each(permissionCases)('shows only detail actions granted by $grants', async ({ grants, manage, trigger }) => {
    mockGrantedFeatures = ['scheduler.jobs.view', ...grants]
    render(<ScheduleDetailPage params={{ id: mockSchedule.id }} />)

    await screen.findByRole('heading', { name: mockSchedule.name })
    expect(Boolean(screen.queryByRole('switch', { name: 'Enabled' }))).toBe(manage)
    expect(Boolean(screen.queryByRole('button', { name: 'Edit' }))).toBe(manage)
    expect(Boolean(screen.queryByRole('button', { name: 'Trigger Now' }))).toBe(trigger)
  })

  it('shows a retryable history failure and uses the scoped total to request the next page', async () => {
    mockGrantedFeatures = ['scheduler.jobs.view']
    const run = {
      id: 'first-run', startedAt: new Date().toISOString(), status: 'completed', outcome: 'dispatched', triggerType: 'scheduled',
    }
    mockApiCall
      .mockResolvedValueOnce({ status: 500, ok: false, result: { error: 'History read unavailable' } })
      .mockResolvedValueOnce({ status: 200, ok: true, result: { items: [run], total: 11, totalIsCapped: true } })
      .mockResolvedValueOnce({ status: 200, ok: true, result: { items: [{ ...run, id: 'older', outcome: 'skipped' }], total: 11 } })

    render(<ScheduleDetailPage params={{ id: mockSchedule.id }} />)

    expect((await screen.findByRole('alert')).textContent).toContain('Failed to fetch execution history')
    expect(screen.queryByText('No executions yet')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry history' }))
    expect(await screen.findByText('dispatched')).toBeTruthy()
    expect(screen.getByText('Capped total')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('skipped')).toBeTruthy()
    expect(screen.queryByText('Capped total')).toBeNull()
    expect(mockApiCall.mock.calls.map(([url]) => url)).toEqual([
      '/api/scheduler/jobs/schedule-1/executions?page=1&pageSize=10&view=durable',
      '/api/scheduler/jobs/schedule-1/executions?page=1&pageSize=10&view=durable',
      '/api/scheduler/jobs/schedule-1/executions?page=2&pageSize=10&view=durable',
    ])
  })

  it('uses the selected language for schedule type, scope and relative run time', async () => {
    mockLocale = 'pl'
    mockGrantedFeatures = ['scheduler.jobs.view']
    render(<ScheduleDetailPage params={{ id: mockSchedule.id }} />)

    expect(await screen.findByText('Organizacja')).toBeTruthy()
    expect(screen.getByText('(Wyrażenie Cron)')).toBeTruthy()
    expect(screen.getByText(/za .*godzin/i)).toBeTruthy()
  })

  it('uses the selected language for schedule type, target and source in the list', async () => {
    mockLocale = 'pl'
    mockGrantedFeatures = ['scheduler.jobs.view']
    render(<SchedulerPage />)

    expect(await screen.findByText('Wyrażenie Cron')).toBeTruthy()
    expect(screen.getByText('Kolejka')).toBeTruthy()
    expect(screen.getByText('Utworzony przez użytkownika')).toBeTruthy()
  })

  it('keeps the scoped list rendered for non-superadmin viewers without showing superadmin trigger status', async () => {
    mockGrantedFeatures = ['scheduler.jobs.view']
    render(<SchedulerPage />)

    await screen.findByText('View Details')
    expect(screen.getByText('Nightly sync')).toBeTruthy()
    expect(screen.queryByText('Recurring triggers')).toBeNull()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('mounts the trigger status panel for installation superadmins and keeps the table rendered on health failure', async () => {
    mockGrantedFeatures = ['scheduler.jobs.view']
    mockCanAccessInstallationAdmin = true
    mockApiCall.mockResolvedValueOnce({
      ok: false,
      status: 500,
      result: { error: 'boom' },
    })

    render(<SchedulerPage />)

    await screen.findByText('View Details')
    expect(await screen.findByText('Recurring triggers')).toBeTruthy()
    expect(screen.getByText('Nightly sync')).toBeTruthy()
    expect(mockApiCall).toHaveBeenCalledWith(
      '/api/scheduler/trigger-status',
      expect.any(Object),
    )
  })
})
