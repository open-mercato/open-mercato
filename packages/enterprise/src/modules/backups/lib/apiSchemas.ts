import { z } from 'zod'
import { BACKUP_STORAGE_KINDS } from '@open-mercato/shared/lib/backups/storage-driver'
import {
  backupConsistencySchema,
  backupRunStatusSchema,
  backupRunTriggerSchema,
  backupSchedulePresetSchema,
  backupVerifyStatusSchema,
} from '../data/validators'

export const backupStorageKindSchema = z.enum(BACKUP_STORAGE_KINDS)
export const backupStorageModeSchema = z.enum(['local', 'remote'])

export const backupStorageCapabilitiesSchema = z.object({
  multipartUpload: z.boolean(),
  chunkVerification: z.boolean(),
  orphanedUploadCleanup: z.boolean(),
  atomicManifestPublish: z.boolean(),
})

export const backupStorageEnvHintSchema = z.object({
  envVar: z.string(),
  hintKey: z.string().optional(),
  defaultHint: z.string(),
})

export const backupsErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  missing: z.array(z.string()).optional(),
  activeRunId: z.string().uuid().optional(),
  destinationId: z.string().optional(),
  queuedRunIds: z.array(z.string().uuid()).optional(),
  failedDestinationIds: z.array(z.string()).optional(),
  currentUpdatedAt: z.string().datetime().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
})

export const backupEntityProgressSchema = z.object({
  entityKey: z.string(),
  label: z.string(),
  status: z.enum(['running', 'done', 'failed']),
  rowsDone: z.string(),
  rowsTotal: z.string(),
  rowsTotalExact: z.boolean(),
  bytesDone: z.string(),
  chunksDone: z.number().int(),
  percent: z.number().min(0).max(100),
  updatedAt: z.string(),
})

export const backupRunProgressSchema = z.object({
  phase: z.string(),
  percent: z.number().min(0).max(100),
  entitiesTotal: z.number().int(),
  entitiesDone: z.number().int(),
  entitiesQueued: z.number().int(),
  overallRowsDone: z.string(),
  overallRowsTotal: z.string(),
  overallRowsTotalExact: z.boolean(),
  bytesDone: z.string(),
  chunksDone: z.number().int(),
  runningEntities: z.array(backupEntityProgressSchema),
  recentCompleted: z.array(backupEntityProgressSchema),
  failedEntities: z.array(backupEntityProgressSchema),
  uploadedChunks: z.number().int().optional(),
  updatedAt: z.string(),
})

export const backupRunDtoSchema = z.object({
  id: z.string().uuid(),
  status: backupRunStatusSchema,
  trigger: backupRunTriggerSchema,
  scheduleId: z.string().uuid().nullable(),
  triggeredByUserId: z.string().uuid().nullable(),
  label: z.string().nullable(),
  progressJobId: z.string().uuid().nullable(),
  engineBackupId: z.string().uuid().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nullable(),
  sizeBytes: z.string().nullable(),
  chunkCount: z.number().int().nullable(),
  manifestSha256: z.string().nullable(),
  recipientSetFingerprint: z.string().nullable(),
  consistency: backupConsistencySchema.nullable(),
  engineVersion: z.string().nullable(),
  progress: backupRunProgressSchema.nullable(),
  lastHeartbeatAt: z.string().nullable(),
  resumable: z.boolean(),
  canResume: z.boolean(),
  deletionPending: z.boolean().optional(),
  resumeUnavailableReason: z.string().nullable(),
  verifyStatus: backupVerifyStatusSchema,
  verificationStale: z.boolean().optional(),
  verifiedAt: z.string().nullable(),
  retentionExpiresAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  storageProviderId: z.string().nullable().optional(),
  storageDestinationId: z.string().nullable().optional(),
  destinationLabel: z.string().nullable().optional(),
  matchedDestinationId: z.string().nullable().optional(),
  matchesActiveTarget: z.boolean().optional(),
  isNewestCompleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const backupQueuedRunSummarySchema = z.object({
  id: z.string().uuid(),
  destinationId: z.string().nullable(),
  destinationLabel: z.string().nullable(),
  providerId: z.string().nullable(),
  trigger: backupRunTriggerSchema,
  label: z.string().nullable(),
  createdAt: z.string(),
})

export const backupDestinationStatusSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  configured: z.boolean(),
  missing: z.array(z.string()),
  missingHints: z.array(backupStorageEnvHintSchema),
  errorCode: z.string().nullable(),
  providerId: z.string().nullable(),
  kind: backupStorageKindSchema.nullable(),
  mode: backupStorageModeSchema.nullable(),
  capabilities: backupStorageCapabilitiesSchema.optional(),
  locationSummary: z.string().nullable(),
  bucket: z.string().nullable(),
  container: z.string().nullable(),
  host: z.string().nullable(),
  region: z.string().nullable(),
  prefix: z.string().nullable(),
  endpointHost: z.string().nullable(),
  directoryName: z.string().nullable(),
  retentionDays: z.number().int(),
  freshnessHours: z.number(),
  freshnessState: z.enum(['ok', 'stale', 'never']),
  lastCompletedAt: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  lastStatus: backupRunStatusSchema.nullable(),
  lastCompletedDurationMs: z.number().nullable(),
  activeRunId: z.string().uuid().nullable(),
  pendingRunId: z.string().uuid().nullable(),
  archiveCount: z.number().int(),
  totalSizeBytes: z.number(),
  scheduleCount: z.number().int(),
})

