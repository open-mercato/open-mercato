import { z } from 'zod'
import { DATA_EXIT_SUBJECT_ACTIONS } from '../../../lib/data-exit-subject-contract'
import {
  PRIVACY_ACTION_CONFIRMATION_STATES,
  PRIVACY_CLOSE_DISPOSITIONS,
  PRIVACY_DECISION_CODES,
  PRIVACY_IDENTITY_ASSURANCE_STATES,
  PRIVACY_IP_ATTRIBUTIONS,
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
