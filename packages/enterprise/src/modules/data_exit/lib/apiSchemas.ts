import { z } from 'zod'
import { DATA_EXIT_PROFILES } from '@open-mercato/shared/modules/data-exit'

export const dataExitErrorSchema = z.object({ error: z.string() }).passthrough()

export const dataExitTotalsSchema = z.object({
  records: z.number(),
  files: z.number(),
  bytes: z.number(),
  parts: z.number(),
})

export const dataExitUnresolvedSourceSchema = z.object({
  kind: z.enum(['entity_projection', 'strategy_projection', 'external_object_source', 'external_object']),
  moduleId: z.string(),
  target: z.string(),
  reason: z.string(),
})

export const dataExitPlanSkipSchema = z.object({
  moduleId: z.string(),
  table: z.string(),
  entityId: z.string().nullable(),
  reason: z.string(),
  detail: z.string().optional(),
})

export const dataExitGdprReturnSummarySchema = z.object({
  profile: z.literal('gdpr_return'),
  coveredModules: z.number(),
  policyExemptionsCount: z.number(),
  unresolvedCount: z.number(),
  unresolvedSources: z.array(dataExitUnresolvedSourceSchema),
  omittedColumnsCount: z.number(),
  omittedNestedPathsCount: z.number(),
  externalObjectsOk: z.number(),
  externalObjectsFailed: z.number(),
})

export const dataExitEstimateResponseSchema = z.object({
  profile: z.enum(DATA_EXIT_PROFILES).optional(),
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
  policyExemptions: z.array(dataExitPlanSkipSchema).optional(),
  unresolvedSources: z.array(dataExitUnresolvedSourceSchema).optional(),
  externalObjectSources: z
    .array(
      z.object({
        sourceId: z.string(),
        moduleId: z.string(),
        kind: z.string(),
        objects: z.number(),
        bytes: z.number(),
        status: z.enum(['ok', 'failed']),
      }),
    )
    .optional(),
  incomplete: z.boolean().optional(),
})

export const dataExitRunSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  kind: z.string(),
  profile: z.enum(DATA_EXIT_PROFILES).optional(),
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
  gdprReturnSummary: dataExitGdprReturnSummarySchema.nullable().optional(),
  subjectSummary: z
    .object({
      count: z.number(),
      maskedLabels: z.array(z.string()),
      identifierKinds: z.array(z.string()),
    })
    .nullable()
    .optional(),
  erasurePolicy: z.string().nullable().optional(),
  reasonCode: z.string().nullable().optional(),
  ticketRef: z.string().nullable().optional(),
  approvalExpiresAt: z.string().nullable().optional(),
  approvedByUserId: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  rejectedByUserId: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  reportExpiresAt: z.string().nullable().optional(),
  erasureSummary: z
    .object({
      subjectsCount: z.number(),
      deleted: z.number(),
      anonymized: z.number(),
      retained: z.number(),
      certificateSha256: z.string().nullable(),
    })
    .nullable()
    .optional(),
  hasCertificate: z.boolean().optional(),
  certificateExpired: z.boolean().optional(),
  domainEffectsCommitted: z.boolean().optional(),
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

export const dataExitErasureBlockerSchema = z.object({
  reason: z.string(),
  classId: z.string(),
  moduleId: z.string(),
  count: z.number(),
  retainedUntil: z.string().nullable().optional(),
  canFallbackAnonymize: z.boolean(),
  message: z.string().optional(),
  subject: z.object({ kind: z.string(), id: z.string() }).optional(),
})

export const dataExitErasureTableBreakdownSchema = z.object({
  table: z.string(),
  deleted: z.number().optional(),
  anonymized: z.number().optional(),
  retained: z.number().optional(),
  files: z.number().optional(),
})

export const dataExitErasurePreviewClassSchema = z.object({
  classId: z.string(),
  moduleId: z.string(),
  erasePhase: z.enum(['dependant', 'root', 'post_erase']),
  tables: z.array(z.string()),
  supportedModes: z.array(z.enum(['anonymize', 'hard_delete'])),
  deleted: z.number(),
  anonymized: z.number(),
  retained: z.array(z.unknown()),
  filesToDelete: z.number(),
  blockers: z.array(dataExitErasureBlockerSchema),
  tableBreakdown: z.array(dataExitErasureTableBreakdownSchema),
  status: z.enum(['ready', 'blocked', 'zero_match', 'unsupported']),
})

export const dataExitErasurePreviewResponseSchema = z.object({
  previewId: z.string().uuid(),
  planHash: z.string(),
  planDigest: z.string(),
  expiresAt: z.string(),
  mode: z.enum(['anonymize', 'hard_delete']),
  hardDeletePolicy: z.enum(['strict', 'fallback_anonymize']),
  canApply: z.boolean(),
  classes: z.array(dataExitErasurePreviewClassSchema),
  totals: z.object({
    deleted: z.number(),
    anonymized: z.number(),
    retained: z.number(),
    blockers: z.number(),
    filesToDelete: z.number(),
  }),
  blockers: z.array(dataExitErasureBlockerSchema),
  notCovered: z.array(
    z.object({
      moduleId: z.string(),
      reason: z.string(),
      tables: z.array(z.string()).optional(),
    }),
  ),
  subjectKeys: z.array(z.string()),
  confirmationPhrase: z.string(),
})

export const dataExitErasureSubmitResponseSchema = z.object({
  runId: z.string().uuid(),
  status: z.enum(['queued', 'pending_approval']),
  approvalExpiresAt: z.string().nullable().optional(),
  progressJobId: z.string().nullable().optional(),
})
