import { dashboardRangeDays, isoDateToUtcMs, MAX_DASHBOARD_DATE_RANGE_DAYS } from '@open-mercato/shared/modules/dashboard/dateRange'
import { z } from 'zod'
import { MAX_DASHBOARD_PRESETS } from '../lib/layoutState'

export const MAX_DASHBOARD_LAYOUT_ITEMS = 100
export const MAX_DASHBOARD_WIDGET_ASSIGNMENTS = 200

export const dashboardWidgetIdSchema = z.string().min(1)
export const dashboardWidgetSizeSchema = z.enum(['sm', 'md', 'lg', 'full'])
export const dashboardWidgetAccentSchema = z.enum(['neutral', 'info', 'success', 'warning', 'error', 'brand'])
export const dashboardDateRangeCompareSchema = z.enum(['previous_period', 'previous_year', 'none'])
export const dashboardDateRangePresetSchema = z.enum([
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_quarter',
  'last_quarter',
  'this_year',
  'last_year',
  'last_7_days',
  'last_30_days',
  'last_90_days',
  'custom',
])


export const dashboardLayoutItemSchema = z.object({
  id: z.string().uuid(),
  widgetId: dashboardWidgetIdSchema,
  order: z.number().int().min(0),
  priority: z.number().int().min(0).optional(),
  size: dashboardWidgetSizeSchema.optional(),
  accent: dashboardWidgetAccentSchema.optional(),
  settings: z.unknown().optional(),
})

export const dashboardLayoutPreferencesSchema = z.object({
  dateRange: z
    .object({
      preset: dashboardDateRangePresetSchema,
      from: z.string().optional(),
      to: z.string().optional(),
      compare: dashboardDateRangeCompareSchema,
    })
    .superRefine((dateRange, ctx) => {
      if (dateRange.preset !== 'custom') return

      const from = dateRange.from ? isoDateToUtcMs(dateRange.from) : null
      const to = dateRange.to ? isoDateToUtcMs(dateRange.to) : null

      if (from === null) {
        ctx.addIssue({ code: 'custom', path: ['from'], message: 'Invalid custom date range start' })
      }
      if (to === null) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: 'Invalid custom date range end' })
      }
      if (from !== null && to !== null && from > to) {
        ctx.addIssue({ code: 'custom', path: ['from'], message: 'Custom date range start must be before end' })
      }
      if (from !== null && to !== null && dashboardRangeDays(from, to) > MAX_DASHBOARD_DATE_RANGE_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: 'Date range must not exceed 366 days' })
      }
    })
    .optional(),
})

export const dashboardLayoutPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  items: z.array(dashboardLayoutItemSchema).max(MAX_DASHBOARD_LAYOUT_ITEMS),
  preferences: dashboardLayoutPreferencesSchema.optional(),
})

export const dashboardLayoutSchema = z.object({
  items: z.array(dashboardLayoutItemSchema).max(MAX_DASHBOARD_LAYOUT_ITEMS),
  preferences: dashboardLayoutPreferencesSchema.optional(),
  presets: z.array(dashboardLayoutPresetSchema).max(MAX_DASHBOARD_PRESETS).optional(),
  activePresetId: z.string().min(1).optional(),
})

export const dashboardLayoutItemPatchSchema = z.object({
  id: z.string().uuid(),
  size: dashboardWidgetSizeSchema.optional(),
  accent: dashboardWidgetAccentSchema.optional(),
  settings: z.unknown().optional(),
})

export const roleWidgetSettingsSchema = z.object({
  roleId: z.string().uuid(),
  widgetIds: z.array(dashboardWidgetIdSchema).max(MAX_DASHBOARD_WIDGET_ASSIGNMENTS),
})

export const userWidgetSettingsSchema = z.object({
  userId: z.string().uuid(),
  mode: z.enum(['inherit', 'override']).default('inherit'),
  widgetIds: z.array(dashboardWidgetIdSchema).max(MAX_DASHBOARD_WIDGET_ASSIGNMENTS),
})

export type DashboardLayoutPayload = z.infer<typeof dashboardLayoutSchema>
export type DashboardLayoutPresetPayload = z.infer<typeof dashboardLayoutPresetSchema>
export type DashboardLayoutItemPayload = z.infer<typeof dashboardLayoutItemSchema>
export type DashboardLayoutItemPatchPayload = z.infer<typeof dashboardLayoutItemPatchSchema>
export type DashboardLayoutPreferencesPayload = z.infer<typeof dashboardLayoutPreferencesSchema>
export type RoleWidgetSettingsPayload = z.infer<typeof roleWidgetSettingsSchema>
export type UserWidgetSettingsPayload = z.infer<typeof userWidgetSettingsSchema>
