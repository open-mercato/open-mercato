import { z } from 'zod'
import { DATA_EXIT_PROFILES, type DataExitProfile } from '@open-mercato/shared/modules/data-exit'
import { PRIVACY_ERASE_MODES, PRIVACY_HARD_DELETE_POLICIES } from '@open-mercato/shared/modules/privacy'
import {
  DATA_EXIT_DEFAULT_PART_SIZE_BYTES,
  DATA_EXIT_ERASURE_REASON_CODES,
  DATA_EXIT_ERASURE_REJECT_REASONS,
  DATA_EXIT_RUN_STATUSES,
} from '../lib/constants'
import { partSizeSchema } from '../lib/cliArgs'

const moduleIdsSchema = z.array(z.string().trim().min(1).max(100)).min(1).max(200).nullable().optional()

export const dataExitScopeInputSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  moduleIds: moduleIdsSchema,
  includeFiles: z.boolean().default(true),
  partSizeBytes: partSizeSchema.default(DATA_EXIT_DEFAULT_PART_SIZE_BYTES),
  profile: z.enum(DATA_EXIT_PROFILES).optional(),
})

export const dataExitEstimateRequestSchema = dataExitScopeInputSchema
export type DataExitEstimateRequest = z.infer<typeof dataExitEstimateRequestSchema>

export const dataExitSubjectIdentifierSchema = z.object({
  kind: z.string().trim().min(1).max(100),
  value: z.string().trim().min(1).max(500),
})

export const DATA_EXIT_SUBJECT_KIND_REGEX = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/

export const dataExitSubjectRefSchema = z.object({
  kind: z.string().trim().min(1).max(100).regex(DATA_EXIT_SUBJECT_KIND_REGEX),
  id: z.string().trim().min(1).max(200),
  maskedLabel: z.string().max(200).optional(),
})

export const DATA_EXIT_ARCHIVE_PASSWORD_MIN_LENGTH = 8
export const DATA_EXIT_ARCHIVE_PASSWORD_MAX_LENGTH = 128

export const dataExitArchivePasswordSchema = z
  .string()
  .min(DATA_EXIT_ARCHIVE_PASSWORD_MIN_LENGTH)
  .max(DATA_EXIT_ARCHIVE_PASSWORD_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, { message: 'Archive password cannot be blank.' })

export const dataExitCreateRunSchema = dataExitScopeInputSchema
  .extend({
    kind: z.enum(['scope', 'subject']).default('scope'),
    mode: z.enum(['encrypted', 'plain']).optional(),
    scheduledFor: z.coerce.date().nullable().optional(),
    subjects: z.array(dataExitSubjectRefSchema).min(1).max(20).optional(),
    identifiers: z.array(dataExitSubjectIdentifierSchema).max(10).optional(),
    archivePassword: dataExitArchivePasswordSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'subject' && (!value.subjects || value.subjects.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['subjects'],
        message: 'Select at least one subject to export.',
      })
    }
    if (value.kind === 'subject' && value.profile === 'gdpr_return') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['profile'],
        message: 'The gdpr_return profile applies only to scope runs.',
      })
    }
    if (value.kind === 'scope' && value.profile === 'gdpr_return' && value.mode === 'encrypted') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mode'],
        message: 'The gdpr_return profile requires plain (decrypted) mode.',
      })
    }
  })
export type DataExitCreateRunRequest = z.infer<typeof dataExitCreateRunSchema>

export function resolveScopeRunMode(input: {
  kind?: string
  profile?: DataExitProfile
  mode?: 'encrypted' | 'plain'
}): 'encrypted' | 'plain' {
  if (input.kind === 'subject' || input.profile === 'gdpr_return') return 'plain'
  return input.mode ?? 'encrypted'
}

export const dataExitListRunsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(DATA_EXIT_RUN_STATUSES).optional(),
  kind: z.enum(['scope', 'subject', 'subject_anonymize', 'subject_delete']).optional(),
  createdAfter: z.coerce.date().optional(),
})
export type DataExitListRunsQuery = z.infer<typeof dataExitListRunsQuerySchema>

