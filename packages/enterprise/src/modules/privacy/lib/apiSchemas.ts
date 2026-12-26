import { z } from 'zod'
import { DATA_EXIT_SUBJECT_ACTIONS } from '../../../lib/data-exit-subject-contract'
import {
  PRIVACY_ACTION_CONFIRMATION_STATES,
  PRIVACY_CLOSE_DISPOSITIONS,
  PRIVACY_DECISION_CODES,
  PRIVACY_IDENTITY_ASSURANCE_STATES,
  PRIVACY_IP_ATTRIBUTIONS,
  PRIVACY_OPERATION_KINDS,
  PRIVACY_OPERATION_STATUSES,
  PRIVACY_OPERATION_TRIGGER_SOURCES,
  PRIVACY_PORTAL_STATUSES,
  PRIVACY_RECORDER_ACTOR_KINDS,
  PRIVACY_REQUEST_SOURCES,
  PRIVACY_REQUEST_STATES,
  PRIVACY_REQUESTED_RIGHTS,
  PRIVACY_REQUESTER_ACTOR_KINDS,
  PRIVACY_VERIFICATION_METHODS,
} from './constants'

export const privacyErrorSchema = z.object({
  error: z.string(),
  code: z.string(),
})

export const privacySubjectRefOutSchema = z.object({
  kind: z.string(),
  id: z.string(),
  maskedLabel: z.string().optional(),
})

