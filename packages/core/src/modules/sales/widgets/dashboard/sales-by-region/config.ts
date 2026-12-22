import { type DateRangePreset, isValidDateRangePreset } from '@open-mercato/ui/backend/date-range'

export type SalesByRegionSettings = {
  dateRangeMode?: 'global' | 'custom'
  dateRange: DateRangePreset
  limit: number
  /** `bars` ranks regions by total; `flow` shows how the regions' shares move over time. */
  variant: 'bars' | 'flow'
}

export const DEFAULT_SETTINGS: SalesByRegionSettings = {
  dateRangeMode: 'global',
  dateRange: 'this_month',
  limit: 10,
  variant: 'bars',
}

export function hydrateSettings(raw: unknown): SalesByRegionSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS }
  const obj = raw as Record<string, unknown>
  const parsedLimit = Number(obj.limit)
  return {
    dateRangeMode: obj.dateRangeMode === 'custom' ? 'custom' : 'global',
    dateRange: isValidDateRangePreset(obj.dateRange) ? obj.dateRange : DEFAULT_SETTINGS.dateRange,
    limit: Number.isFinite(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 20 ? Math.floor(parsedLimit) : DEFAULT_SETTINGS.limit,
    variant: obj.variant === 'flow' ? 'flow' : 'bars',
  }
}
