import type { StatusMap, StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { formatDisplayDateTime, type DisplaySettings } from '@open-mercato/ui/primitives/date-format'
import type { DataExitRunRow } from './types'

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const exponent = Math.min(UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** exponent
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[exponent]}`
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value)
}

export function formatDateTime(
  value: string | null,
  locale?: string,
  settings?: DisplaySettings,
): string {
  return formatDisplayDateTime(value, locale, settings) ?? '—'
}

const STATUS_VARIANTS: StatusMap = {
  abandoned: 'warning',
  scheduled: 'neutral',
  pending_approval: 'warning',
  queued: 'info',
  running: 'info',
  completed: 'success',
  incomplete: 'warning',
  refused: 'error',
  failed: 'error',
  cancelled: 'neutral',
  expired: 'neutral',
  ready: 'success',
  blocked: 'error',
  zero_match: 'neutral',
  unsupported: 'error',
}

export function statusVariant(status: string): StatusBadgeVariant {
  return STATUS_VARIANTS[status] ?? 'neutral'
}

export function isErasureRun(run: Pick<DataExitRunRow, 'kind'>): boolean {
  return run.kind === 'subject_anonymize' || run.kind === 'subject_delete'
}

export function runProgressPercent(run: Pick<DataExitRunRow, 'status' | 'totals' | 'estimate'>): number | null {
  if (run.status === 'completed' || run.status === 'incomplete') return 100
  const estimated = run.estimate?.totals.records ?? 0
  if (!estimated) return null
  return Math.min(99, Math.floor((run.totals.records / estimated) * 100))
}

export const ACTIVE_STATUSES = new Set(['scheduled', 'pending_approval', 'queued', 'running'])

export function isCancellable(
  run: Pick<DataExitRunRow, 'status' | 'cancelRequested' | 'kind' | 'domainEffectsCommitted'>,
): boolean {
  if (isErasureRun(run)) {
    if (run.domainEffectsCommitted) return false
    return (run.status === 'pending_approval' || run.status === 'queued' || run.status === 'running') && !run.cancelRequested
  }
  return (run.status === 'scheduled' || run.status === 'queued' || run.status === 'running') && !run.cancelRequested
}

export function partDownloadHref(runId: string, seq: number): string {
  return `/api/data_exit/runs/${encodeURIComponent(runId)}/parts/${seq}`
}

export function certificateDownloadHref(runId: string): string {
  return `/api/data_exit/runs/${encodeURIComponent(runId)}/certificate`
}
