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

export const ASSISTED_SELLING_IDEMPOTENCY_KEY_MIN_LENGTH = 8
export const ASSISTED_SELLING_IDEMPOTENCY_KEY_MAX_LENGTH = 128
export const ASSISTED_SELLING_PROPOSAL_MAX_LINES = 100

const emptyStringToNull = (value: unknown) => (value === '' ? null : value)

const positiveDecimalQuantitySchema = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'Must be a positive decimal string')
  .refine((value) => Number(value) > 0, 'Must be greater than zero')

const idempotencyKeySchema = z
  .string()
  .min(ASSISTED_SELLING_IDEMPOTENCY_KEY_MIN_LENGTH)
  .max(ASSISTED_SELLING_IDEMPOTENCY_KEY_MAX_LENGTH)

const proposalNoteSchema = z.string().trim().max(ASSISTED_SELLING_MESSAGE_MAX_LENGTH).optional()

export const assistedSellingProposalAuthorLineSchema = z
  .object({
    productId: uuid(),
    variantId: z.preprocess(emptyStringToNull, uuid().nullable().optional()),
    quantity: positiveDecimalQuantitySchema,
    configuration: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .strict()
export type AssistedSellingProposalAuthorLine = z.infer<typeof assistedSellingProposalAuthorLineSchema>

export const assistedSellingProposalAuthorRequestSchema = z
  .object({
    lines: z.array(assistedSellingProposalAuthorLineSchema).min(1).max(ASSISTED_SELLING_PROPOSAL_MAX_LINES),
    note: proposalNoteSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict()
export type AssistedSellingProposalAuthorRequest = z.infer<typeof assistedSellingProposalAuthorRequestSchema>

export const assistedSellingProposalWithdrawRequestSchema = z
  .object({
    updatedAt: z.string().trim().min(1).optional(),
  })
  .strict()
export type AssistedSellingProposalWithdrawRequest = z.infer<typeof assistedSellingProposalWithdrawRequestSchema>

export const assistedSellingProposalReauthorRequestSchema = z
  .object({
    idempotencyKey: idempotencyKeySchema,
    note: proposalNoteSchema,
  })
  .strict()
export type AssistedSellingProposalReauthorRequest = z.infer<typeof assistedSellingProposalReauthorRequestSchema>

/** The `201`/`200` body `result` of authoring and re-author (spec §6.3), also the stored `response_snapshot`. */
export const assistedSellingProposalSnapshotSchema = z.object({
  proposalId: z.string().uuid(),
  proposalCartId: z.string().uuid(),
  messageId: z.string().uuid(),
  expiresAt: z.string(),
  rejectedLines: z.array(z.object({ productId: z.string(), variantId: z.string().nullable(), reason: z.string() })),
})
