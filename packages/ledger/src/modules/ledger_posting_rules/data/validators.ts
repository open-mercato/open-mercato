import { z } from 'zod'

function idSchema(field: string) {
  return z.uuid(`[internal] ${field} must be a UUID`)
}

function boundedText(max: number, requiredKey: string, requiredFallback: string, tooLongKey: string, tooLongFallback: string) {
  return z
    .string('[internal] expected a string')
    .refine((value) => value.length >= 1, {
      message: requiredFallback,
      params: { i18nKey: requiredKey, i18nFallback: requiredFallback },
    })
    .refine((value) => value.length <= max, {
      message: tooLongFallback,
      params: { i18nKey: tooLongKey, i18nFallback: tooLongFallback },
    })
}

const costCenterCodeSchema = boundedText(
  100,
  'ledger_posting_rules.errors.costCenterCodeRequired',
  'Code is required.',
  'ledger_posting_rules.errors.costCenterCodeTooLong',
  'Code must be at most 100 characters.',
)

const costCenterNameSchema = boundedText(
  200,
  'ledger_posting_rules.errors.costCenterNameRequired',
  'Name is required.',
  'ledger_posting_rules.errors.costCenterNameTooLong',
  'Name must be at most 200 characters.',
)

export const costCenterCreateSchema = z.object({
  organizationId: idSchema('organizationId'),
  tenantId: idSchema('tenantId'),
  code: costCenterCodeSchema,
  name: costCenterNameSchema,
  isActive: z.boolean('[internal] isActive must be a boolean').optional(),
})
export type CostCenterCreateInput = z.infer<typeof costCenterCreateSchema>

export const costCenterUpdateSchema = z.object({
  id: idSchema('id'),
  organizationId: idSchema('organizationId').optional(),
  tenantId: idSchema('tenantId').optional(),
  code: costCenterCodeSchema.optional(),
  name: costCenterNameSchema.optional(),
  isActive: z.boolean('[internal] isActive must be a boolean').optional(),
})
export type CostCenterUpdateInput = z.infer<typeof costCenterUpdateSchema>

export const costCenterDeleteSchema = z.object({
  id: idSchema('id'),
  organizationId: idSchema('organizationId').optional(),
  tenantId: idSchema('tenantId').optional(),
})
export type CostCenterDeleteInput = z.infer<typeof costCenterDeleteSchema>

export const defaultAccountPostingRuleCreateSchema = z.object({
  organizationId: idSchema('organizationId'),
  tenantId: idSchema('tenantId'),
  sourceAccountId: idSchema('sourceAccountId'),
  targetAccountId: idSchema('targetAccountId'),
  defaultCostCenterId: idSchema('defaultCostCenterId').nullable().optional(),
})
export type DefaultAccountPostingRuleCreateInput = z.infer<typeof defaultAccountPostingRuleCreateSchema>

export const defaultAccountPostingRuleUpdateSchema = z.object({
  id: idSchema('id'),
  organizationId: idSchema('organizationId').optional(),
  tenantId: idSchema('tenantId').optional(),
  targetAccountId: idSchema('targetAccountId').optional(),
  defaultCostCenterId: idSchema('defaultCostCenterId').nullable().optional(),
})
export type DefaultAccountPostingRuleUpdateInput = z.infer<typeof defaultAccountPostingRuleUpdateSchema>

export const defaultAccountPostingRuleDeleteSchema = z.object({
  id: idSchema('id'),
  organizationId: idSchema('organizationId').optional(),
  tenantId: idSchema('tenantId').optional(),
})
export type DefaultAccountPostingRuleDeleteInput = z.infer<typeof defaultAccountPostingRuleDeleteSchema>

export const updatePostingRulesSettingsSchema = z.object({
  organizationId: idSchema('organizationId'),
  tenantId: idSchema('tenantId'),
  clearingAccountId: idSchema('clearingAccountId').nullable().optional(),
  unallocatedCostAccountId: idSchema('unallocatedCostAccountId').nullable().optional(),
})
export type UpdatePostingRulesSettingsInput = z.infer<typeof updatePostingRulesSettingsSchema>
