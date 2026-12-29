import { z } from 'zod'
import {
  validateConditionExpressionForApi,
  validateActionsForApi,
  isSafeExpression,
} from '../lib/payload-validation'
import type { TranslatorFn } from '../components/utils/conditionValidation'

/**
 * Business Rules Module - Zod Validators
 */

const uuid = z.uuid()

// Rule Types
export const ruleTypeSchema = z.enum(['GUARD', 'VALIDATION', 'CALCULATION', 'ACTION', 'ASSIGNMENT'])
export type RuleType = z.infer<typeof ruleTypeSchema>

// Condition Types
export const conditionTypeSchema = z.enum(['EXPRESSION', 'GROUP'])
export type ConditionType = z.infer<typeof conditionTypeSchema>

// Logical Operators
export const logicalOperatorSchema = z.enum(['AND', 'OR', 'NOT'])
export type LogicalOperator = z.infer<typeof logicalOperatorSchema>

// Comparison Operators
export const comparisonOperatorSchema = z.enum([
  '=',
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'IN',
  'NOT_IN',
  'CONTAINS',
  'NOT_CONTAINS',
  'STARTS_WITH',
  'ENDS_WITH',
  'MATCHES',
  'IS_EMPTY',
  'IS_NOT_EMPTY',
])
export type ComparisonOperator = z.infer<typeof comparisonOperatorSchema>

// Data Types
export const dataTypeSchema = z.enum(['STRING', 'NUMBER', 'BOOLEAN', 'DATE', 'ARRAY', 'OBJECT'])
export type DataType = z.infer<typeof dataTypeSchema>

// Action Trigger
export const actionTriggerSchema = z.enum(['ON_SUCCESS', 'ON_FAILURE', 'ALWAYS'])
export type ActionTrigger = z.infer<typeof actionTriggerSchema>

// Execution Result
export const executionResultSchema = z.enum(['SUCCESS', 'FAILURE', 'ERROR'])
export type ExecutionResult = z.infer<typeof executionResultSchema>

// Condition Expression Schema with Validation
// Uses runtime validation to check structure, nesting, and field paths
function createConditionExpressionSchema(t?: TranslatorFn) {
  return z.any()
    .optional()
    .nullable()
    .superRefine((val, ctx) => {
      // Null/undefined is allowed (optional field)
      if (val === null || val === undefined) return

      // Check for dangerous patterns first (DoS prevention)
      if (!isSafeExpression(val)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Condition expression exceeds safety limits (max depth: 10, max rules per group: 50, max field path length: 200)'
        })
        return
      }

      // Validate structure and content
      const result = validateConditionExpressionForApi(val, t)
      if (!result.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: result.error || 'Invalid condition expression'
        })
      }
    })
}

export const conditionExpressionSchema = createConditionExpressionSchema()

// Action Schema with Validation
// Validates action type and required config fields
export const actionSchema = z.object({
  type: z.string().min(1),
  config: z.record(z.string(), z.any()).optional(),
})

function createActionsArraySchema(t?: TranslatorFn) {
  return z.array(actionSchema).optional().nullable()
    .superRefine((val, ctx) => {
      // Null/undefined/empty is allowed (optional field)
      if (!val || (Array.isArray(val) && val.length === 0)) return

      const result = validateActionsForApi(val, 'actions', t)
      if (!result.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: result.error || 'Invalid actions'
        })
      }
    })
}

export const actionsArraySchema = createActionsArraySchema()

// Date preprocessing helper
const dateOrNull = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return null
  return typeof value === 'string' ? new Date(value) : value
}, z.date().nullable())

// Cross-field refine: effectiveTo must be later than effectiveFrom when both are provided.
// Accepts Date objects, ISO strings, or null/undefined so it works on both the
// preprocessed server schemas and the string-based client form schema.
export const EFFECTIVE_DATE_RANGE_DEFAULT_MESSAGE =
  'Effective To must be later than Effective From'

