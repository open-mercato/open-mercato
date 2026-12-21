import { z } from 'zod'
import { DATA_EXIT_SUBJECT_ACTIONS } from '../../../lib/data-exit-subject-contract'
import {
  DEFAULT_MAX_PAGE_SIZE,
  PRIVACY_CLOSE_DISPOSITIONS,
  PRIVACY_REQUEST_SOURCES,
  PRIVACY_REQUEST_STATES,
  PRIVACY_REQUESTED_RIGHTS,
  PRIVACY_VERIFICATION_METHODS,
} from '../lib/constants'

const uuidSchema = z.string().uuid()

function requireIntakeIdentity(
  value: { subjectRef?: unknown; controllerReference?: string },
  ctx: z.RefinementCtx,
): void {
  if (!value.subjectRef && !value.controllerReference) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide either a scoped subject reference or an opaque controller reference.',
      params: { i18nKey: 'privacy.errors.intake_identity_required' },
      path: ['subjectRef'],
    })
  }
}

export const privacySubjectRefSchema = z
  .object({
    kind: z.string().trim().min(1).max(120),
    id: z.string().trim().min(1).max(200),
    maskedLabel: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

export const privacyStaffIntakeSchema = z
  .object({
    requestedRight: z.enum(PRIVACY_REQUESTED_RIGHTS),
    subjectRef: privacySubjectRefSchema.optional(),
    controllerReference: z.string().trim().min(1).max(160).optional(),
    receivedAt: z.string().datetime().optional(),
    organizationId: uuidSchema.nullable().optional(),
    tenantScopeWide: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine(requireIntakeIdentity)

export const privacyListQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(DEFAULT_MAX_PAGE_SIZE).default(20),
    receipt: z.string().trim().min(1).max(64).optional(),
    search: z.string().trim().min(1).max(64).optional(),
    state: z.enum(PRIVACY_REQUEST_STATES).optional(),
    right: z.enum(PRIVACY_REQUESTED_RIGHTS).optional(),
    source: z.enum(PRIVACY_REQUEST_SOURCES).optional(),
    organizationId: uuidSchema.optional(),
    receivedFrom: z.string().datetime().optional(),
    receivedTo: z.string().datetime().optional(),
  })
  .strict()

export const privacyResolveSubjectsSchema = z
  .object({
    identifiers: z
      .array(
        z
          .object({
            kind: z.string().trim().min(1).max(64),
            value: z.string().trim().min(1).max(320),
          })
          .strict(),
      )
      .min(1)
      .max(10),
  })
  .strict()

export const privacyVerifySubjectSchema = z
  .object({
    subjectRef: privacySubjectRefSchema,
    verificationMethod: z.enum(PRIVACY_VERIFICATION_METHODS),
  })
  .strict()

export const privacyActionPreviewSchema = z
  .object({
    action: z.enum(DATA_EXIT_SUBJECT_ACTIONS),
  })
  .strict()

export const privacyActionReviewSchema = z
  .object({
    action: z.enum(DATA_EXIT_SUBJECT_ACTIONS).optional(),
    planReference: z.string().trim().min(10).max(8192),
  })
  .strict()

export const privacyActionConfirmSchema = z
  .object({
    reviewToken: z.string().trim().min(16).max(512),
    confirmation: z.string().trim().min(1).max(160),
  })
  .strict()

export const privacyActionApproveSchema = z
  .object({
    runId: uuidSchema,
    approvalProof: z.string().trim().min(1).max(8192),
  })
  .strict()

export const privacyActionRetrySchema = z
  .object({
    runId: uuidSchema.optional(),
  })
  .strict()

export const privacyCloseRequestSchema = z
  .object({
    disposition: z.enum(PRIVACY_CLOSE_DISPOSITIONS),
  })
  .strict()

export const privacyPortalIntakeSchema = z.object({}).strict()

export const privacyMcpRecordRequestSchema = z
  .object({
    requestedRight: z.enum(PRIVACY_REQUESTED_RIGHTS),
    subjectRef: privacySubjectRefSchema.optional(),
    controllerReference: z.string().trim().min(1).max(160).optional(),
    receivedAt: z.string().datetime().optional(),
    organizationId: uuidSchema.nullable().optional(),
    idempotencyKey: z.string().trim().min(1).max(128),
  })
  .strict()
  .superRefine(requireIntakeIdentity)

export const privacyRetentionSettingsQuerySchema = z
  .object({
    tenantId: uuidSchema.optional(),
  })
  .strict()

export const privacyRetentionSettingsUpdateSchema = z
  .object({
    days: z.record(z.string().trim().min(1).max(200), z.union([z.null(), z.number().finite()])),
    tenantId: uuidSchema.optional(),
  })
  .strict()

export const privacyRetentionPreviewBodySchema = z
  .object({
    tenantId: uuidSchema.optional(),
    scope: z.enum(['tenant', 'installation']).optional(),
  })
  .strict()

export const privacyRetentionApplyBodySchema = z
  .object({
    planHash: z.string().trim().min(16).max(512),
    tenantId: uuidSchema.optional(),
  })
  .strict()

export const privacyRetentionScheduleBodySchema = z.object({}).strict()

export const privacyTenantPurgePreviewBodySchema = z
  .object({
    tenantId: uuidSchema,
  })
  .strict()

export const privacyTenantPurgeApplyBodySchema = z
  .object({
    tenantId: uuidSchema,
    planHash: z.string().trim().min(16).max(512),
    confirmationText: z.string().trim().min(1).max(200),
  })
  .strict()

export type PrivacyStaffIntakeInput = z.infer<typeof privacyStaffIntakeSchema>
export type PrivacyListQuery = z.infer<typeof privacyListQuerySchema>
export type PrivacyResolveSubjectsInput = z.infer<typeof privacyResolveSubjectsSchema>
export type PrivacyVerifySubjectInput = z.infer<typeof privacyVerifySubjectSchema>
export type PrivacyActionPreviewInput = z.infer<typeof privacyActionPreviewSchema>
export type PrivacyActionReviewInput = z.infer<typeof privacyActionReviewSchema>
export type PrivacyActionConfirmInput = z.infer<typeof privacyActionConfirmSchema>
export type PrivacyActionApproveInput = z.infer<typeof privacyActionApproveSchema>
export type PrivacyCloseRequestInput = z.infer<typeof privacyCloseRequestSchema>
export type PrivacyMcpRecordRequestInput = z.infer<typeof privacyMcpRecordRequestSchema>
export type PrivacyRetentionSettingsQuery = z.infer<typeof privacyRetentionSettingsQuerySchema>
export type PrivacyRetentionSettingsUpdateInput = z.infer<typeof privacyRetentionSettingsUpdateSchema>
export type PrivacyRetentionPreviewBodyInput = z.infer<typeof privacyRetentionPreviewBodySchema>
export type PrivacyRetentionApplyBodyInput = z.infer<typeof privacyRetentionApplyBodySchema>
export type PrivacyTenantPurgePreviewBodyInput = z.infer<typeof privacyTenantPurgePreviewBodySchema>
export type PrivacyTenantPurgeApplyBodyInput = z.infer<typeof privacyTenantPurgeApplyBodySchema>
