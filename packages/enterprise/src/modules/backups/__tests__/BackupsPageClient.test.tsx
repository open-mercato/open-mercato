/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackupsPageClient } from '../components/BackupsPageClient'
import type {
  BackupDestinationStatusDto,
  BackupRunDto,
  BackupStatusDto,
} from '../components/types'

const apiCallMock = jest.fn()
const writeMock = jest.fn()
const triggerEventMock = jest.fn()
const confirmMock = jest.fn()
const flashMock = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => fallbackTranslation,
  useLocale: () => 'en',
}))

function fallbackTranslation(
  _key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) {
  let text = fallback ?? _key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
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
  BackupHistoryTable: ({
    runs,
    onDelete,
    onSelectDestination,
  }: {
    runs: BackupRunDto[]
    onDelete: (run: BackupRunDto) => void
    onSelectDestination?: (destId: string | null) => void
  }) => (
    <div>
      {onSelectDestination ? (
        <button type="button" onClick={() => onSelectDestination('offsite-ssh')}>
          Filter offsite-ssh
        </button>
      ) : null}
      {runs.map((run) => (
        <button key={run.id} type="button" onClick={() => onDelete(run)}>
          Delete {run.id}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('../components/BackupKpiRow', () => ({
  BackupKpiRow: ({ status }: { status: BackupStatusDto | null }) => <output>{status?.freshnessState}</output>,
}))
jest.mock('../components/BackupRunNowDialog', () => ({
  BackupRunNowDialog: ({
    open,
    initialDestinationIds,
    onConfirm,
  }: {
    open: boolean
    initialDestinationIds?: string[]
    onConfirm: (opts: { label?: string; destinationIds?: string[] }) => Promise<void>
  }) =>
    open ? (
      <div data-testid="mock-run-now-dialog">
        <button
          type="button"
          onClick={() =>
            void onConfirm({
              label: 'Pre-upgrade',
              destinationIds: initialDestinationIds ?? ['local-disk', 'offsite-ssh'],
            })
          }
        >
          Confirm mock run
        </button>
      </div>
    ) : null,
}))
jest.mock('../components/BackupScheduleCard', () => ({ BackupScheduleCard: () => null }))
jest.mock('../components/BackupSchedulesPanel', () => ({
  BackupSchedulesPanel: () => <div data-testid="mock-schedules-panel" />,
}))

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

function makeMultiDestStatus(
  overrides: Partial<BackupStatusDto> = {},
): BackupStatusDto {
  const destinations: BackupDestinationStatusDto[] = [
    {
      id: 'local-disk',
      label: 'Local NVMe',
      isDefault: false,
      configured: true,
      missing: [],
      missingHints: [],
      errorCode: null,
      providerId: 'open-mercato/directory',
      kind: 'directory',
      mode: 'local',
      locationSummary: '/srv/local',
      bucket: null,
      container: null,
      host: null,
      region: null,
      prefix: null,
      endpointHost: null,
      directoryName: '/srv/local',
      retentionDays: 7,
      freshnessHours: 14,
      freshnessState: 'ok',
      lastCompletedAt: '2026-12-08T10:00:00.000Z',
      lastVerifiedAt: null,
      lastStatus: 'completed',
      lastCompletedDurationMs: 5000,
      activeRunId: null,
      pendingRunId: null,
      archiveCount: 5,
      totalSizeBytes: 1024,
      scheduleCount: 1,
    },
    {
      id: 'offsite-ssh',
      label: 'EU Offsite SSH',
      isDefault: true,
      configured: true,
      missing: [],
      missingHints: [],
      errorCode: null,
      providerId: 'open-mercato/ssh',
      kind: 'ssh',
      mode: 'remote',
      locationSummary: 'backup.internal:2222 — /srv/backups',
      bucket: null,
      container: null,
      host: 'backup.internal:2222',
      region: null,
      prefix: '/srv/backups',
      endpointHost: null,
      directoryName: null,
      retentionDays: 35,
      freshnessHours: 26,
      freshnessState: 'ok',
      lastCompletedAt: '2026-12-08T09:00:00.000Z',
      lastVerifiedAt: null,
      lastStatus: 'completed',
      lastCompletedDurationMs: 12000,
      activeRunId: 'run-ssh-active',
      pendingRunId: null,
      archiveCount: 8,
      totalSizeBytes: 2048,
      scheduleCount: 1,
    },
  ]

  return {
    freshnessState: 'ok',
    freshnessThresholdHours: 26,
    lastCompletedAt: '2026-12-08T10:00:00.000Z',
    lastVerifiedAt: null,
    lastStatus: 'completed',
    lastCompletedDurationMs: 5000,
    activeRunId: 'run-ssh-active',
    archiveCount: 13,
    foreignArchiveCount: 0,
    totalSizeBytes: 3072,
    retentionDays: 35,
    recipientSetFingerprint: 'abcdef1234567890',
    recipientCount: 2,
    target: {
      kind: 'ssh',
      providerId: 'open-mercato/ssh',
      mode: 'remote',
      label: 'EU Offsite SSH',
    },
    destination: {
      kind: 'ssh',
      providerId: 'open-mercato/ssh',
      mode: 'remote',
      label: 'EU Offsite SSH',
      bucket: null,
      container: null,
      host: 'backup.internal:2222',
      region: null,
      prefix: '/srv/backups',
      endpointHost: null,
      directoryName: null,
      encryptionAlgorithm: 'age-x25519',
      recipientCount: 2,
      recipientSetFingerprint: 'abcdef1234567890',
      verifyIdentityConfigured: true,
      sourceServiceConfigured: true,
    },
    multiDestination: true,
    defaultDestinationId: 'offsite-ssh',
    queuedRunCount: 0,
    queuedRuns: [],
    destinations,
    configured: true,
    missing: [],
    schedulerAvailable: true,
    requireVerifiedForFreshness: false,
    permissions: { canManage: true, canSchedule: true },
    ...overrides,
  }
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

it('enables Back up now when another destination is idle, wires destination filter query param, and triggers per-card Run Now', async () => {
  const status = makeMultiDestStatus()
  apiCallMock.mockImplementation(async (path: string) => {
    if (path === '/api/backups/status') return { ok: true, result: status }
    if (path === '/api/backups/schedules') return { ok: true, result: { schedulerAvailable: true, schedules: [] } }
    if (path.startsWith('/api/backups/runs?')) {
      return { ok: true, result: { items: [], hasMore: false, nextCursor: null } }
    }
    return {
      ok: true,
      result: {
        run: {
          id: 'run-ssh-active',
          status: 'running',
          updatedAt: '2026-12-08T10:00:00Z',
          verifyStatus: 'none',
        },
      },
    }
  })

  render(<BackupsPageClient />)
  expect(await screen.findByTestId('backups-destinations-grid')).toBeVisible()
  expect(screen.getByTestId('backups-custody-bar')).toBeVisible()
  expect(screen.getByTestId('mock-schedules-panel')).toBeVisible()

  // offsite-ssh is running, but local-disk is idle -> header Back up now stays enabled
  expect(screen.getByTestId('backups-run-now-button')).toBeEnabled()
  expect(screen.getByTestId('backups-destination-run-now-offsite-ssh')).toBeDisabled()
  expect(screen.getByTestId('backups-destination-run-now-local-disk')).toBeEnabled()

  // Filter history by destination via HistoryTable callback -> queries with destinationId param
  fireEvent.click(screen.getByRole('button', { name: 'Filter offsite-ssh' }))
  await waitFor(() =>
    expect(apiCallMock).toHaveBeenCalledWith('/api/backups/runs?pageSize=25&destinationId=offsite-ssh'),
  )

  // Per-card Back up now targets local-disk specifically
  writeMock.mockResolvedValueOnce({ ok: true, result: { runId: 'new-1', runIds: ['new-1'] } })
  fireEvent.click(screen.getByTestId('backups-destination-run-now-local-disk'))
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm mock run' }))
  await waitFor(() =>
    expect(writeMock).toHaveBeenCalledWith(
      '/api/backups/runs',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ label: 'Pre-upgrade', destinationId: 'local-disk' }),
      }),
      expect.anything(),
    ),
  )
})

it('handles 409 backup_running and 503 partial enqueue failures with destination-aware feedback', async () => {
  const status = makeMultiDestStatus({ activeRunId: null })
  status.destinations![1].activeRunId = null
  apiCallMock.mockImplementation(async (path: string) => {
    if (path === '/api/backups/status') return { ok: true, result: status }
    if (path === '/api/backups/schedules') return { ok: true, result: { schedulerAvailable: true, schedules: [] } }
    return { ok: true, result: { items: [], hasMore: false, nextCursor: null } }
  })

  render(<BackupsPageClient />)
  fireEvent.click(await screen.findByTestId('backups-run-now-button'))

  // 409 backup_running for offsite-ssh
  const conflictErr = Object.assign(new Error('Already running'), {
    status: 409,
    code: 'backup_running',
    destinationId: 'offsite-ssh',
  })
  writeMock.mockRejectedValueOnce(conflictErr)
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm mock run' }))
  await waitFor(() =>
    expect(flashMock).toHaveBeenCalledWith(
      'A backup is already running or queued for EU Offsite SSH.',
      'error',
    ),
  )

  // 503 partial enqueue failure
  const partialErr = Object.assign(new Error('Enqueue failed'), {
    status: 503,
    code: 'enqueue_failed',
    queuedRunIds: ['run-1'],
    failedDestinationIds: ['offsite-ssh'],
  })
  writeMock.mockRejectedValueOnce(partialErr)
  fireEvent.click(screen.getByRole('button', { name: 'Confirm mock run' }))
  await waitFor(() =>
    expect(flashMock).toHaveBeenCalledWith(
      'Queued 1 backup(s), but failed to enqueue: offsite-ssh.',
      'error',
    ),
  )
})
