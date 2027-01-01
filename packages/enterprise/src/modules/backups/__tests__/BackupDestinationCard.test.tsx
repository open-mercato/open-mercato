/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BackupCurrentRunCard } from '../components/BackupCurrentRunCard'
import { BackupCustodyBar } from '../components/BackupCustodyBar'
import { BackupDestinationCard } from '../components/BackupDestinationCard'
import { BackupDestinationsGrid } from '../components/BackupDestinationsGrid'
import { BackupHistoryTable } from '../components/BackupHistoryTable'
import { BackupKpiRow } from '../components/BackupKpiRow'
import { BackupRunNowDialog } from '../components/BackupRunNowDialog'
import { BackupSchedulesPanel } from '../components/BackupSchedulesPanel'
import type {
  BackupDestinationStatusDto,
  BackupQueuedRunSummaryDto,
  BackupRunDto,
  BackupScheduleDto,
  BackupStatusDto,
} from '../components/types'

const apiCallMock = jest.fn()
const scopedHeadersMock = jest.fn((_headers: Record<string, string>, run: () => Promise<unknown>) => run())
const runMutationMock = jest.fn(({ operation }: { operation: () => Promise<unknown> }) => operation())
const flashMock = jest.fn()
const confirmMock = jest.fn()
const surfaceRecordConflictMock = jest.fn()

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: (...args: unknown[]) => runMutationMock(...(args as [{ operation: () => Promise<unknown> }])),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => Promise<unknown>) =>
    scopedHeadersMock(headers, run),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => surfaceRecordConflictMock(...args),
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <>{items.map((item) => <button key={item.id} onClick={item.onSelect}>{item.label}</button>)}</>
  ),
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    columns,
    data,
    rowActions,
  }: {
    columns: Array<{ id?: string; header?: string; cell?: (ctx: { row: { original: BackupRunDto } }) => React.ReactNode }>
    data: BackupRunDto[]
    rowActions?: (run: BackupRunDto) => React.ReactNode
  }) => (
    <table>
      <thead>
        <tr>
          {columns.map((col, idx) => (
            <th key={col.id ?? idx}>{col.header}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((row) => (
          <tr key={row.id}>
            {columns.map((col, idx) => (
              <td key={col.id ?? idx}>{col.cell ? col.cell({ row: { original: row } }) : null}</td>
            ))}
            <td>{rowActions?.(row)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
}))

const mockT = (_key: string, fallback?: string, params?: Record<string, string | number>) => {
  let text = fallback ?? _key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockT,
  useOptionalT: () => mockT,
  useLocale: () => 'en',
}))

function baseStatus(overrides: Partial<BackupStatusDto> = {}): BackupStatusDto {
  return {
    freshnessState: 'ok',
    freshnessThresholdHours: 26,
    lastCompletedAt: '2026-12-08T10:00:00.000Z',
    lastVerifiedAt: '2026-12-08T10:05:00.000Z',
    lastStatus: 'completed',
    lastCompletedDurationMs: 12000,
    activeRunId: null,
    archiveCount: 2,
    foreignArchiveCount: 0,
    totalSizeBytes: 1024 * 1024,
    retentionDays: 35,
    recipientSetFingerprint: 'abcdef1234567890abcdef1234567890',
    recipientCount: 2,
    target: {
      kind: 'cloudflare-r2',
      providerId: 'open-mercato/cloudflare-r2',
      mode: 'remote',
      label: 'Cloudflare R2 · prod-backups',
    },
    destination: {
      kind: 'cloudflare-r2',
      providerId: 'open-mercato/cloudflare-r2',
      mode: 'remote',
      label: 'Cloudflare R2 · prod-backups',
      bucket: 'prod-backups',
      container: null,
      host: null,
      region: 'auto (eu)',
      prefix: 'backups',
      endpointHost: 'acct123.eu.r2.cloudflarestorage.com',
      directoryName: null,
      encryptionAlgorithm: 'age-x25519',
      recipientCount: 2,
      recipientSetFingerprint: 'abcdef1234567890abcdef1234567890',
      verifyIdentityConfigured: true,
      sourceServiceConfigured: true,
    },
    configured: true,
    missing: [],
    schedulerAvailable: true,
    requireVerifiedForFreshness: false,
    ...overrides,
  }
}

function sampleDestinations(): BackupDestinationStatusDto[] {
  return [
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
      locationSummary: '/srv/recovery/local-backups',
      bucket: null,
      container: null,
      host: null,
      region: null,
      prefix: null,
      endpointHost: null,
      directoryName: '/srv/recovery/local-backups',
      retentionDays: 7,
      freshnessHours: 14,
      freshnessState: 'ok',
      lastCompletedAt: '2026-12-08T10:00:00.000Z',
      lastVerifiedAt: '2026-12-08T10:02:00.000Z',
      lastStatus: 'completed',
      lastCompletedDurationMs: 9000,
      activeRunId: null,
      pendingRunId: null,
      archiveCount: 14,
      totalSizeBytes: 200 * 1024 * 1024,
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
      locationSummary: 'backup-eu.internal:2222 · /srv/backups',
      bucket: null,
      container: null,
      host: 'backup-eu.internal:2222',
      region: null,
      prefix: '/srv/backups',
      endpointHost: null,
      directoryName: null,
      retentionDays: 35,
      freshnessHours: 26,
      freshnessState: 'stale',
      lastCompletedAt: '2026-12-06T02:00:00.000Z',
      lastVerifiedAt: null,
      lastStatus: 'completed',
      lastCompletedDurationMs: 13000,
      activeRunId: null,
      pendingRunId: null,
      archiveCount: 12,
      totalSizeBytes: 300 * 1024 * 1024,
      scheduleCount: 1,
    },
    {
      id: 'r2-dr',
      label: 'Cloudflare R2 DR',
      isDefault: false,
      configured: false,
      missing: ['OM_BACKUP_DEST_R2_DR_R2_BUCKET'],
      missingHints: [
        {
          envVar: 'OM_BACKUP_DEST_R2_DR_R2_BUCKET',
          defaultHint: 'Target Cloudflare R2 bucket name',
        },
      ],
      errorCode: 'invalid_settings',
      providerId: 'open-mercato/cloudflare-r2',
      kind: 'cloudflare-r2',
      mode: 'remote',
      locationSummary: null,
      bucket: null,
      container: null,
      host: null,
      region: 'eu',
      prefix: 'backups',
      endpointHost: null,
      directoryName: null,
      retentionDays: 90,
      freshnessHours: 170,
      freshnessState: 'never',
      lastCompletedAt: null,
      lastVerifiedAt: null,
      lastStatus: null,
      lastCompletedDurationMs: null,
      activeRunId: null,
      pendingRunId: null,
      archiveCount: 0,
      totalSizeBytes: 0,
      scheduleCount: 0,
    },
  ]
}

function sampleRun(overrides: Partial<BackupRunDto> = {}): BackupRunDto {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'completed',
    trigger: 'manual',
    scheduleId: null,
    triggeredByUserId: null,
    label: 'SSH backup',
    progressJobId: null,
    engineBackupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    startedAt: '2026-12-08T10:00:00.000Z',
    finishedAt: '2026-12-08T10:01:00.000Z',
    durationMs: 60000,
    sizeBytes: '4096',
    chunkCount: 2,
    manifestSha256: 'a'.repeat(64),
    recipientSetFingerprint: 'b'.repeat(64),
    consistency: 'single-snapshot',
    engineVersion: '1',
    progress: null,
    lastHeartbeatAt: null,
    resumable: false,
    canResume: false,
    resumeUnavailableReason: null,
    verifyStatus: 'passed',
    verifiedAt: '2026-12-08T10:02:00.000Z',
    retentionExpiresAt: '2027-01-12T10:01:00.000Z',
    errorCode: null,
    storageProviderId: 'open-mercato/ssh',
    matchesActiveTarget: true,
    isNewestCompleted: true,
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:02:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  scopedHeadersMock.mockImplementation((_headers: Record<string, string>, run: () => Promise<unknown>) => run())
  runMutationMock.mockImplementation(({ operation }: { operation: () => Promise<unknown> }) => operation())
  confirmMock.mockResolvedValue(true)
  surfaceRecordConflictMock.mockReturnValue(false)
})

