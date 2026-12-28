import { type DateRangePreset, isValidDateRangePreset } from '@open-mercato/ui/backend/date-range'
import { isKpiSignalMode, type KpiSignalMode } from '@open-mercato/core/modules/dashboards/lib/kpiSignal'

export type NewCustomersKpiSettings = {
  dateRangeMode?: 'global' | 'custom'
  dateRange: DateRangePreset
  showComparison: boolean
  signalMode: KpiSignalMode
}

export const DEFAULT_SETTINGS: NewCustomersKpiSettings = {
  dateRangeMode: 'global',
  dateRange: 'this_month',
  showComparison: true,
  signalMode: 'xmr',
}

export function hydrateSettings(raw: unknown): NewCustomersKpiSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS }
  const obj = raw as Record<string, unknown>
  return {
    dateRangeMode: obj.dateRangeMode === 'custom' ? 'custom' : 'global',
    dateRange: isValidDateRangePreset(obj.dateRange) ? obj.dateRange : DEFAULT_SETTINGS.dateRange,
    showComparison: typeof obj.showComparison === 'boolean' ? obj.showComparison : DEFAULT_SETTINGS.showComparison,
    signalMode: isKpiSignalMode(obj.signalMode) ? obj.signalMode : DEFAULT_SETTINGS.signalMode,
  }
}
