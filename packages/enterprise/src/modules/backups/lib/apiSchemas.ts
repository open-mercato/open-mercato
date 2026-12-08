import { z } from 'zod'
import {
  backupConsistencySchema,
  backupRunStatusSchema,
  backupRunTriggerSchema,
  backupSchedulePresetSchema,
  backupVerifyStatusSchema,
} from '../data/validators'

export const backupsErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  missing: z.array(z.string()).optional(),
  activeRunId: z.string().uuid().optional(),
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
  verifiedAt: z.string().nullable(),
  retentionExpiresAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  isNewestCompleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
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
      kind: z.enum(['s3', 'directory']),
      label: z.string(),
    })
    .nullable(),
  destination: z
    .object({
      kind: z.enum(['s3', 'directory']).nullable(),
      label: z.string().nullable(),
      bucket: z.string().nullable(),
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
  configured: z.boolean(),
  missing: z.array(z.string()),
  schedulerAvailable: z.boolean(),
  requireVerifiedForFreshness: z.boolean(),
  permissions: z.object({
    canManage: z.boolean(),
    canSchedule: z.boolean(),
  }),
})

export const backupScheduleDtoSchema = z.object({
  id: z.string().uuid(),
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
