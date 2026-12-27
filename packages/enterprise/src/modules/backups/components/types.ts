import type {
  BackupStorageCapabilities,
  BackupStorageEnvHint,
  BackupStorageKind,
  BackupStorageMode,
} from '@open-mercato/shared/lib/backups/storage-driver'
import type {
  BackupConsistencyMode,
  BackupRunProgress,
  BackupRunStatus,
  BackupRunTrigger,
  BackupVerifyStatus,
} from '../data/entities'
import type { BackupSchedulePreset } from '../data/validators'

export interface BackupDestinationDto {
  kind: BackupStorageKind | null
  providerId?: string | null
  mode?: BackupStorageMode | null
  label: string | null
  bucket: string | null
  container?: string | null
  host?: string | null
  region: string | null
  prefix: string | null
  endpointHost: string | null
  directoryName: string | null
  encryptionAlgorithm: 'age-x25519'
  recipientCount: number
  recipientSetFingerprint: string | null
  verifyIdentityConfigured: boolean
  sourceServiceConfigured: boolean
}

export interface BackupQueuedRunSummaryDto {
  id: string
  destinationId: string | null
  destinationLabel: string | null
  providerId: string | null
  trigger: BackupRunTrigger
  label: string | null
  createdAt: string
}

export interface BackupDestinationStatusDto {
  id: string
  label: string
  isDefault: boolean
  configured: boolean
  missing: string[]
  missingHints: BackupStorageEnvHint[]
  errorCode: string | null
  providerId: string | null
  kind: BackupStorageKind | null
  mode: BackupStorageMode | null
  capabilities?: BackupStorageCapabilities
  locationSummary: string | null
  bucket: string | null
  container: string | null
  host: string | null
  region: string | null
  prefix: string | null
  endpointHost: string | null
  directoryName: string | null
  retentionDays: number
  freshnessHours: number
  freshnessState: 'ok' | 'stale' | 'never'
  lastCompletedAt: string | null
  lastVerifiedAt: string | null
  lastStatus: BackupRunStatus | null
  lastCompletedDurationMs: number | null
  activeRunId: string | null
  pendingRunId: string | null
  archiveCount: number
  totalSizeBytes: number
  scheduleCount: number
}

export interface BackupStatusDto {
  freshnessState: 'ok' | 'stale' | 'never'
  freshnessThresholdHours: number
  lastCompletedAt: string | null
  lastVerifiedAt: string | null
  lastStatus: BackupRunStatus | null
  lastCompletedDurationMs: number | null
  activeRunId: string | null
  archiveCount: number
  foreignArchiveCount?: number
  totalSizeBytes: number
  retentionDays: number
  recipientSetFingerprint: string | null
  recipientCount: number
  target: {
    kind: BackupStorageKind
    providerId?: string
    mode?: BackupStorageMode
    label: string
    capabilities?: BackupStorageCapabilities
  } | null
  destination?: BackupDestinationDto
  multiDestination?: boolean
  defaultDestinationId?: string | null
  queuedRunCount?: number
  queuedRuns?: BackupQueuedRunSummaryDto[]
  destinations?: BackupDestinationStatusDto[]
  providerWarnings?: string[]
  configured: boolean
  missing: string[]
  missingHints?: BackupStorageEnvHint[]
  schedulerAvailable: boolean
  requireVerifiedForFreshness: boolean
  permissions?: {
    canManage: boolean
    canSchedule: boolean
  }
}

export interface BackupRunDto {
  id: string
  status: BackupRunStatus
  trigger: BackupRunTrigger
  scheduleId: string | null
  triggeredByUserId: string | null
  label: string | null
  progressJobId: string | null
  engineBackupId: string | null
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  sizeBytes: string | null
  chunkCount: number | null
  manifestSha256: string | null
  recipientSetFingerprint: string | null
  consistency: BackupConsistencyMode | null
  engineVersion: string | null
  progress: BackupRunProgress | null
  lastHeartbeatAt: string | null
  resumable: boolean
  canResume: boolean
  deletionPending?: boolean
  resumeUnavailableReason: string | null
  verifyStatus: BackupVerifyStatus
  verificationStale?: boolean
  verifiedAt: string | null
  retentionExpiresAt: string | null
  errorCode: string | null
  storageProviderId?: string | null
  storageDestinationId?: string | null
  destinationLabel?: string | null
  matchedDestinationId?: string | null
  matchesActiveTarget?: boolean
  isNewestCompleted: boolean
  createdAt: string
  updatedAt: string
}

export interface BackupRunsListDto {
  items: BackupRunDto[]
  nextCursor: string | null
  hasMore: boolean
}

export interface BackupScheduleDto {
  id: string
  destinationId?: string
  destinationLabel?: string | null
  destinationProviderId?: string | null
  destinationConfigured?: boolean
  destinationMissing?: boolean
  label?: string | null
  enabled: boolean
  preset: BackupSchedulePreset
  cron: string
  timezone: 'UTC'
  verifyAfter: boolean
  nextRunAt: string | null
  updatedAt: string
}

export interface BackupSchedulesResponseDto {
  schedulerAvailable: boolean
  schedules: BackupScheduleDto[]
}
