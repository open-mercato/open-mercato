import { z } from 'zod'

export const dataExitErrorSchema = z.object({ error: z.string() }).passthrough()

export const dataExitTotalsSchema = z.object({
  records: z.number(),
  files: z.number(),
  bytes: z.number(),
  parts: z.number(),
})

export const dataExitEstimateResponseSchema = z.object({
  modules: z.array(
    z.object({
      moduleId: z.string(),
      strategyId: z.string(),
      format: z.string(),
      records: z.number(),
      files: z.number(),
      bytes: z.number(),
      exact: z.boolean(),
      excludedTenantShared: z.number().optional(),
    }),
  ),
  totals: z.object({ records: z.number(), files: z.number(), bytes: z.number() }),
  estimatedParts: z.number(),
  skippedTables: z.number(),
})

export const dataExitRunSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  kind: z.string(),
  mode: z.enum(['encrypted', 'plain']),
  includeFiles: z.boolean(),
  archiveEncrypted: z.boolean().optional(),
  partSizeBytes: z.number(),
  moduleIds: z.array(z.string()).nullable(),
  status: z.string(),
  abandoned: z.boolean(),
  resumable: z.boolean(),
  cancelRequested: z.boolean(),
  scheduledFor: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  retentionExpiresAt: z.string().nullable(),
  requestedByUserId: z.string().nullable(),
  progressJobId: z.string().nullable(),
  totals: dataExitTotalsSchema,
  estimate: z.unknown().nullable(),
  subjectSummary: z
    .object({
      count: z.number(),
      maskedLabels: z.array(z.string()),
      identifierKinds: z.array(z.string()),
    })
    .nullable()
    .optional(),
  attempt: z.number(),
  lastHeartbeatAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const dataExitRunItemSchema = z.object({
  id: z.string().uuid(),
  moduleId: z.string(),
  strategyId: z.string(),
  format: z.string(),
  status: z.string(),
  recordsDone: z.number(),
  recordsEstimated: z.number().nullable(),
  bytesDone: z.number(),
  filesDone: z.number(),
  restarted: z.boolean(),
  errorCode: z.string().nullable(),
})

export const dataExitPartSchema = z.object({
  seq: z.number(),
  sizeBytes: z.number(),
  sha256: z.string(),
  entries: z.number(),
  oversize: z.boolean(),
  sealedAt: z.string(),
  available: z.boolean(),
})

export const dataExitRunTransitionSchema = z.object({ id: z.string().uuid(), status: z.string(), cancelRequested: z.boolean() })