describe('BackupDestinationCard and BackupHistoryTable provider display', () => {
  it('only offers a replacement verification when the server confirms the lease expired', () => {
    const onVerify = jest.fn()
    const stale = sampleRun({ id: 'stale', verifyStatus: 'running', verificationStale: true })
    render(
      <BackupHistoryTable
        runs={[
          sampleRun({ id: 'live', verifyStatus: 'running', verificationStale: false }),
          sampleRun({ id: 'legacy', verifyStatus: 'running' }),
          sampleRun({ ...stale, id: 'foreign', matchesActiveTarget: false }),
          stale,
        ]}
        loading={false}
        hasMore={false}
        loadingMore={false}
        canManage
        busyRunId={null}
        onLoadMore={jest.fn()}
        onVerify={onVerify}
        onResume={jest.fn()}
        onDownloadManifest={jest.fn()}
        onDelete={jest.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Verify again' }))
    expect(onVerify).toHaveBeenCalledWith(stale)
  })

  it('renders Cloudflare R2 provider badge, bucket, jurisdiction region, and endpoint host without credentials', () => {
    render(<BackupDestinationCard status={baseStatus()} />)
    expect(screen.getByTestId('backups-destination-provider-badge')).toHaveTextContent('open-mercato/cloudflare-r2')
    expect(screen.getByText('Cloudflare R2')).toBeInTheDocument()
    expect(screen.getByText(/prod-backups\/backups · auto \(eu\) · acct123\.eu\.r2\.cloudflarestorage\.com/)).toBeInTheDocument()
  })

  it('renders SSH/SFTP host and remote path cleanly', () => {
    render(
      <BackupDestinationCard
        status={baseStatus({
          target: { kind: 'ssh', providerId: 'open-mercato/ssh', mode: 'remote', label: 'SSH/SFTP · backup.internal' },
          destination: {
            ...baseStatus().destination!,
            kind: 'ssh',
            providerId: 'open-mercato/ssh',
            host: 'backup.internal:2222',
            prefix: '/srv/backups',
            bucket: null,
            region: null,
            endpointHost: null,
          },
        })}
      />,
    )
    expect(screen.getByTestId('backups-destination-provider-badge')).toHaveTextContent('open-mercato/ssh')
    expect(screen.getByText('SSH/SFTP storage host')).toBeInTheDocument()
    expect(screen.getByText('backup.internal:2222 · /srv/backups')).toBeInTheDocument()
  })

  it('renders Azure Blob container and endpoint host cleanly', () => {
    render(
      <BackupDestinationCard
        status={baseStatus({
          target: { kind: 'azure-blob', providerId: 'open-mercato/azure-blob', mode: 'remote', label: 'Azure Blob · prod/backups' },
          destination: {
            ...baseStatus().destination!,
            kind: 'azure-blob',
            providerId: 'open-mercato/azure-blob',
            container: 'db-backups',
            prefix: 'prod',
            endpointHost: 'prodacct.blob.core.windows.net',
            bucket: null,
            region: null,
          },
        })}
      />,
    )
    expect(screen.getByTestId('backups-destination-provider-badge')).toHaveTextContent('open-mercato/azure-blob')
    expect(screen.getByText('Azure Blob Storage')).toBeInTheDocument()
    expect(screen.getByText('db-backups/prod · prodacct.blob.core.windows.net')).toBeInTheDocument()
  })

  it('renders provider-aware CLI restore hint and labels foreign-target rows without misleading commands', () => {
    const runs: BackupRunDto[] = [
      sampleRun(),
      sampleRun({
        id: '22222222-2222-4222-8222-222222222222',
        trigger: 'schedule',
        label: 'Legacy S3 run',
        storageProviderId: null,
        matchesActiveTarget: false,
        isNewestCompleted: false,
      }),
    ]

    render(
      <BackupHistoryTable
        runs={runs}
        loading={false}
        hasMore={false}
        loadingMore={false}
        canManage={true}
        busyRunId={null}
        activeProviderId="open-mercato/ssh"
        activeTargetMode="remote"
        onLoadMore={() => {}}
        onVerify={() => {}}
        onResume={() => {}}
        onDownloadManifest={() => {}}
        onDelete={() => {}}
      />,
    )

    expect(screen.getByTestId('backups-restore-hint')).toHaveTextContent(
      'OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh mercato-backup restore --artifact-id <BACKUP_ID>',
    )
    expect(screen.getByText('open-mercato/ssh')).toBeInTheDocument()
    expect(screen.getByText('Previous target')).toBeInTheDocument()
  })
})

describe('Multi-destination UI components (Phase 4 Steps 4.1-4.3)', () => {
  it.each([
    ['weekly', '0 3 * * 1'],
    ['twice_daily', '0 2,17 * * *'],
  ] as const)('preserves the original cron when editing a label on a legacy %s schedule', async (preset, cron) => {
    const schedule: BackupScheduleDto = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      destinationId: 'offsite-ssh',
      destinationLabel: 'EU Offsite SSH',
      destinationProviderId: 'open-mercato/ssh',
      destinationConfigured: true,
      destinationMissing: false,
      label: 'Nightly',
      enabled: true,
      preset,
      cron,
      timezone: 'UTC',
      verifyAfter: false,
      nextRunAt: null,
      updatedAt: '2026-12-08T10:00:00.000Z',
    }
    const onSaved = jest.fn()
    apiCallMock.mockResolvedValue({ ok: true, result: { schedulerAvailable: true, schedules: [schedule] } })
    render(
      <BackupSchedulesPanel
        configured
        schedulerAvailable
        schedules={[schedule]}
        destinations={sampleDestinations()}
        defaultDestinationId="offsite-ssh"
        canEdit
        onSaved={onSaved}
      />,
    )
    fireEvent.click(screen.getByTestId(`backups-schedule-edit-${schedule.id}`))
    expect(screen.getByTestId('backups-schedule-cron-input')).toHaveValue(cron)
    fireEvent.change(screen.getByTestId('backups-schedule-label-input'), { target: { value: 'Renamed' } })
    fireEvent.click(screen.getByTestId('backups-schedule-dialog-save'))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(JSON.parse(apiCallMock.mock.calls[0][1].body).schedules[0]).toMatchObject({ label: 'Renamed', cron, preset: 'custom' })
  })

  it('renders BackupDestinationsGrid with status, missing hints, selection state, and per-card actions', () => {
    const onRunNow = jest.fn()
    const onFilter = jest.fn()
    const destinations = sampleDestinations()

    render(
      <BackupDestinationsGrid
        destinations={destinations}
        selectedDestinationId="offsite-ssh"
        canManage={true}
        globalConfigured={true}
        onRunNowForDestination={onRunNow}
        onToggleFilterDestination={onFilter}
      />,
    )

    expect(screen.getByTestId('backups-destinations-grid')).toBeInTheDocument()
    expect(screen.getByTestId('backups-destination-card-local-disk')).toBeInTheDocument()
    expect(screen.getByTestId('backups-destination-card-offsite-ssh')).toHaveClass('border-accent-indigo')
    expect(screen.getByTestId('backups-destination-missing-r2-dr')).toHaveTextContent(
      'OM_BACKUP_DEST_R2_DR_R2_BUCKET',
    )
    expect(screen.getByTestId('backups-destination-run-now-r2-dr')).toBeDisabled()
    expect(screen.getByTestId('backups-destination-card-offsite-ssh')).toHaveTextContent(
      'backup-eu.internal:2222 — /srv/backups',
    )

    fireEvent.click(screen.getByTestId('backups-destination-run-now-local-disk'))
    expect(onRunNow).toHaveBeenCalledWith('local-disk')

    fireEvent.click(screen.getByTestId('backups-destination-filter-local-disk'))
    expect(onFilter).toHaveBeenCalledWith('local-disk')
  })

  it('renders BackupCustodyBar and multi-destination BackupKpiRow without middot separators', () => {
    const destinations = sampleDestinations()
    const status = baseStatus({
      multiDestination: true,
      defaultDestinationId: 'offsite-ssh',
      freshnessState: 'stale',
      archiveCount: 26,
      totalSizeBytes: 500 * 1024 * 1024,
      queuedRunCount: 1,
      destinations,
    })

    render(
      <>
        <BackupKpiRow status={status} loading={false} />
        <BackupCustodyBar status={status} />
      </>,
    )

    const custodyBar = screen.getByTestId('backups-custody-bar')
    expect(custodyBar).toHaveTextContent('age X25519 — 2 public keys')
    expect(custodyBar).toHaveTextContent('Identity ready')
    expect(custodyBar).toHaveTextContent('PostgreSQL service bound')
    expect(custodyBar).toHaveTextContent('Credentials hidden — env-only')
    expect(custodyBar.textContent).not.toContain('·')

    const kpiRow = screen.getByTestId('backups-kpi-row')
    expect(kpiRow).toHaveTextContent('1/3 fresh — 1 incomplete')
    expect(kpiRow).toHaveTextContent('26 archives')
    expect(kpiRow).toHaveTextContent('2/3 configured')
    expect(kpiRow).toHaveTextContent('1 queued')
    expect(screen.getByTestId('backups-kpi-destinations-summary')).toHaveTextContent('2 active schedules')
  })

  it('renders BackupRunNowDialog multi-select destination cards, disabled reasons, and FIFO alert', async () => {
    const onConfirm = jest.fn().mockResolvedValue(undefined)
    const destinations = sampleDestinations()
    destinations[1].activeRunId = 'running-ssh-id'

    render(
      <BackupRunNowDialog
        open={true}
        onOpenChange={() => {}}
        expectedDurationMs={9000}
        submitting={false}
        destinations={destinations}
        multiDestination={true}
        globalConfigured={true}
        onConfirm={onConfirm}
      />,
    )

    expect(screen.getByTestId('backups-run-now-dest-local-disk')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('backups-run-now-dest-offsite-ssh')).toBeDisabled()
    expect(screen.getByTestId('backups-run-now-dest-reason-offsite-ssh')).toHaveTextContent(
      'Backup currently running',
    )
    expect(screen.getByTestId('backups-run-now-dest-r2-dr')).toBeDisabled()
    expect(screen.getByTestId('backups-run-now-dest-reason-r2-dr')).toHaveTextContent(
      'Setup incomplete',
    )

    // When 2 destinations are idle, selecting both shows FIFO alert and submits both
    const idleDests = sampleDestinations().slice(0, 2)
    render(
      <BackupRunNowDialog
        open={true}
        onOpenChange={() => {}}
        expectedDurationMs={9000}
        submitting={false}
        destinations={idleDests}
        initialDestinationIds={['offsite-ssh']}
        multiDestination={true}
        globalConfigured={true}
        onConfirm={onConfirm}
      />,
    )

    const localCard = screen.getAllByTestId('backups-run-now-dest-local-disk')[1]
    fireEvent.click(localCard)
    expect(screen.getByTestId('backups-run-now-fifo-alert')).toBeInTheDocument()

    const confirmButtons = screen.getAllByTestId('backups-run-now-confirm')
    expect(confirmButtons[1]).toHaveTextContent('Start backup (2 destinations)')
    fireEvent.click(confirmButtons[1])

    await waitFor(() =>
      expect(onConfirm).toHaveBeenCalledWith({
        label: undefined,
        destinationIds: ['offsite-ssh', 'local-disk'],
      }),
    )
  })

  it('renders BackupCurrentRunCard with active destination badge and queued runs list', () => {
    const activeRun = sampleRun({
      id: 'run-active',
      status: 'running',
      storageDestinationId: 'offsite-ssh',
      destinationLabel: 'EU Offsite SSH',
    })
    const queuedRuns: BackupQueuedRunSummaryDto[] = [
      {
        id: 'run-queued-1',
        destinationId: 'local-disk',
        destinationLabel: 'Local NVMe',
        providerId: 'open-mercato/directory',
        trigger: 'manual',
        label: 'Pre-deploy',
        createdAt: '2026-12-08T10:01:00.000Z',
      },
    ]

    render(<BackupCurrentRunCard activeRun={activeRun} queuedRuns={queuedRuns} />)

    expect(screen.getByTestId('backups-current-run-destination')).toHaveTextContent('EU Offsite SSH')
    expect(screen.getByTestId('backups-queued-runs')).toHaveTextContent('Queued next (1)')
    expect(screen.getByTestId('backups-queued-run-run-queued-1')).toHaveTextContent('Local NVMe')
    expect(screen.getByTestId('backups-queued-run-run-queued-1')).toHaveTextContent('open-mercato/directory')
  })

  it('renders BackupHistoryTable destination filter chips, Destination column, and --destination CLI hint', () => {
    const onSelectDestination = jest.fn()
    const destinations = sampleDestinations().slice(0, 2)
    const runs = [
      sampleRun({
        storageDestinationId: 'offsite-ssh',
        matchedDestinationId: 'offsite-ssh',
        destinationLabel: 'EU Offsite SSH',
        storageProviderId: 'open-mercato/ssh',
      }),
      sampleRun({
        id: '22222222-2222-4222-8222-222222222222',
        matchesActiveTarget: false,
        storageProviderId: 'open-mercato/s3',
      }),
    ]

    render(
      <BackupHistoryTable
        runs={runs}
        loading={false}
        hasMore={false}
        loadingMore={false}
        canManage={true}
        busyRunId={null}
        multiDestination={true}
        destinations={destinations}
        defaultDestinationId="offsite-ssh"
        foreignArchiveCount={1}
        selectedDestinationId="offsite-ssh"
        onSelectDestination={onSelectDestination}
        onLoadMore={() => {}}
        onVerify={() => {}}
        onResume={() => {}}
        onDownloadManifest={() => {}}
        onDelete={() => {}}
      />,
    )

    expect(screen.getByTestId('backups-history-destination-filters')).toBeInTheDocument()
    expect(screen.getByTestId('backups-history-filter-all')).toHaveTextContent('All (27)')
    expect(screen.getByTestId('backups-history-filter-offsite-ssh')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('backups-history-filter-__foreign__')).toHaveTextContent('Previous target (1)')
    expect(screen.getByRole('columnheader', { name: 'Destination' })).toBeInTheDocument()
    expect(screen.getByText('EU Offsite SSH')).toBeInTheDocument()
    expect(screen.getByText('Previous target')).toBeInTheDocument()
    expect(screen.getByTestId('backups-restore-hint')).toHaveTextContent(
      'mercato-backup restore --destination offsite-ssh --artifact-id <BACKUP_ID>',
    )

    fireEvent.click(screen.getByTestId('backups-history-filter-local-disk'))
    expect(onSelectDestination).toHaveBeenCalledWith('local-disk')
  })

  it('renders BackupSchedulesPanel with orphan warning, inline Switch toggle, and Add schedule dialog with FIFO note', async () => {
    const onSaved = jest.fn()
    const destinations = sampleDestinations().slice(0, 2)
    const schedules: BackupScheduleDto[] = [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        destinationId: 'offsite-ssh',
        destinationLabel: 'EU Offsite SSH',
        destinationProviderId: 'open-mercato/ssh',
        destinationConfigured: true,
        destinationMissing: false,
        label: 'Nightly SSH',
        enabled: true,
        preset: 'daily',
        cron: '0 2 * * *',
        timezone: 'UTC',
        verifyAfter: true,
        nextRunAt: '2026-12-09T02:00:00.000Z',
        updatedAt: '2026-12-08T10:00:00.000Z',
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        destinationId: 'removed-s3',
        destinationLabel: null,
        destinationProviderId: null,
        destinationConfigured: false,
        destinationMissing: true,
        label: 'Legacy S3',
        enabled: false,
        preset: 'weekly',
        cron: '0 3 * * 0',
        timezone: 'UTC',
        verifyAfter: false,
        nextRunAt: null,
        updatedAt: '2026-12-08T09:00:00.000Z',
      },
    ]

    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { schedulerAvailable: true, schedules },
    })

    render(
      <BackupSchedulesPanel
        configured={true}
        schedulerAvailable={true}
        schedules={schedules}
        destinations={destinations}
        defaultDestinationId="offsite-ssh"
        canEdit={true}
        onSaved={onSaved}
      />,
    )

    expect(screen.getByTestId('backups-schedules-panel')).toBeInTheDocument()
    expect(screen.getByTestId('backups-schedule-orphan-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2')).toHaveTextContent(
      'Destination removed',
    )
    expect(screen.getByTestId('backups-schedule-toggle-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2')).toBeDisabled()

    // Toggle first schedule off -> PUT with expectedVersions and optimistic-lock header
    fireEvent.click(screen.getByTestId('backups-schedule-toggle-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/backups/schedules', expect.objectContaining({ method: 'PUT' })))
    expect(scopedHeadersMock).toHaveBeenCalledWith(
      { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-12-08T10:00:00.000Z' },
      expect.any(Function),
    )
    const putBody = JSON.parse((apiCallMock.mock.calls[0][1] as { body: string }).body)
    expect(putBody.expectedVersions).toEqual([
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', updatedAt: '2026-12-08T10:00:00.000Z' },
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', updatedAt: '2026-12-08T09:00:00.000Z' },
    ])
    expect(putBody.schedules[0].enabled).toBe(false)

    // Open Add schedule dialog -> default 02:00 UTC overlaps with Nightly SSH -> FIFO overlap note shown
    fireEvent.click(screen.getByTestId('backups-add-schedule-button'))
    expect(screen.getByTestId('backups-schedule-dialog')).toBeInTheDocument()
    expect(screen.getByTestId('backups-schedule-fifo-note')).toBeInTheDocument()
    expect(runMutationMock).toHaveBeenCalled()
  })

  it('preserves unsaved BackupScheduleDialog inputs and BackupRunNowDialog selections across background status polls', async () => {
    const onSaved = jest.fn()
    const onConflictReload = jest.fn(async () => undefined)
    const initialDests = sampleDestinations()
    const schedules: BackupScheduleDto[] = [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        destinationId: 'local-disk',
        destinationLabel: 'Local Disk',
        destinationProviderId: 'open-mercato/directory',
        destinationConfigured: true,
        destinationMissing: false,
        label: 'Daily Local',
        enabled: true,
        preset: 'daily',
        cron: '0 2 * * *',
        timezone: 'UTC',
        verifyAfter: false,
        nextRunAt: '2026-12-09T02:00:00.000Z',
        updatedAt: '2026-12-08T10:00:00.000Z',
      },
    ]

    apiCallMock.mockResolvedValue({
      ok: true,
      status: 200,
      result: { schedulerAvailable: true, schedules },
    })

    const { rerender } = render(
      <BackupSchedulesPanel
        configured={true}
        schedulerAvailable={true}
        schedules={schedules}
        destinations={initialDests}
        defaultDestinationId="local-disk"
        canEdit={true}
        onSaved={onSaved}
        onConflictReload={onConflictReload}
      />,
    )

    fireEvent.click(screen.getByTestId('backups-add-schedule-button'))
    const labelInput = screen.getByTestId('backups-schedule-label-input') as HTMLInputElement
    fireEvent.change(labelInput, { target: { value: 'Unsaved Draft Schedule' } })
    expect(labelInput.value).toBe('Unsaved Draft Schedule')

    // Simulate a background 15s status poll replacing destinations with a fresh array reference
    rerender(
      <BackupSchedulesPanel
        configured={true}
        schedulerAvailable={true}
        schedules={schedules}
        destinations={initialDests.map((d) => ({ ...d }))}
        defaultDestinationId="local-disk"
        canEdit={true}
        onSaved={onSaved}
        onConflictReload={onConflictReload}
      />,
    )
    expect((screen.getByTestId('backups-schedule-label-input') as HTMLInputElement).value).toBe(
      'Unsaved Draft Schedule',
    )

    // Submit via Save button -> routes through useGuardedMutation and saves draft label
    fireEvent.click(screen.getByTestId('backups-schedule-dialog-save'))
    await waitFor(() => expect(onSaved).toHaveBeenCalled())
    expect(runMutationMock).toHaveBeenCalled()

    // Delete schedule via confirm dialog + guarded mutation
    confirmMock.mockResolvedValueOnce(true)
    apiCallMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      result: { schedulerAvailable: true, schedules: [] },
    })
    fireEvent.click(screen.getByTestId('backups-schedule-delete-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'))
    await waitFor(() => expect(confirmMock).toHaveBeenCalled())
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2))

    // Run Now dialog preserves user multi-destination selection across poll refreshes, pruning only newly busy targets
    const onConfirm = jest.fn(async () => undefined)
    const runNowRender = render(
      <BackupRunNowDialog
        open={true}
        onOpenChange={jest.fn()}
        expectedDurationMs={12000}
        submitting={false}
        destinations={initialDests}
        multiDestination={true}
        globalConfigured={true}
        onConfirm={onConfirm}
      />,
    )
    // offsite-ssh is isDefault: true so it starts checked; click local-disk to select both
    fireEvent.click(screen.getByTestId('backups-run-now-dest-local-disk'))
    expect(screen.getByTestId('backups-run-now-dest-local-disk')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('backups-run-now-dest-offsite-ssh')).toHaveAttribute('aria-checked', 'true')

    runNowRender.rerender(
      <BackupRunNowDialog
        open={true}
        onOpenChange={jest.fn()}
        expectedDurationMs={12000}
        submitting={false}
        destinations={initialDests.map((d) => ({ ...d }))}
        multiDestination={true}
        globalConfigured={true}
        onConfirm={onConfirm}
      />,
    )
    expect(screen.getByTestId('backups-run-now-dest-local-disk')).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('backups-run-now-dest-offsite-ssh')).toHaveAttribute('aria-checked', 'true')
  })
})