function toDateOrNull(value: unknown): Date | null {
  if (value === undefined || value === null || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function isEffectiveDateRangeInverted(effectiveFrom: unknown, effectiveTo: unknown): boolean {
  const from = toDateOrNull(effectiveFrom)
  const to = toDateOrNull(effectiveTo)
  if (from === null || to === null) return false
  return to.getTime() <= from.getTime()
}

export function refineEffectiveDateRange(
  data: { effectiveFrom?: unknown; effectiveTo?: unknown },
  ctx: z.RefinementCtx,
  message: string = EFFECTIVE_DATE_RANGE_DEFAULT_MESSAGE,
): void {
  if (isEffectiveDateRangeInverted(data.effectiveFrom, data.effectiveTo)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message,
      path: ['effectiveTo'],
    })
  }
}

// BusinessRule base fields (without condition/action schemas)
const businessRuleBaseFields = {
  ruleId: z.string().min(1).max(50),
  ruleName: z.string().min(1).max(200),
  description: z.string().max(5000).optional().nullable(),
  ruleType: ruleTypeSchema,
  ruleCategory: z.string().max(50).optional().nullable(),
  entityType: z.string().min(1).max(50),
  eventType: z.string().max(50).optional().nullable(),
  enabled: z.boolean().optional().default(true),
  priority: z.number().int().min(0).max(9999).optional().default(100),
  version: z.number().int().min(1).optional().default(1),
  effectiveFrom: dateOrNull.optional(),
  effectiveTo: dateOrNull.optional(),
  tenantId: uuid,
  organizationId: uuid,
  createdBy: z.string().max(50).optional().nullable(),
} as const

// Zod 4 still applies `.default()` to keys omitted from a `.partial()` schema,
// so update schemas re-declare defaulted fields without defaults to keep
// partial PUTs from overwriting stored values.
const businessRuleUpdateFieldOverrides = {
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).max(9999).optional(),
  version: z.number().int().min(1).optional(),
} as const

// Static schemas (without i18n — used for OpenAPI docs and non-route contexts)
export const createBusinessRuleSchema = z
  .object({
    ...businessRuleBaseFields,
    conditionExpression: conditionExpressionSchema.optional().nullable(),
    successActions: actionsArraySchema,
    failureActions: actionsArraySchema,
  })
  .superRefine((data, ctx) => refineEffectiveDateRange(data, ctx))

export type CreateBusinessRuleInput = z.input<typeof createBusinessRuleSchema>

// Public HTTP/OpenAPI request body schema: tenantId, organizationId, and createdBy
// are injected server-side from the authenticated request scope.
export const createBusinessRuleRequestSchema = z
  .object({
    ...businessRuleBaseFields,
    conditionExpression: conditionExpressionSchema.optional().nullable(),
    successActions: actionsArraySchema,
    failureActions: actionsArraySchema,
  })
  .omit({ tenantId: true, organizationId: true, createdBy: true })
  .superRefine((data, ctx) => refineEffectiveDateRange(data, ctx))

export type CreateBusinessRuleRequestInput = z.input<typeof createBusinessRuleRequestSchema>

export const updateBusinessRuleSchema = z
  .object({
    ...businessRuleBaseFields,
    conditionExpression: conditionExpressionSchema.optional().nullable(),
    successActions: actionsArraySchema,
    failureActions: actionsArraySchema,
  })
  .omit({ tenantId: true, organizationId: true, createdBy: true })
  .partial()
  .extend({ ...businessRuleUpdateFieldOverrides, id: uuid })
  .superRefine((data, ctx) => refineEffectiveDateRange(data, ctx))

export type UpdateBusinessRuleInput = z.input<typeof updateBusinessRuleSchema>

// Factory functions for i18n-aware schemas (used in API routes with resolveTranslations)
export function createLocalizedBusinessRuleSchema(t: TranslatorFn) {
  const conditionSchema = createConditionExpressionSchema(t)
  const actionsSchema = createActionsArraySchema(t)
  const message = t('business_rules.rules.form.errors.effectiveToBeforeFrom')
  return z
    .object({
      ...businessRuleBaseFields,
      conditionExpression: conditionSchema.optional().nullable(),
      successActions: actionsSchema,
      failureActions: actionsSchema,
    })
    .superRefine((data, ctx) => refineEffectiveDateRange(data, ctx, message))
}