export const dataExitRunIdSchema = z.string().uuid()

export const dataExitSubjectResolveSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  intent: z.enum(['export', 'anonymize', 'hard_delete']).default('export').optional(),
  identifiers: z.array(dataExitSubjectIdentifierSchema).min(1).max(10),
})
export type DataExitSubjectResolveRequest = z.infer<typeof dataExitSubjectResolveSchema>

export const dataExitSubjectEstimateSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  subjects: z.array(dataExitSubjectRefSchema).min(1).max(20),
  identifiers: z.array(dataExitSubjectIdentifierSchema).max(10).optional(),
})
export type DataExitSubjectEstimateRequest = z.infer<typeof dataExitSubjectEstimateSchema>

export const DATA_EXIT_TICKET_REF_REGEX = /^[A-Za-z0-9._-]{1,64}$/

export const dataExitErasureTargetSchema = z
  .object({
    subjects: z.array(dataExitSubjectRefSchema).min(1).max(20).optional(),
    verifiedIdentifiers: z.array(dataExitSubjectIdentifierSchema).min(1).max(10).optional(),
  })
  .refine(
    (value) => (value.subjects && value.subjects.length > 0) || (value.verifiedIdentifiers && value.verifiedIdentifiers.length > 0),
    { message: 'data_exit.erasure.errors.targetRequired' },
  )

export const dataExitErasurePreviewSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  mode: z.enum(PRIVACY_ERASE_MODES),
  hardDeletePolicy: z.enum(PRIVACY_HARD_DELETE_POLICIES).default('strict'),
  target: dataExitErasureTargetSchema,
})
export type DataExitErasurePreviewRequest = z.infer<typeof dataExitErasurePreviewSchema>

export const dataExitErasureSubmitSchema = dataExitErasurePreviewSchema.extend({
  planHash: z.string().trim().min(10).max(4096),
  confirmationText: z.string().trim().min(1).max(200),
  reasonCode: z.enum(DATA_EXIT_ERASURE_REASON_CODES).default('dsr_art17_request').optional(),
  ticketRef: z
    .string()
    .trim()
    .regex(DATA_EXIT_TICKET_REF_REGEX, 'data_exit.erasure.errors.invalidTicketRef')
    .nullable()
    .optional(),
})
export type DataExitErasureSubmitRequest = z.infer<typeof dataExitErasureSubmitSchema>

export const dataExitBatchErasurePreviewSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  mode: z.enum(PRIVACY_ERASE_MODES),
  hardDeletePolicy: z.enum(PRIVACY_HARD_DELETE_POLICIES).default('strict'),
  subjects: z.array(dataExitSubjectRefSchema).min(1).max(100),
})
export type DataExitBatchErasurePreviewRequest = z.infer<typeof dataExitBatchErasurePreviewSchema>

export const dataExitBatchErasureSubmitSchema = dataExitBatchErasurePreviewSchema.extend({
  planHash: z.string().trim().min(10).max(16384),
  confirmationText: z.string().trim().min(1).max(200),
  reasonCode: z.enum(DATA_EXIT_ERASURE_REASON_CODES).default('dsr_art17_request').optional(),
  ticketRef: z
    .string()
    .trim()
    .regex(DATA_EXIT_TICKET_REF_REGEX, 'data_exit.erasure.errors.invalidTicketRef')
    .nullable()
    .optional(),
})
export type DataExitBatchErasureSubmitRequest = z.infer<typeof dataExitBatchErasureSubmitSchema>

export const dataExitErasureApproveSchema = z.object({
  freshPlanHash: z.string().trim().min(10).max(4096),
  confirmationText: z.string().trim().min(1).max(200),
})
export type DataExitErasureApproveRequest = z.infer<typeof dataExitErasureApproveSchema>

export const dataExitErasureRejectSchema = z.object({
  reasonCode: z.enum(DATA_EXIT_ERASURE_REJECT_REASONS).default('other'),
})
export type DataExitErasureRejectRequest = z.infer<typeof dataExitErasureRejectSchema>
