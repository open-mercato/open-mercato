import type {
  BackupConsistencyMode,
  BackupRunProgress,
  BackupRunStatus,
  BackupRunTrigger,
  BackupVerifyStatus,
} from '../data/entities'
import type { BackupSchedulePreset } from '../data/validators'

export interface BackupDestinationDto {
  kind: 's3' | 'directory' | null
  label: string | null
  bucket: string | null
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

export interface BackupStatusDto {
  freshnessState: 'ok' | 'stale' | 'never'
  freshnessThresholdHours: number
  lastCompletedAt: string | null
  lastVerifiedAt: string | null
  lastStatus: BackupRunStatus | null
  lastCompletedDurationMs: number | null
  activeRunId: string | null
  archiveCount: number
  totalSizeBytes: number
  retentionDays: number
  recipientSetFingerprint: string | null
  recipientCount: number
  target: { kind: 's3' | 'directory'; label: string } | null
  destination?: BackupDestinationDto
  configured: boolean
  missing: string[]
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
  verifiedAt: string | null
  retentionExpiresAt: string | null
  errorCode: string | null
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
