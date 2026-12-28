/**
 * @jest-environment jsdom
 */
// Opening the projects portfolio page on the default "all" tab used to send a
// spurious `?mine=1` request while `/projects/kpis` was still in flight, then
// fire a second non-`mine` request once `isPmRole` flipped to true — with no
// cancellation or stale-response guard. When the slower empty `?mine=1`
// response settled after the newer non-`mine` response, it overwrote the loaded
// projects with an empty list (#11972).
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import TimesheetProjectsPage from '../page'

const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const MANAGE_FEATURE = 'staff.timesheets.projects.manage'

let mockSearchParams = new URLSearchParams()
let mockScopeVersion = 1

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] === undefined ? match : String(params[key]),
  )
}

const mockTranslate = (
  key: string,
  fallbackOrParams?: string | Record<string, string | number>,
  params?: Record<string, string | number>,
): string => {
  if (typeof fallbackOrParams === 'string') return interpolate(fallbackOrParams, params)
  return interpolate(key, fallbackOrParams)
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/staff/time-tracking/projects',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => mockSearchParams,
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({ useBackendChrome: jest.fn() }))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn(() => false) }))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(async () => true),
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(async () => true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(
    async (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('../../../../../lib/timesheets-projects-ui/ProjectsKpiStrip', () => ({
  ProjectsKpiStrip: ({
    kpis,
    isLoading,
  }: {
    kpis: { role?: string; totalProjects?: number } | null
    isLoading: boolean
  }) => (
    <div
      data-testid="kpi-strip"
      data-loading={String(isLoading)}
      data-role={kpis?.role ?? ''}
      data-total-projects={kpis?.totalProjects ?? ''}
    />
  ),
}))

jest.mock('../../../../../lib/timesheets-projects-ui/AssignMembersDialog', () => ({
  AssignMembersDialog: () => null,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({ RowActions: () => null }))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: <T,>(mappedRow: T) => mappedRow,
  DataTable: ({
    data = [],
    isLoading = false,
    refreshButton,
    pagination,
  }: {
    data?: Array<Record<string, unknown>>
    isLoading?: boolean
    refreshButton?: { onRefresh: () => void; isRefreshing?: boolean }
    pagination?: { total?: number }
  }) => (
    <div
      data-testid="data-table"
      data-loading={String(isLoading)}
      data-refreshing={String(Boolean(refreshButton?.isRefreshing))}
      data-total={String(pagination?.total ?? 0)}
    >
      {refreshButton ? (
        <button type="button" data-testid="refresh-button" onClick={refreshButton.onRefresh}>
          Refresh
        </button>
      ) : null}
      {data.map((row) => (
        <div key={String(row.id)} data-testid={`row-${String(row.id)}`}>
          {String(row.name)}
        </div>
      ))}
    </div>
  ),
}))

const readApiResultOrThrowMock = readApiResultOrThrow as unknown as jest.Mock
const useBackendChromeMock = useBackendChrome as unknown as jest.Mock
const flashMock = flash as unknown as jest.Mock

const PM_KPIS = {
  role: 'pm',
  totalProjects: 1,
  activeProjects: 1,
  onHoldProjects: 0,
  hoursThisWeek: 8,
  hoursPrevWeek: 4,
  hoursThisMonth: 16,
  hoursPrevMonth: 12,
  teamActive: 2,
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSearchParams = new URLSearchParams()
  mockScopeVersion = 1
  useBackendChromeMock.mockReturnValue({ payload: { grantedFeatures: [MANAGE_FEATURE] } })
})

describe('projects portfolio list request scoping and race protection', () => {
  it('omits mine=1 on initial tab=all mount before KPIs resolve and does not refetch when KPIs return PM role', async () => {
    const kpisDeferred = createDeferred<typeof PM_KPIS>()
    const listCalls: string[] = []

    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('/projects/kpis')) return kpisDeferred.promise
      listCalls.push(url)
      return Promise.resolve({
        items: [{ id: PROJECT_ID, name: 'Child Org Project', code: 'COP', status: 'active' }],
        total: 1,
        totalPages: 1,
      })
    })

    render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(screen.getByTestId(`row-${PROJECT_ID}`)).toBeTruthy()
    })

    expect(listCalls).toHaveLength(1)
    expect(new URL(listCalls[0], 'http://localhost').searchParams.get('mine')).toBeNull()

    await act(async () => {
      kpisDeferred.resolve(PM_KPIS)
      await kpisDeferred.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId('kpi-strip').getAttribute('data-role')).toBe('pm')
    })

    expect(listCalls).toHaveLength(1)
    expect(screen.getByTestId(`row-${PROJECT_ID}`).textContent).toBe('Child Org Project')
  })

  it('omits mine=1 on tab=all even when /projects/kpis fails', async () => {
    const listCalls: string[] = []

    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('/projects/kpis')) return Promise.reject(new Error('kpis unavailable'))
      listCalls.push(url)
      return Promise.resolve({
        items: [{ id: PROJECT_ID, name: 'Child Org Project', code: 'COP', status: 'active' }],
        total: 1,
        totalPages: 1,
      })
    })

    render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(screen.getByTestId(`row-${PROJECT_ID}`)).toBeTruthy()
    })

    expect(listCalls).toHaveLength(1)
    expect(new URL(listCalls[0], 'http://localhost').searchParams.get('mine')).toBeNull()
  })

  it('sends mine=1 when the Mine tab is active', async () => {
    mockSearchParams = new URLSearchParams('tab=mine')
    const listCalls: string[] = []

    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('/projects/kpis')) return Promise.resolve(PM_KPIS)
      listCalls.push(url)
      return Promise.resolve({ items: [], total: 0, totalPages: 1 })
    })

    render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(listCalls).toHaveLength(1)
    })

    expect(new URL(listCalls[0], 'http://localhost').searchParams.get('mine')).toBe('1')
  })

  it('ignores an earlier slow empty list response that resolves after a newer non-empty response', async () => {
    const firstList = createDeferred<{ items: Array<Record<string, unknown>>; total: number; totalPages: number }>()
    const secondList = createDeferred<{ items: Array<Record<string, unknown>>; total: number; totalPages: number }>()
    const signals: Array<AbortSignal | undefined> = []
    let listCallCount = 0

    readApiResultOrThrowMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/projects/kpis')) return Promise.resolve(PM_KPIS)
      signals.push(init?.signal ?? undefined)
      listCallCount += 1
      return listCallCount === 1 ? firstList.promise : secondList.promise
    })

    const { rerender } = render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(listCallCount).toBe(1)
    })
    expect(signals[0]?.aborted).toBe(false)

    // Simulate an organization scope switch while the first request is still in flight.
    mockScopeVersion = 2
    rerender(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(listCallCount).toBe(2)
    })
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    // The newer request resolves first with the project row.
    await act(async () => {
      secondList.resolve({
        items: [{ id: PROJECT_ID, name: 'Child Org Project', code: 'COP', status: 'active' }],
        total: 1,
        totalPages: 1,
      })
      await secondList.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId(`row-${PROJECT_ID}`)).toBeTruthy()
    })
    expect(screen.getByTestId('data-table').getAttribute('data-total')).toBe('1')

    // The slower earlier empty response settles afterwards and must be ignored.
    await act(async () => {
      firstList.resolve({ items: [], total: 0, totalPages: 1 })
      await firstList.promise
    })

    expect(screen.getByTestId(`row-${PROJECT_ID}`).textContent).toBe('Child Org Project')
    expect(screen.getByTestId('data-table').getAttribute('data-total')).toBe('1')
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('does not clear loading or flash an error when an aborted earlier request rejects while a newer request is pending', async () => {
    const firstList = createDeferred<{ items: Array<Record<string, unknown>>; total: number; totalPages: number }>()
    const secondList = createDeferred<{ items: Array<Record<string, unknown>>; total: number; totalPages: number }>()
    let listCallCount = 0

    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('/projects/kpis')) return Promise.resolve(PM_KPIS)
      listCallCount += 1
      return listCallCount === 1 ? firstList.promise : secondList.promise
    })

    render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(listCallCount).toBe(1)
    })

    fireEvent.click(screen.getByTestId('refresh-button'))

    await waitFor(() => {
      expect(listCallCount).toBe(2)
    })

    await act(async () => {
      const abortError = new Error('The operation was aborted.')
      abortError.name = 'AbortError'
      firstList.reject(abortError)
      await firstList.promise.catch(() => undefined)
    })

    expect(screen.getByTestId('data-table').getAttribute('data-loading')).toBe('true')
    expect(flashMock).not.toHaveBeenCalled()

    await act(async () => {
      secondList.resolve({
        items: [{ id: PROJECT_ID, name: 'Child Org Project', code: 'COP', status: 'active' }],
        total: 1,
        totalPages: 1,
      })
      await secondList.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId('data-table').getAttribute('data-loading')).toBe('false')
    })
    expect(screen.getByTestId(`row-${PROJECT_ID}`)).toBeTruthy()
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('ignores an earlier slow KPI response that resolves after a newer KPI response', async () => {
    const firstKpis = createDeferred<typeof PM_KPIS>()
    const secondKpis = createDeferred<typeof PM_KPIS>()
    let kpisCallCount = 0

    readApiResultOrThrowMock.mockImplementation((url: string) => {
      if (url.includes('/projects/kpis')) {
        kpisCallCount += 1
        return kpisCallCount === 1 ? firstKpis.promise : secondKpis.promise
      }
      return Promise.resolve({ items: [], total: 0, totalPages: 1 })
    })

    render(<TimesheetProjectsPage />)

    await waitFor(() => {
      expect(kpisCallCount).toBe(1)
    })

    fireEvent.click(screen.getByTestId('refresh-button'))

    await waitFor(() => {
      expect(kpisCallCount).toBe(2)
    })

    await act(async () => {
      secondKpis.resolve({ ...PM_KPIS, totalProjects: 5 })
      await secondKpis.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId('kpi-strip').getAttribute('data-total-projects')).toBe('5')
    })

    await act(async () => {
      firstKpis.resolve({ ...PM_KPIS, totalProjects: 0 })
      await firstKpis.promise
    })

    expect(screen.getByTestId('kpi-strip').getAttribute('data-total-projects')).toBe('5')
    expect(screen.getByTestId('kpi-strip').getAttribute('data-loading')).toBe('false')
  })
})
