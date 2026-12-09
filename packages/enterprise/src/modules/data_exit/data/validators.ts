import { z } from 'zod'
import { DATA_EXIT_DEFAULT_PART_SIZE_BYTES, DATA_EXIT_RUN_STATUSES } from '../lib/constants'
import { partSizeSchema } from '../lib/cliArgs'

const moduleIdsSchema = z.array(z.string().trim().min(1).max(100)).min(1).max(200).nullable().optional()

export const dataExitScopeInputSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
  moduleIds: moduleIdsSchema,
  includeFiles: z.boolean().default(true),
  partSizeBytes: partSizeSchema.default(DATA_EXIT_DEFAULT_PART_SIZE_BYTES),
})

export const dataExitEstimateRequestSchema = dataExitScopeInputSchema
export type DataExitEstimateRequest = z.infer<typeof dataExitEstimateRequestSchema>

export const dataExitSubjectIdentifierSchema = z.object({
  kind: z.string().trim().min(1).max(100),
  value: z.string().trim().min(1).max(500),
})

export const dataExitSubjectRefSchema = z.object({
  kind: z.string().trim().min(1).max(100),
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
    mode: z.enum(['encrypted', 'plain']).default('encrypted'),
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
  })
export type DataExitCreateRunRequest = z.infer<typeof dataExitCreateRunSchema>

export const dataExitListRunsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(DATA_EXIT_RUN_STATUSES).optional(),
  kind: z.enum(['scope', 'subject']).optional(),
  createdAfter: z.coerce.date().optional(),
})
export type DataExitListRunsQuery = z.infer<typeof dataExitListRunsQuerySchema>

export const dataExitRunIdSchema = z.string().uuid()

export const dataExitSubjectResolveSchema = z.object({
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().nullable().optional(),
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
