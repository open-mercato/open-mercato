/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { BackupDestinationCard } from '../components/BackupDestinationCard'
import { BackupHistoryTable } from '../components/BackupHistoryTable'
import type { BackupRunDto, BackupStatusDto } from '../components/types'

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({
    columns,
    data,
  }: {
    columns: Array<{ id?: string; header?: string; cell?: (ctx: { row: { original: BackupRunDto } }) => React.ReactNode }>
    data: BackupRunDto[]
  }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={row.id}>
            {columns.map((col, idx) => (
              <td key={col.id ?? idx}>{col.cell ? col.cell({ row: { original: row } }) : null}</td>
            ))}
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

describe('BackupDestinationCard and BackupHistoryTable provider display', () => {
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
      {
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
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        status: 'completed',
        trigger: 'schedule',
        scheduleId: null,
        triggeredByUserId: null,
        label: 'Legacy S3 run',
        progressJobId: null,
        engineBackupId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        startedAt: '2026-12-07T02:00:00.000Z',
        finishedAt: '2026-12-07T02:02:00.000Z',
        durationMs: 120000,
        sizeBytes: '8192',
        chunkCount: 4,
        manifestSha256: 'c'.repeat(64),
        recipientSetFingerprint: 'b'.repeat(64),
        consistency: 'single-snapshot',
        engineVersion: '1',
        progress: null,
        lastHeartbeatAt: null,
        resumable: false,
        canResume: false,
        resumeUnavailableReason: null,
        verifyStatus: 'passed',
        verifiedAt: '2026-12-07T02:03:00.000Z',
        retentionExpiresAt: '2027-01-11T02:02:00.000Z',
        errorCode: null,
        storageProviderId: null,
        matchesActiveTarget: false,
        isNewestCompleted: false,
        createdAt: '2026-12-07T02:00:00.000Z',
        updatedAt: '2026-12-07T02:03:00.000Z',
      },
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
