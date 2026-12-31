import { z } from 'zod'

const uuid = () => z.string().uuid()

const scopedSchema = z.object({
  organizationId: uuid(),
  tenantId: uuid(),
})

export const assistedSellingReleaseModeSchema = z.enum(['rep', 'off'])
export type AssistedSellingReleaseMode = z.infer<typeof assistedSellingReleaseModeSchema>

export const assistedSellingStoreSettingsUpdateSchema = z
  .object({
    mode: assistedSellingReleaseModeSchema.optional(),
    proposalTtlSeconds: z.number().int().min(3600).max(1209600).optional(),
    maxProposalLines: z.number().int().min(1).max(100).optional(),
    conversationRetentionDays: z.number().int().min(1).max(3650).optional(),
    idleCloseDays: z.number().int().min(1).max(365).optional(),
  })
  .strict()
export type AssistedSellingStoreSettingsUpdateInput = z.infer<typeof assistedSellingStoreSettingsUpdateSchema>

export const assistedSellingStoreSettingsSaveSchema = scopedSchema
  .merge(assistedSellingStoreSettingsUpdateSchema)
  .extend({ storeId: uuid() })
  .strict()
export type AssistedSellingStoreSettingsSaveInput = z.infer<typeof assistedSellingStoreSettingsSaveSchema>

export const ASSISTED_SELLING_MESSAGE_MAX_LENGTH = 2000

export const assistedSellingThreadOpenRequestSchema = z
  .object({
    cartId: uuid(),
    message: z.string().trim().max(ASSISTED_SELLING_MESSAGE_MAX_LENGTH).optional(),
  })
  .strict()
export type AssistedSellingThreadOpenRequest = z.infer<typeof assistedSellingThreadOpenRequestSchema>

export const assistedSellingThreadListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  storeId: uuid().optional(),
  status: z.enum(['open', 'closed']).optional(),
  assignedActorId: z.union([z.literal('me'), z.literal('unassigned'), uuid()]).optional(),
  hasLiveProposals: z.string().optional(),
})
export type AssistedSellingThreadListQuery = z.infer<typeof assistedSellingThreadListQuerySchema>

export const assistedSellingThreadJoinRequestSchema = z.object({}).strict()
export type AssistedSellingThreadJoinRequest = z.infer<typeof assistedSellingThreadJoinRequestSchema>

export const assistedSellingThreadLeaveRequestSchema = z.object({}).strict()
export type AssistedSellingThreadLeaveRequest = z.infer<typeof assistedSellingThreadLeaveRequestSchema>

export const assistedSellingThreadAssignRequestSchema = z
  .object({
    actorId: uuid().optional(),
    updatedAt: z.string().trim().min(1).optional(),
  })
  .strict()
export type AssistedSellingThreadAssignRequest = z.infer<typeof assistedSellingThreadAssignRequestSchema>

export const assistedSellingMessagePostRequestSchema = z
  .object({
    body: z.string().trim().min(1).max(ASSISTED_SELLING_MESSAGE_MAX_LENGTH),
    bodyFormat: z.literal('text').optional(),
  })
  .strict()
export type AssistedSellingMessagePostRequest = z.infer<typeof assistedSellingMessagePostRequestSchema>

export const assistedSellingBuyerThreadOpenRequestSchema = z.object({}).strict()
export type AssistedSellingBuyerThreadOpenRequest = z.infer<typeof assistedSellingBuyerThreadOpenRequestSchema>

export const assistedSellingBuyerMessagePostRequestSchema = assistedSellingMessagePostRequestSchema
export type AssistedSellingBuyerMessagePostRequest = z.infer<typeof assistedSellingBuyerMessagePostRequestSchema>

export const ASSISTED_SELLING_BUYER_THREAD_MESSAGE_LIMIT = 100
