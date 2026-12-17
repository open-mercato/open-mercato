import type { FilterExpr, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { isValidTimeZone } from './schedule-cadence'

/**
 * The report timezone: date buckets, relative dates and `TODAY()` resolve in
 * it. Interactive runs (run, preview, dashboard tiles, exports) take the
 * caller's IANA `timeZone` (the UIs send the browser zone); schedules and
 * snapshots use their own stored zone; materialised results are computed in
 * UTC. Default: UTC.
 */
export const DEFAULT_REPORT_TIMEZONE = 'UTC'

/** The viewer's zone, sent by the builder and dashboard UIs as `timeZone`. */
export function browserTimeZone(): string {
  try {
    return reportTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone)
  } catch {
    return DEFAULT_REPORT_TIMEZONE
  }
}

/** A valid IANA zone, or UTC. */
export function reportTimeZone(value: string | null | undefined): string {
  return typeof value === 'string' && isValidTimeZone(value) ? value : DEFAULT_REPORT_TIMEZONE
}

function filtersUseTimeZone(filters: readonly FilterExpr[] | undefined): boolean {
  return (filters ?? []).some((filter) => {
    if (filter.kind === 'group') return filtersUseTimeZone(filter.children)
    return filter.kind === 'relative_date'
  })
}

const TODAY_CALL = /\bTODAY\s*\(/i

/**
 * Whether the result of a definition depends on the report timezone: date
 * granularity, relative-date filters (own or cross filters) or a formula
 * calling `TODAY()`. A result computed in another zone (materialisation)
 * can be reused only when this is false.
 */
export function definitionUsesTimeZone(definition: ReportDefinition): boolean {
  if (definition.type !== 'flat_list' && definition.type !== 'summary' && Object.keys(definition.granularity ?? {}).length > 0) return true
  if (filtersUseTimeZone(definition.filters)) return true
  if ((definition.crossFilters ?? []).some((cross) => filtersUseTimeZone(cross.filters as FilterExpr[] | undefined))) return true
  const summary = 'summaryFormulas' in definition ? definition.summaryFormulas ?? [] : []
  return [...(definition.formulas ?? []), ...summary].some((formula) => TODAY_CALL.test(formula.expr))
}

/** Whether a stored result computed in UTC may answer a request in `timezone`. */
export function canReuseUtcResult(definition: ReportDefinition, timezone: string): boolean {
  return timezone === DEFAULT_REPORT_TIMEZONE || !definitionUsesTimeZone(definition)
}
