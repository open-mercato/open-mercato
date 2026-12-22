import type { DashboardTileInput } from '../data/validators'
import { buildDrillHref, type DrillFilter } from './drill'

/**
 * Merge dashboard-level params with per-tile param bindings. The tile bindings
 * are evaluated per-source:
 * - `literal`     → the literal value wins.
 * - `parameter`   → look up the value in the dashboard params map.
 * - `record-field`→ ignored at run-time (only meaningful for record-embed-host).
 */
export function mergeTileParams(
  dashboardParams: Record<string, unknown>,
  bindings: DashboardTileInput['paramBindings'],
): Record<string, unknown> {
  if (!bindings) return { ...dashboardParams }
  const out: Record<string, unknown> = { ...dashboardParams }
  for (const [paramKey, binding] of Object.entries(bindings)) {
    if (binding.source === 'literal') {
      out[paramKey] = binding.value
    } else if (binding.source === 'parameter') {
      const source = binding.parameter
      if (dashboardParams[source] !== undefined) out[paramKey] = dashboardParams[source]
    }
  }
  return out
}

/**
 * Link from a dashboard tile to its report (drill-down or "Open report"). It
 * carries the parameters the tile actually ran with (dashboard values merged
 * with the tile's bindings), so the report shows the same numbers, and marks
 * a drill from a `specified_user` dashboard so the report explains that it
 * runs with the viewer's own access.
 */
export function buildTileReportHref(input: {
  reportId: string
  filters: readonly DrillFilter[]
  dashboardParams: Record<string, unknown>
  paramBindings: DashboardTileInput['paramBindings']
  fromRunAs: boolean
  /** Dashboard page the report links back to (`returnTo`), e.g. `/backend/reports/dashboards/<id>`. */
  returnTo?: string
}): string {
  let href = buildDrillHref(input.reportId, input.filters, mergeTileParams(input.dashboardParams, input.paramBindings))
  const append = (key: string, value: string) => {
    href = `${href}${href.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`
  }
  if (input.fromRunAs) append('drillFrom', 'run_as')
  if (input.returnTo) append('returnTo', input.returnTo)
  return href
}

/** Back link of a dashboard, as `buildTileReportHref` carries it in `returnTo`. */
export function dashboardReturnPath(dashboardId: string): string {
  return `/backend/reports/dashboards/${encodeURIComponent(dashboardId)}`
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return out
}
