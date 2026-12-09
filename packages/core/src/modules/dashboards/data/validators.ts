import { z } from 'zod'
import { MAX_DASHBOARD_PRESETS } from '../lib/layoutState'
import {
  MAX_BLOCK_FILTERS,
  MAX_PERSONAL_VIEW_FILTER_SETS,
  MAX_STORED_FILTER_VALUES,
  MAX_VIEW_FILTERS,
} from '@open-mercato/shared/modules/dashboard/blockQuery'

export const MAX_DASHBOARD_LAYOUT_ITEMS = 100
export const MAX_DASHBOARD_WIDGET_ASSIGNMENTS = 200

export const dashboardWidgetIdSchema = z.string().min(1)
export const dashboardWidgetSizeSchema = z.enum(['sm', 'md', 'lg', 'full'])
export const dashboardWidgetHeightSchema = z.enum(['sm', 'md', 'lg'])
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

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function isoDateToUtcMs(value: string): number | null {
  if (!ISO_DATE_PATTERN.test(value)) return null
  const [yearPart, monthPart, dayPart] = value.split('-')
  const year = Number(yearPart)
  const month = Number(monthPart)
  const day = Number(dayPart)
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null
  }
  return date.getTime()
}

const dashboardFilterValueSchema = z.union([z.string().max(200), z.number().finite(), z.boolean()])

const dashboardDeclaredFilterShape = {
  operator: z.enum(['in', 'not_in']),
  values: z.array(dashboardFilterValueSchema).max(MAX_STORED_FILTER_VALUES),
  includeEmpty: z.boolean().optional(),
}

export const dashboardBlockFilterSchema = z.object({
  filterId: z.string().min(1).max(120),
  ...dashboardDeclaredFilterShape,
})

export const dashboardViewFilterSchema = z.object({
  dimension: z.string().min(1).max(120),
  ...dashboardDeclaredFilterShape,
})

const dashboardViewFiltersSchema = z.array(dashboardViewFilterSchema).max(MAX_VIEW_FILTERS)

export const dashboardBlockQuerySchema = z.object({
  entityType: z.string().min(1).max(120),
  filters: z.array(dashboardBlockFilterSchema).max(MAX_BLOCK_FILTERS).optional(),
  dateField: z.string().min(1).max(120).optional(),
  sort: z.object({ by: z.enum(['value', 'label']), direction: z.enum(['asc', 'desc']) }).optional(),
})

export const dashboardLayoutItemSchema = z.object({
  id: z.string().uuid(),
  widgetId: dashboardWidgetIdSchema,
  order: z.number().int().min(0),
  priority: z.number().int().min(0).optional(),
  size: dashboardWidgetSizeSchema.optional(),
  height: dashboardWidgetHeightSchema.optional(),
  accent: dashboardWidgetAccentSchema.optional(),
  settings: z.unknown().optional(),
  query: dashboardBlockQuerySchema.optional(),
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
    })
    .optional(),
  filters: dashboardViewFiltersSchema.optional(),
  viewFilters: z
    .record(z.string().min(1).max(120), dashboardViewFiltersSchema)
    .refine((sets) => Object.keys(sets).length <= MAX_PERSONAL_VIEW_FILTER_SETS, {
      message: 'Too many personal view filter sets',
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
  homeDefault: z.string().min(1).max(120).optional(),
})

export const dashboardLayoutItemPatchSchema = z.object({
  id: z.string().uuid(),
  size: dashboardWidgetSizeSchema.optional(),
  height: dashboardWidgetHeightSchema.optional(),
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

export const MAX_DASHBOARD_VIEW_SHARE_USERS = 200
export const MAX_DASHBOARD_VIEW_SHARE_ROLES = 50

export const dashboardViewShareUpdateSchema = z.object({
  presetId: z.string().min(1).max(120),
  userIds: z.array(z.string().uuid()).max(MAX_DASHBOARD_VIEW_SHARE_USERS).default([]),
  roleIds: z.array(z.string().uuid()).max(MAX_DASHBOARD_VIEW_SHARE_ROLES).default([]),
  everyone: z.boolean().default(false),
  isDefault: z.boolean().default(false),
})

export const dashboardViewHideSchema = z.object({
  ownerUserId: z.string().uuid(),
  presetId: z.string().min(1).max(120),
})

export type DashboardLayoutPayload = z.infer<typeof dashboardLayoutSchema>
export type DashboardLayoutPresetPayload = z.infer<typeof dashboardLayoutPresetSchema>
export type DashboardLayoutItemPayload = z.infer<typeof dashboardLayoutItemSchema>
export type DashboardLayoutItemPatchPayload = z.infer<typeof dashboardLayoutItemPatchSchema>
export type DashboardLayoutPreferencesPayload = z.infer<typeof dashboardLayoutPreferencesSchema>
export type RoleWidgetSettingsPayload = z.infer<typeof roleWidgetSettingsSchema>
export type UserWidgetSettingsPayload = z.infer<typeof userWidgetSettingsSchema>

export const dashboardAttentionStateSchema = z.discriminatedUnion('action', [
  z.object({ ruleId: z.string().min(1).max(200), action: z.literal('snooze'), hours: z.number().int().min(1).max(24 * 30) }),
  z.object({ ruleId: z.string().min(1).max(200), action: z.literal('dismiss'), count: z.number().int().min(0) }),
  z.object({ ruleId: z.string().min(1).max(200), action: z.literal('restore') }),
])

export type DashboardAttentionStateInput = z.infer<typeof dashboardAttentionStateSchema>