export function createLocalizedUpdateBusinessRuleSchema(t: TranslatorFn) {
  const conditionSchema = createConditionExpressionSchema(t)
  const actionsSchema = createActionsArraySchema(t)
  const message = t('business_rules.rules.form.errors.effectiveToBeforeFrom')
  return z
    .object({
      ...businessRuleBaseFields,
      conditionExpression: conditionSchema.optional().nullable(),
      successActions: actionsSchema,
      failureActions: actionsSchema,
    })
    .omit({ tenantId: true, organizationId: true, createdBy: true })
    .partial()
    .extend({ ...businessRuleUpdateFieldOverrides, id: uuid })
    .superRefine((data, ctx) => refineEffectiveDateRange(data, ctx, message))
}

// Query/Filter Schema
export const businessRuleFilterSchema = z.object({
  ruleId: z.string().optional(),
  ruleName: z.string().optional(),
  ruleType: ruleTypeSchema.optional(),
  ruleCategory: z.string().optional(),
  entityType: z.string().optional(),
  eventType: z.string().optional(),
  enabled: z.boolean().optional(),
  tenantId: uuid.optional(),
  organizationId: uuid.optional(),
})

export type BusinessRuleFilter = z.infer<typeof businessRuleFilterSchema>

// RuleExecutionLog Create Schema
export const createRuleExecutionLogSchema = z.object({
  ruleId: uuid,
  entityId: uuid,
  entityType: z.string().min(1).max(50),
  executionResult: executionResultSchema,
  inputContext: z.any().optional().nullable(),
  outputContext: z.any().optional().nullable(),
  errorMessage: z.string().optional().nullable(),
  executionTimeMs: z.number().int().min(0),
  executedAt: z.date().optional(),
  tenantId: uuid,
  organizationId: uuid.optional().nullable(),
  executedBy: z.string().max(50).optional().nullable(),
})

export type CreateRuleExecutionLogInput = z.infer<typeof createRuleExecutionLogSchema>

// RuleExecutionLog Query/Filter Schema
export const ruleExecutionLogFilterSchema = z.object({
  ruleId: uuid.optional(),
  entityId: z.string().min(1).max(255).optional(),
  entityType: z.string().optional(),
  executionResult: executionResultSchema.optional(),
  tenantId: uuid.optional(),
  organizationId: uuid.optional(),
  executedBy: z.string().optional(),
  executedAtFrom: z.date().optional(),
  executedAtTo: z.date().optional(),
})

export type RuleExecutionLogFilter = z.infer<typeof ruleExecutionLogFilterSchema>

// RuleSet Create Schema
export const createRuleSetSchema = z.object({
  setId: z.string().min(1).max(50),
  setName: z.string().min(1).max(200),
  description: z.string().max(5000).optional().nullable(),
  enabled: z.boolean().optional().default(true),
  tenantId: uuid,
  organizationId: uuid,
  createdBy: z.string().max(50).optional().nullable(),
})

export type CreateRuleSetInput = z.infer<typeof createRuleSetSchema>

// Public HTTP/OpenAPI request body schema: scope fields are injected server-side.
export const createRuleSetRequestSchema = createRuleSetSchema.omit({
  tenantId: true,
  organizationId: true,
  createdBy: true,
})

export type CreateRuleSetRequestInput = z.infer<typeof createRuleSetRequestSchema>

// RuleSet Update Schema
export const updateRuleSetSchema = createRuleSetSchema
  .omit({ tenantId: true, organizationId: true, createdBy: true })
  .partial()
  .extend({ enabled: z.boolean().optional(), id: uuid })

export type UpdateRuleSetInput = z.infer<typeof updateRuleSetSchema>

// RuleSet Query/Filter Schema
export const ruleSetFilterSchema = z.object({
  setId: z.string().optional(),
  setName: z.string().optional(),
  enabled: z.boolean().optional(),
  tenantId: uuid.optional(),
  organizationId: uuid.optional(),
})

export type RuleSetFilter = z.infer<typeof ruleSetFilterSchema>

// RuleSetMember Create Schema
export const createRuleSetMemberSchema = z.object({
  ruleSetId: uuid,
  ruleId: uuid,
  sequence: z.number().int().min(0).optional().default(0),
  enabled: z.boolean().optional().default(true),
  tenantId: uuid,
  organizationId: uuid,
})

export type CreateRuleSetMemberInput = z.infer<typeof createRuleSetMemberSchema>

// RuleSetMember Update Schema
export const updateRuleSetMemberSchema = z.object({
  id: uuid,
  sequence: z.number().int().min(0).optional(),
  enabled: z.boolean().optional(),
})

