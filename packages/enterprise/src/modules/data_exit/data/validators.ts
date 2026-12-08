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

export const dataExitCreateRunSchema = dataExitScopeInputSchema.extend({
  mode: z.enum(['encrypted', 'plain']).default('encrypted'),
  scheduledFor: z.coerce.date().nullable().optional(),
})
export type DataExitCreateRunRequest = z.infer<typeof dataExitCreateRunSchema>

export const dataExitListRunsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(DATA_EXIT_RUN_STATUSES).optional(),
  createdAfter: z.coerce.date().optional(),
})
export type DataExitListRunsQuery = z.infer<typeof dataExitListRunsQuerySchema>

export const dataExitRunIdSchema = z.string().uuid()
