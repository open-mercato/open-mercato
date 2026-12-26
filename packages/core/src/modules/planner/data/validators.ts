import { z } from 'zod'
import { MAX_EXDATES, MAX_RULE_LENGTH, MAX_RULE_MINUTES, readDurationMinutes } from '../lib/availabilitySchedule'

const rruleSchema = z.string().min(1).max(MAX_RULE_LENGTH)
  .refine((value) => (readDurationMinutes(value) ?? 0) <= MAX_RULE_MINUTES)


const isoDateString = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: 'Invalid ISO date string',
})

const availabilitySubjectSchema = z.enum(['member', 'resource', 'ruleset'])
const availabilityKindSchema = z.enum(['availability', 'unavailability'])

const scopedCreateFields = {
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
}

const scopedUpdateFields = {
  id: z.string().uuid(),
}

export const plannerAvailabilityRuleSetCreateSchema = z.object({
  ...scopedCreateFields,
  name: z.string().min(1),
  description: z.string().optional().nullable(),
  timezone: z.string().min(1),
})

export const plannerAvailabilityRuleSetUpdateSchema = z.object({
  ...scopedUpdateFields,
  name: z.string().min(1).optional(),
  description: z.string().optional().nullable(),
  timezone: z.string().min(1).optional(),
})

export const plannerAvailabilityRuleCreateSchema = z.object({
  ...scopedCreateFields,
  subjectType: availabilitySubjectSchema,
  subjectId: z.string().uuid(),
  timezone: z.string().min(1),
  rrule: rruleSchema,
  exdates: z.array(isoDateString).max(MAX_EXDATES).optional().default([]),
  kind: availabilityKindSchema.optional().default('availability'),
  note: z.string().trim().max(200).optional().nullable(),
  unavailabilityReasonEntryId: z.string().uuid().optional().nullable(),
  unavailabilityReasonValue: z.string().trim().min(1).max(150).optional().nullable(),
})

export const plannerAvailabilityRuleUpdateSchema = z.object({
  ...scopedUpdateFields,
  subjectType: availabilitySubjectSchema.optional(),
  subjectId: z.string().uuid().optional(),
  timezone: z.string().min(1).optional(),
  rrule: rruleSchema.optional(),
  exdates: z.array(isoDateString).max(MAX_EXDATES).optional(),
  kind: availabilityKindSchema.optional(),
  note: z.string().trim().max(200).optional().nullable(),
  unavailabilityReasonEntryId: z.string().uuid().optional().nullable(),
  unavailabilityReasonValue: z.string().trim().min(1).max(150).optional().nullable(),
})

const weeklyWindowSchema = z.object({
  weekday: z.number().int().min(0).max(6),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
})

const dateSpecificWindowSchema = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
})

const dateSpecificDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
})

export const plannerAvailabilityWeeklyReplaceSchema = z.object({
  ...scopedCreateFields,
  subjectType: availabilitySubjectSchema,
  subjectId: z.string().uuid(),
  timezone: z.string().min(1),
  windows: z.array(weeklyWindowSchema).max(168).default([]),
})

export type PlannerAvailabilityWeeklyReplaceInput = z.infer<typeof plannerAvailabilityWeeklyReplaceSchema>

export const PLANNER_DATE_SPECIFIC_MAX_DATES = 366
export const PLANNER_DATE_SPECIFIC_MAX_WINDOWS = 24
export const PLANNER_DATE_SPECIFIC_MAX_RULES = 1500

const DATE_SPECIFIC_REPLACEMENT_LIMIT_REASON = 'planner_date_specific_replacement_limit'

export function isDateSpecificReplacementLimitError(error: z.ZodError): boolean {
  return error.issues.some((issue) => (
    (issue.code === 'too_big' && issue.path.length === 1 && (issue.path[0] === 'dates' || issue.path[0] === 'windows'))
    || (issue.code === 'custom' && (issue as { params?: Record<string, unknown> }).params?.reason === DATE_SPECIFIC_REPLACEMENT_LIMIT_REASON)
  ))
}

export const dateSpecificBodySchema = z.object({
  ...scopedCreateFields,
  subjectType: availabilitySubjectSchema,
  subjectId: z.string().uuid(),
  timezone: z.string().min(1),
  ruleSetUpdatedAt: z.string().datetime({ offset: true }).optional(),
  date: dateSpecificDateSchema.optional(),
  dates: z.array(dateSpecificDateSchema).max(PLANNER_DATE_SPECIFIC_MAX_DATES).optional(),
  windows: z.array(dateSpecificWindowSchema).max(PLANNER_DATE_SPECIFIC_MAX_WINDOWS).default([]),
  isAvailable: z.boolean().default(true),
  kind: availabilityKindSchema.optional(),
  note: z.string().trim().max(200).optional().nullable(),
  unavailabilityReasonEntryId: z.string().uuid().optional().nullable(),
  unavailabilityReasonValue: z.string().trim().min(1).max(150).optional().nullable(),
})

export function resolveDateSet(input: { date?: string; dates?: string[] }): Set<string> {
  return new Set(input.dates?.length ? input.dates : input.date ? [input.date] : [])
}

export const plannerAvailabilityDateSpecificReplaceSchema = dateSpecificBodySchema.superRefine((value, ctx) => {
  const hasDate = typeof value.date === 'string' && value.date.length > 0
  const hasDates = Array.isArray(value.dates) && value.dates.length > 0
  if (!hasDate && !hasDates) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['date'],
      message: 'Date is required.',
    })
  }
  const distinctDates = hasDates ? new Set(value.dates).size : (hasDate ? 1 : 0)
  const effectiveKind = value.kind ?? (value.isAvailable === false ? 'unavailability' : 'availability')
  const ruleCount = distinctDates * (effectiveKind === 'unavailability' ? 1 : value.windows.length)
  if (ruleCount > PLANNER_DATE_SPECIFIC_MAX_RULES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['windows'],
      message: `Replacement cannot generate more than ${PLANNER_DATE_SPECIFIC_MAX_RULES} rules.`,
      params: { reason: DATE_SPECIFIC_REPLACEMENT_LIMIT_REASON },
    })
  }
})

export type PlannerAvailabilityDateSpecificReplaceInput = z.infer<typeof plannerAvailabilityDateSpecificReplaceSchema>

export type PlannerAvailabilityRuleSetCreateInput = z.infer<typeof plannerAvailabilityRuleSetCreateSchema>
export type PlannerAvailabilityRuleSetUpdateInput = z.infer<typeof plannerAvailabilityRuleSetUpdateSchema>
export type PlannerAvailabilityRuleCreateInput = z.infer<typeof plannerAvailabilityRuleCreateSchema>
export type PlannerAvailabilityRuleUpdateInput = z.infer<typeof plannerAvailabilityRuleUpdateSchema>