export type UpdateRuleSetMemberInput = z.infer<typeof updateRuleSetMemberSchema>

export const addMemberRequestSchema = createRuleSetMemberSchema.pick({ ruleId: true, sequence: true, enabled: true })
export const updateMemberRequestSchema = updateRuleSetMemberSchema.omit({ id: true }).extend({ memberId: uuid })
export const updateMemberCommandSchema = updateMemberRequestSchema.extend({ ruleSetId: uuid })
export const removeMemberCommandSchema = z.object({ ruleSetId: uuid, memberId: z.string().min(1) })
export const deleteRecordSchema = z.object({ id: z.string().min(1) })

// RuleSetMember Query/Filter Schema
export const ruleSetMemberFilterSchema = z.object({
  ruleSetId: uuid.optional(),
  ruleId: uuid.optional(),
  enabled: z.boolean().optional(),
  tenantId: uuid.optional(),
  organizationId: uuid.optional(),
})

export type RuleSetMemberFilter = z.infer<typeof ruleSetMemberFilterSchema>

// Rule Engine Context Schema
export const ruleEngineContextSchema = z.looseObject({
  entityType: z.string().min(1, 'entityType is required'),
  entityId: z.string().optional(),
  eventType: z.string().optional(),
  data: z.any(),
  user: z.looseObject({
    id: z.string().optional(),
    email: z.string().optional(),
    role: z.string().optional(),
  }).optional(),
  tenant: z.looseObject({
    id: z.string().optional(),
  }).optional(),
  organization: z.looseObject({
    id: z.string().optional(),
  }).optional(),
  tenantId: z.uuid('tenantId must be a valid UUID'),
  organizationId: z.uuid('organizationId must be a valid UUID'),
  executedBy: z.string().optional(),
  dryRun: z.boolean().optional(),
})

export type RuleEngineContextInput = z.infer<typeof ruleEngineContextSchema>

// Rule Discovery Options Schema
export const ruleDiscoveryOptionsSchema = z.object({
  entityType: z.string().min(1, 'entityType is required'),
  eventType: z.string().optional(),
  tenantId: z.uuid('tenantId must be a valid UUID'),
  organizationId: z.uuid('organizationId must be a valid UUID'),
  ruleType: ruleTypeSchema.optional(),
})

export type RuleDiscoveryOptionsInput = z.infer<typeof ruleDiscoveryOptionsSchema>

// Direct Rule Execution Context Schema (for executing a specific rule by ID)
export const directRuleExecutionContextSchema = z.object({
  ruleId: z.uuid('ruleId must be a valid UUID'),
  data: z.any(),
  user: z.looseObject({
    id: z.string().optional(),
    email: z.string().optional(),
    role: z.string().optional(),
  }).optional(),
  tenantId: z.uuid('tenantId must be a valid UUID'),
  organizationId: z.uuid('organizationId must be a valid UUID'),
  executedBy: z.string().optional(),
  dryRun: z.boolean().optional(),
  // See `ruleIdExecutionContextSchema.skipActions`.
  skipActions: z.boolean().optional(),
  entityType: z.string().optional(),
  entityId: z.string().optional(),
  eventType: z.string().optional(),
})

export type DirectRuleExecutionContextInput = z.infer<typeof directRuleExecutionContextSchema>

// Rule ID Execution Context Schema (for executing a specific rule by its string rule_id identifier)
export const ruleIdExecutionContextSchema = z.object({
  ruleId: z.string().min(1, 'ruleId must be a non-empty string').max(50),
  data: z.any(),
  user: z.looseObject({
    id: z.string().optional(),
    email: z.string().optional(),
    role: z.string().optional(),
  }).optional(),
  tenantId: z.uuid('tenantId must be a valid UUID'),
  organizationId: z.uuid('organizationId must be a valid UUID'),
  executedBy: z.string().optional(),
  dryRun: z.boolean().optional(),
  // Evaluate the conditions but do not run the rule's success/failure ACTIONS.
  // `dryRun` only suppresses the execution LOG, so it is not the flag a caller
  // that must produce no side effects can rely on.
  skipActions: z.boolean().optional(),
  entityType: z.string().optional(),
  entityId: z.string().optional(),
  eventType: z.string().optional(),
})

export type RuleIdExecutionContextInput = z.infer<typeof ruleIdExecutionContextSchema>