export const privacyListRowSchema = z.object({
  id: z.string().uuid(),
  receipt: z.string(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid().nullable(),
  requestedRight: z.enum(PRIVACY_REQUESTED_RIGHTS),
  source: z.enum(PRIVACY_REQUEST_SOURCES),
  identityAssuranceState: z.enum(PRIVACY_IDENTITY_ASSURANCE_STATES),
  state: z.enum(PRIVACY_REQUEST_STATES),
  subjectLabel: z.string().nullable(),
  hasVerifiedSubject: z.boolean(),
  hasControllerReference: z.boolean(),
  linkedRunId: z.string().uuid().nullable(),
  linkedRunStatus: z.string().nullable(),
  linkedRunAction: z.enum(DATA_EXIT_SUBJECT_ACTIONS).nullable(),
  appliedDestructiveEffect: z.boolean(),
  disposition: z.enum(PRIVACY_CLOSE_DISPOSITIONS).nullable(),
  receivedAt: z.string(),
  reviewTargetAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().nullable(),
  responseRecordedAt: z.string().nullable(),
  nextAction: z.string(),
})

export const privacyActionViewSchema = z.object({
  id: z.string().uuid(),
  attemptId: z.string().uuid(),
  action: z.enum(DATA_EXIT_SUBJECT_ACTIONS),
  confirmationState: z.enum(PRIVACY_ACTION_CONFIRMATION_STATES),
  requiresIndependentApproval: z.boolean(),
  linkedRunId: z.string().uuid().nullable(),
  linkedRunStatus: z.string().nullable(),
  appliedEffects: z.boolean(),
  deliveryExpiredAt: z.string().nullable(),
  lastErrorCode: z.string().nullable(),
  expiresAt: z.string(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
})

export const privacyEventViewSchema = z.object({
  id: z.string().uuid(),
  actorKind: z.enum(['customer', 'staff', 'system', 'mcp']),
  actorUserId: z.string().uuid().nullable(),
  decisionCode: z.enum(PRIVACY_DECISION_CODES),
  action: z.enum(DATA_EXIT_SUBJECT_ACTIONS).nullable(),
  attemptId: z.string().uuid().nullable(),
  linkedRunId: z.string().uuid().nullable(),
  disposition: z.enum(PRIVACY_CLOSE_DISPOSITIONS).nullable(),
  createdAt: z.string(),
})

export const privacyDetailSchema = privacyListRowSchema.extend({
  requesterActorKind: z.enum(PRIVACY_REQUESTER_ACTOR_KINDS),
  recorderActorKind: z.enum(PRIVACY_RECORDER_ACTOR_KINDS),
  recordedByUserId: z.string().uuid().nullable(),
  approvedByUserId: z.string().uuid().nullable(),
  candidateSubject: privacySubjectRefOutSchema.nullable(),
  verifiedSubject: privacySubjectRefOutSchema.nullable(),
  verificationMethod: z.enum(PRIVACY_VERIFICATION_METHODS).nullable(),
  verifiedByUserId: z.string().uuid().nullable(),
  verifiedAt: z.string().nullable(),
  closedByUserId: z.string().uuid().nullable(),
  evidenceScrubbedAt: z.string().nullable(),
  retentionExpiresAt: z.string().nullable(),
  activeActionId: z.string().uuid().nullable(),
  linkedRun: z.record(z.string(), z.unknown()).nullable(),
  actions: z.array(privacyActionViewSchema),
  events: z.array(privacyEventViewSchema),
  dataExitCapabilities: z
    .object({
      available: z.boolean(),
      actions: z.object({
        export: z.boolean(),
        anonymize: z.boolean(),
        hard_delete: z.boolean(),
      }),
      requireTwoPersonErasureApproval: z.boolean(),
    })
    .optional(),
})

export const privacyResolveResponseSchema = z.object({
  subjects: z.array(
    privacySubjectRefOutSchema.extend({
      maskedLabel: z.string(),
      matchedBy: z.array(z.object({ kind: z.string(), moduleId: z.string() })),
      defaultSelected: z.boolean(),
    }),
  ),
  unmatchedKinds: z.array(z.string()),
  scanIncomplete: z.boolean(),
  lookupFailures: z.array(z.object({ classId: z.string(), moduleId: z.string() })).optional(),
})

export const privacyPreviewResponseSchema = z.object({
  planReference: z.string(),
  planDigest: z.string(),
  action: z.enum(DATA_EXIT_SUBJECT_ACTIONS),
  scope: z.object({ tenantId: z.string().uuid(), organizationId: z.string().uuid().nullable() }),
  subjects: z.array(privacySubjectRefOutSchema),
  modules: z.array(
    z.object({
      moduleId: z.string(),
      classId: z.string(),
      records: z.number(),
      files: z.number(),
      bytes: z.number().nullable(),
      retained: z.boolean().optional(),
      blocked: z.boolean().optional(),
      reason: z.string().optional(),
    }),
  ),
  retainedCategories: z.array(z.object({ moduleId: z.string(), category: z.string(), reason: z.string() })),
  blockers: z.array(z.object({ moduleId: z.string(), code: z.string(), reason: z.string() })),
  totals: z.object({ records: z.number(), files: z.number(), bytes: z.number() }),
  requiresIndependentApproval: z.boolean(),
  expiresAt: z.string(),
})

export const privacyEvidenceSchema = z.object({
  requestId: z.string().uuid(),
  receipt: z.string(),
  source: z.enum(PRIVACY_REQUEST_SOURCES),
  requesterActorKind: z.enum(PRIVACY_REQUESTER_ACTOR_KINDS),
  recorderActorKind: z.enum(PRIVACY_RECORDER_ACTOR_KINDS),
  recordedByUserId: z.string().uuid().nullable(),
  approvedByUserId: z.string().uuid().nullable(),
  sourceIp: z.string().nullable(),
  sourceIpAttribution: z.enum(PRIVACY_IP_ATTRIBUTIONS),
  sourceIpExpiresAt: z.string().nullable(),
  sourceIpScrubbedAt: z.string().nullable(),
  controllerReference: z.string().nullable(),
  receivedAt: z.string(),
  createdAt: z.string(),
})

export const privacyPortalReceiptSchema = z.object({
  receipt: z.string(),
  receivedAt: z.string(),
  status: z.enum(PRIVACY_PORTAL_STATUSES),
})

export const privacyRetentionClassSettingSchema = z.object({
  classId: z.string(),
  settingKey: z.string(),
  days: z.number().int().min(0).nullable(),
  moduleId: z.string(),
  minDays: z.number().int().min(1),
  recommendedDays: z.number().int().min(1).nullable(),
  installationDefaultDays: z.number().int().min(1).nullable(),
  labelKey: z.string().nullable(),
})

export const privacyRetentionSettingsResponseSchema = z.object({
  classes: z.array(privacyRetentionClassSettingSchema),
  updatedAt: z.string().nullable(),
})

export const privacyRetentionSettingsUpdateBodySchema = z.object({
  days: z.record(z.string(), z.number().int().min(0).nullable()),
  tenantId: z.string().uuid().optional(),
})

export const privacyOptimisticLockConflictSchema = z.object({
  error: z.string(),
  code: z.string(),
  currentUpdatedAt: z.string(),
  expectedUpdatedAt: z.string(),
})

export const privacyUnresolvedStoreSchema = z.object({
  code: z.string(),
  classId: z.string().optional(),
  moduleId: z.string().optional(),
  reason: z.string().optional(),
})

export const privacyRetentionPreviewClassSchema = z.object({
  classId: z.string(),
  moduleId: z.string(),
  settingKey: z.string(),
  days: z.number().int().min(1).nullable(),
  minDays: z.number().int().min(1),
  cutoffAt: z.string().nullable(),
  status: z.enum(['active', 'unset', 'handler_unavailable', 'error']),
  deleted: z.number().int().min(0),
  anonymized: z.number().int().min(0),
  done: z.boolean(),
  truncated: z.boolean(),
})

export const privacyRetentionPreviewTotalsSchema = z.object({
  deleted: z.number().int().min(0),
  anonymized: z.number().int().min(0),
  activeClasses: z.number().int().min(0),
  unsetClasses: z.number().int().min(0),
  unavailableClasses: z.number().int().min(0),
  truncatedClasses: z.number().int().min(0),
})

export const privacyRetentionPreviewResponseSchema = z.object({
  planHash: z.string(),
  planDigest: z.string(),
  tenantId: z.string().uuid(),
  expiresAt: z.string(),
  classes: z.array(privacyRetentionPreviewClassSchema),
  totals: privacyRetentionPreviewTotalsSchema,
  unresolvedStores: z.array(privacyUnresolvedStoreSchema),
  canApply: z.boolean(),
})

export const privacyRetentionInstallationPreviewResponseSchema = z.object({
  scope: z.literal('installation'),
  tenants: z.array(privacyRetentionPreviewResponseSchema),
})

export const privacyRetentionPreviewUnionResponseSchema = z.union([
  privacyRetentionPreviewResponseSchema,
  privacyRetentionInstallationPreviewResponseSchema,
])

export const privacyRetentionApplyResponseSchema = z.object({
  operationId: z.string().uuid(),
  status: z.enum(PRIVACY_OPERATION_STATUSES),
})

export const privacyRetentionScheduleResponseSchema = z.object({
  scheduleId: z.string().uuid(),
  enabled: z.boolean(),
  nextRunAt: z.string().nullable(),
})

export const privacyOperationStatusResponseSchema = z.object({
  operationId: z.string().uuid(),
  kind: z.enum(PRIVACY_OPERATION_KINDS),
  tenantId: z.string().uuid(),
  status: z.enum(PRIVACY_OPERATION_STATUSES),
  triggerSource: z.enum(PRIVACY_OPERATION_TRIGGER_SOURCES),
  planDigest: z.string(),
  counts: z.record(z.string(), z.unknown()),
  unresolvedStores: z.array(privacyUnresolvedStoreSchema),
  lastErrorCode: z.string().nullable(),
  attemptCount: z.number().int().min(0),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const privacyTenantPurgePreviewCountsSchema = z.object({
  tables: z.record(z.string(), z.number().int().min(0)),
  outsideInventory: z.record(z.string(), z.number().int().min(0)),
  files: z.object({
    attachments: z.number().int().min(0),
    dataExitParts: z.number().int().min(0),
    externalClasses: z.record(z.string(), z.number().int().min(0)),
  }),
  search: z.object({
    strategies: z.array(z.string()),
    entityCount: z.number().int().min(0),
  }),
  totalRows: z.number().int().min(0),
  totalFiles: z.number().int().min(0),
})

export const privacyTenantPurgePreviewResponseSchema = z.object({
  tenantId: z.string().uuid(),
  counts: privacyTenantPurgePreviewCountsSchema,
  unresolvedStores: z.array(privacyUnresolvedStoreSchema),
  canApply: z.boolean(),
  planHash: z.string(),
  planDigest: z.string(),
  expiresAt: z.string(),
  confirmationPhrase: z.string(),
})

export const privacyTenantPurgeApplyResponseSchema = z.object({
  operationId: z.string().uuid(),
  status: z.enum(PRIVACY_OPERATION_STATUSES),
})
