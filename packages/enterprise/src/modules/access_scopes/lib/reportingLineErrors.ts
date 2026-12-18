import {
  ACCESS_SCOPE_REPORTING_CYCLE,
  ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED,
  ACCESS_SCOPE_REPORTING_REACH_EXCEEDED,
} from './reportingHierarchy'

export type ReportingLineErrorKind = 'cycle' | 'depth_exceeded' | 'reach_exceeded'

export type ReportingLineError = { kind: ReportingLineErrorKind; cap: number | null }

const KINDS: Record<string, ReportingLineErrorKind> = {
  [ACCESS_SCOPE_REPORTING_CYCLE]: 'cycle',
  [ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED]: 'depth_exceeded',
  [ACCESS_SCOPE_REPORTING_REACH_EXCEEDED]: 'reach_exceeded',
}

export function readReportingLineError(error: unknown): ReportingLineError | null {
  if (!error || typeof error !== 'object') return null
  const record = error as { code?: unknown; cap?: unknown }
  const kind = typeof record.code === 'string' ? KINDS[record.code] : undefined
  if (!kind) return null
  const cap = typeof record.cap === 'number' && Number.isFinite(record.cap) ? record.cap : null
  return { kind, cap }
}
