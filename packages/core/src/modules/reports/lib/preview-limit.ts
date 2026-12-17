import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

/**
 * The preview caps an aggregate at `limit` groups but never raises or
 * replaces the report's own limit: a top-N report previews its N groups and
 * its Other row, exactly like the run.
 */
export function withPreviewLimit(definition: ReportDefinition, limit: number): ReportDefinition {
  if (definition.type === 'flat_list' || definition.type === 'pivot' || definition.type === 'summary') return definition
  const own = typeof definition.limit === 'number' && definition.limit > 0 ? definition.limit : undefined
  // The run computes Other only under the report's own limit; the preview cap never adds one.
  const otherBucket = own === undefined && definition.otherBucket ? { otherBucket: false } : {}
  return { ...definition, limit: Math.min(own ?? limit, limit), ...otherBucket }
}

/** Cap detail rows at `limit`; the Other row and ROLLUP subtotals / grand total always stay. */
export function capPreviewRows(rows: Record<string, unknown>[], limit: number): Record<string, unknown>[] {
  let details = 0
  return rows.filter((row) => {
    if (row._other === true) return true
    if (typeof row._level === 'number' && row._level !== 0) return true
    details += 1
    return details <= limit
  })
}
