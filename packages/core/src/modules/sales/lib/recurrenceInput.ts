import { z } from 'zod'
import {
  SALES_RECURRENCE_FREQUENCIES,
  SALES_RECURRING_CANCEL_SETTLEMENTS,
  anniversary,
  compareIsoDates,
  isAnchorDayValid,
  isIsoDate,
} from './recurrence'

export const SALES_RECURRENCE_MAX_PERIOD_COUNT = 1200

export const recurrenceInputSchema = z
  .object({
    frequency: z.enum(SALES_RECURRENCE_FREQUENCIES),
    startsOn: z.string().trim().refine(isIsoDate, { message: 'sales.recurring.errors.invalidStartsOn' }),
    anchorDay: z.coerce.number().int().min(1).max(31).nullable().optional(),
    periodCount: z.coerce
      .number()
      .int({ message: 'sales.recurring.errors.invalidPeriodCount' })
      .min(1, { message: 'sales.recurring.errors.invalidPeriodCount' })
      .max(SALES_RECURRENCE_MAX_PERIOD_COUNT, { message: 'sales.recurring.errors.invalidPeriodCount' })
      .nullable()
      .optional(),
  })
  .refine((value) => !isIsoDate(value.startsOn) || isAnchorDayValid(value), {
    message: 'sales.recurring.errors.invalidAnchorDay',
    path: ['anchorDay'],
  })
  .refine(
    (value) => {
      const { periodCount } = value
      if (
        periodCount == null ||
        !Number.isInteger(periodCount) ||
        periodCount < 1 ||
        periodCount > SALES_RECURRENCE_MAX_PERIOD_COUNT
      ) {
        return true
      }
      return !isIsoDate(value.startsOn) || isIsoDate(anniversary(value, periodCount))
    },
    {
      message: 'sales.recurring.errors.invalidPeriodCount',
      path: ['periodCount'],
    },
  )

export type RecurrenceInput = z.infer<typeof recurrenceInputSchema>

const SALES_RECURRING_LATEST_EFFECTIVE_ON = '9998-12-31'

const isoDateSchema = z
  .string()
  .trim()
  .refine((value) => isIsoDate(value) && compareIsoDates(value, SALES_RECURRING_LATEST_EFFECTIVE_ON) <= 0, {
    message: 'sales.recurring.errors.invalidEffectiveOn',
  })

export const recurringCancelSettlementSchema = z.enum(SALES_RECURRING_CANCEL_SETTLEMENTS)

export const recurringCancelPreviewSchema = z.object({
  effectiveOn: isoDateSchema.optional(),
  settlement: recurringCancelSettlementSchema.optional(),
})

export const recurringCancelRequestSchema = recurringCancelPreviewSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(191),
  scheduleVersion: z.coerce.number().int().min(1),
})

export const recurringOrderCancelSchema = recurringCancelRequestSchema.extend({
  orderId: z.string().uuid(),
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

export const recurringSettingsSchema = z.object({ cancelSettlement: recurringCancelSettlementSchema })

export const recurringSettingsSaveSchema = recurringSettingsSchema.extend({
  tenantId: z.string().uuid(),
  organizationId: z.string().uuid(),
})

export type RecurringCancelPreviewInput = z.infer<typeof recurringCancelPreviewSchema>
export type RecurringCancelRequestInput = z.infer<typeof recurringCancelRequestSchema>
export type RecurringOrderCancelInput = z.infer<typeof recurringOrderCancelSchema>
export type RecurringSettingsSaveInput = z.infer<typeof recurringSettingsSaveSchema>
