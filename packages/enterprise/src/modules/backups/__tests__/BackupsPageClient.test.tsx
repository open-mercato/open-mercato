/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackupsPageClient } from '../components/BackupsPageClient'
import type { BackupRunDto, BackupStatusDto } from '../components/types'

const apiCallMock = jest.fn()
const writeMock = jest.fn()
const triggerEventMock = jest.fn()
const confirmMock = jest.fn()
const flashMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => fallbackTranslation,
}))

function fallbackTranslation(_key: string, fallback: string) {
  return fallback
}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => writeMock(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: triggerEventMock }),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: () => null,
  ErrorMessage: () => null,
}))

jest.mock('../components/BackupCurrentRunCard', () => ({
  BackupCurrentRunCard: ({ activeRun }: { activeRun: BackupRunDto | null }) => (
    <output>{activeRun?.status ?? 'idle'}</output>
  ),
}))

jest.mock('../components/BackupHistoryTable', () => ({
  BackupHistoryTable: ({ runs, onDelete }: {
    runs: BackupRunDto[]
    onDelete: (run: BackupRunDto) => void
  }) => runs.map((run) => (
    <button key={run.id} type="button" onClick={() => onDelete(run)}>
      Delete {run.id}
    </button>
  )),
}))

jest.mock('../components/BackupKpiRow', () => ({
  BackupKpiRow: ({ status }: { status: BackupStatusDto | null }) => <output>{status?.freshnessState}</output>,
}))
jest.mock('../components/BackupRunNowDialog', () => ({ BackupRunNowDialog: () => null }))
jest.mock('../components/BackupScheduleCard', () => ({ BackupScheduleCard: () => null }))

type TestRun = Pick<BackupRunDto, 'id' | 'status' | 'updatedAt' | 'verifyStatus' | 'verificationStale'>

function mockRunList(getItems: () => TestRun[], getFreshness = (): BackupStatusDto['freshnessState'] => 'ok') {
  apiCallMock.mockImplementation(async (path: string) => {
    const items = getItems()
    if (path === '/api/backups/status') {
      return { ok: true, result: { configured: true, freshnessState: getFreshness(), activeRunId: items.find((run) => run.status === 'running')?.id } }
    }
    if (path === '/api/backups/schedules') {
      return { ok: true, result: { schedulerAvailable: true, schedules: [] } }
    }
    if (path.startsWith('/api/backups/runs?')) {
      return { ok: true, result: { items, hasMore: false, nextCursor: null } }
    }
    return { ok: true, result: { run: items.find((run) => path.endsWith(run.id)) } }
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  triggerEventMock.mockResolvedValue({ ok: true })
  confirmMock.mockResolvedValue(true)
  writeMock.mockResolvedValue({ ok: true })
})

afterEach(() => {
  jest.useRealTimers()
})

it('retries a guard-refused delete without writing before the guard allows it', async () => {
  mockRunList(() => [{ id: 'existing', status: 'completed', updatedAt: '2026-12-07', verifyStatus: 'none' }])
  triggerEventMock.mockResolvedValueOnce({ ok: false, message: 'Guard refused deletion' })

  render(<BackupsPageClient />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete existing' }))

  await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Guard refused deletion', 'error'))
  expect(writeMock).not.toHaveBeenCalled()
  const [event, payload, context] = triggerEventMock.mock.calls[0]
  expect(event).toBe('onBeforeSave')
  expect(payload).toEqual({ action: 'delete' })
  expect(context).toMatchObject({ resourceKind: 'backups.run', resourceId: 'existing', operation: 'delete' })

  await act(async () => {
    expect(await context.retryLastMutation()).toBe(true)
  })
  expect(confirmMock).toHaveBeenCalledTimes(1)
  expect(writeMock).toHaveBeenCalledWith('/api/backups/runs/existing', { method: 'DELETE' }, expect.anything())
  expect(flashMock).toHaveBeenCalledWith('Backup archive deleted.', 'success')
})

it('acknowledges queued deletion without reporting that the archive is already deleted', async () => {
  mockRunList(() => [{ id: 'existing', status: 'failed', updatedAt: '2026-12-07', verifyStatus: 'none' }])
  writeMock.mockResolvedValueOnce({ ok: true, result: { status: 'deletion_queued' } })

  render(<BackupsPageClient />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete existing' }))

  await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Backup archive deletion queued.', 'success'))
  expect(flashMock).not.toHaveBeenCalledWith('Backup archive deleted.', 'success')
})

it('switches to idle polling after a verification lease expires', async () => {
  jest.useFakeTimers()
  let stale = false
  mockRunList(() => [{
    id: 'existing', status: 'completed', updatedAt: '2026-12-07', verifyStatus: 'running', verificationStale: stale,
  }])
  render(<BackupsPageClient />)
  expect(await screen.findByText('idle')).toBeVisible()
  stale = true
  apiCallMock.mockClear()
  await act(async () => jest.advanceTimersByTimeAsync(2000))
  expect(apiCallMock).toHaveBeenCalledWith('/api/backups/runs?pageSize=25')
  apiCallMock.mockClear()
  await act(async () => jest.advanceTimersByTimeAsync(2000))
  expect(apiCallMock).not.toHaveBeenCalled()
  await act(async () => jest.advanceTimersByTimeAsync(13000))
  expect(apiCallMock).toHaveBeenCalledWith('/api/backups/runs?pageSize=1')
})

it('discovers and follows a scheduled backup from an idle page without an SSE event', async () => {
  jest.useFakeTimers()
  let items: TestRun[] = []
  mockRunList(() => items)
  render(<BackupsPageClient />)
  expect(await screen.findByText('idle')).toBeVisible()

  const scheduledRun: TestRun = {
    id: 'scheduled',
    status: 'running',
    updatedAt: '2026-12-07T10:00:00Z',
    verifyStatus: 'none',
  }
  items = [scheduledRun]
  await act(async () => jest.advanceTimersByTimeAsync(15000))
  expect(screen.getByText('running')).toBeVisible()
  expect(apiCallMock).toHaveBeenCalledWith('/api/backups/runs?pageSize=1')

  items = [{ ...scheduledRun, status: 'completed', updatedAt: '2026-12-07T10:00:10Z' }]
  await act(async () => jest.advanceTimersByTimeAsync(2000))
  expect(screen.getByText('idle')).toBeVisible()
  expect(apiCallMock).toHaveBeenCalledWith('/api/backups/runs/scheduled')
})

it('refreshes freshness across the threshold without a history change', async () => {
  jest.useFakeTimers()
  const startedAt = Date.now()
  const completedRun: TestRun = {
    id: 'existing', status: 'completed', updatedAt: '2026-12-07', verifyStatus: 'none',
  }
  mockRunList(() => [completedRun], () => Date.now() >= startedAt + 15000 ? 'stale' : 'ok')
  render(<BackupsPageClient />)
  expect(await screen.findByText('ok')).toBeVisible()

  await act(async () => jest.advanceTimersByTimeAsync(15000))
  expect(screen.getByText('stale')).toBeVisible()
  expect(apiCallMock.mock.calls.filter(([path]) => path === '/api/backups/runs?pageSize=25')).toHaveLength(1)
})
