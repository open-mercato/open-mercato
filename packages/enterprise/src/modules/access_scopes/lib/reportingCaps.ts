export const ACCESS_SCOPES_CONFIG_MODULE = 'access_scopes'
export const REPORTING_DEPTH_CAP_KEY = 'reporting_depth_cap'
export const REPORTING_REACH_CAP_KEY = 'reporting_reach_cap'

export const DEFAULT_REPORTING_DEPTH_CAP = 5
export const DEFAULT_REPORTING_REACH_CAP = 500
export const MAX_REPORTING_DEPTH_CAP = 50
export const MAX_REPORTING_REACH_CAP = 100_000

export type ReportingCaps = { depth: number; reach: number }

export const DEFAULT_REPORTING_CAPS: ReportingCaps = {
  depth: DEFAULT_REPORTING_DEPTH_CAP,
  reach: DEFAULT_REPORTING_REACH_CAP,
}

export type ReportingCapsDraft = { depthCap: string; reachCap: string }

export type ReportingCapsDraftError = 'depth_invalid' | 'reach_invalid'

export type ReportingCapsDraftResult =
  | { ok: true; value: { depthCap: number; reachCap: number } }
  | { ok: false; errors: Partial<Record<'depthCap' | 'reachCap', ReportingCapsDraftError>> }

function parseCap(raw: string, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null
}

export function validateReportingCapsDraft(draft: ReportingCapsDraft): ReportingCapsDraftResult {
  const depthCap = parseCap(draft.depthCap, MAX_REPORTING_DEPTH_CAP)
  const reachCap = parseCap(draft.reachCap, MAX_REPORTING_REACH_CAP)
  if (depthCap !== null && reachCap !== null) return { ok: true, value: { depthCap, reachCap } }
  return {
    ok: false,
    errors: {
      ...(depthCap === null ? { depthCap: 'depth_invalid' as const } : {}),
      ...(reachCap === null ? { reachCap: 'reach_invalid' as const } : {}),
    },
  }
}