export const backupStatusResponseSchema = z.object({
  freshnessState: z.enum(['ok', 'stale', 'never']),
  freshnessThresholdHours: z.number(),
  lastCompletedAt: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  lastStatus: backupRunStatusSchema.nullable(),
  lastCompletedDurationMs: z.number().nullable(),
  activeRunId: z.string().uuid().nullable(),
  archiveCount: z.number().int(),
  totalSizeBytes: z.number(),
  retentionDays: z.number().int(),
  recipientSetFingerprint: z.string().nullable(),
  recipientCount: z.number().int(),
  target: z
    .object({
      kind: backupStorageKindSchema,
      providerId: z.string().optional(),
      mode: backupStorageModeSchema.optional(),
      label: z.string(),
      capabilities: backupStorageCapabilitiesSchema.optional(),
    })
    .nullable(),
  destination: z
    .object({
      kind: backupStorageKindSchema.nullable(),
      providerId: z.string().nullable().optional(),
      mode: backupStorageModeSchema.nullable().optional(),
      label: z.string().nullable(),
      bucket: z.string().nullable(),
      container: z.string().nullable().optional(),
      host: z.string().nullable().optional(),
      region: z.string().nullable(),
      prefix: z.string().nullable(),
      endpointHost: z.string().nullable(),
      directoryName: z.string().nullable(),
      encryptionAlgorithm: z.literal('age-x25519'),
      recipientCount: z.number().int(),
      recipientSetFingerprint: z.string().nullable(),
      verifyIdentityConfigured: z.boolean(),
      sourceServiceConfigured: z.boolean(),
    })
    .optional(),
  multiDestination: z.boolean().optional(),
  defaultDestinationId: z.string().nullable().optional(),
  queuedRunCount: z.number().int().optional(),
  queuedRuns: z.array(backupQueuedRunSummarySchema).optional(),
  destinations: z.array(backupDestinationStatusSchema).optional(),
  providerWarnings: z.array(z.string()).optional(),
  foreignArchiveCount: z.number().int().optional(),
  configured: z.boolean(),
  missing: z.array(z.string()),
  missingHints: z.array(backupStorageEnvHintSchema).optional(),
  schedulerAvailable: z.boolean(),
  requireVerifiedForFreshness: z.boolean(),
  permissions: z.object({
    canManage: z.boolean(),
    canSchedule: z.boolean(),
  }),
})

export const backupScheduleDtoSchema = z.object({
  id: z.string().uuid(),
  destinationId: z.string().optional(),
  destinationLabel: z.string().nullable().optional(),
  destinationProviderId: z.string().nullable().optional(),
  destinationConfigured: z.boolean().optional(),
  destinationMissing: z.boolean().optional(),
  label: z.string().nullable().optional(),
  enabled: z.boolean(),
  preset: backupSchedulePresetSchema,
  cron: z.string(),
  timezone: z.literal('UTC'),
  verifyAfter: z.boolean(),
  nextRunAt: z.string().nullable(),
  updatedAt: z.string().datetime(),
})

export const backupSchedulesResponseSchema = z.object({
  schedulerAvailable: z.boolean(),
  schedules: z.array(backupScheduleDtoSchema),
})
