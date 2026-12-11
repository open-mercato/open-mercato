import type { StatusMap, StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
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

export function formatDateTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—'
}

const STATUS_VARIANTS: StatusMap = {
  abandoned: 'warning',
  scheduled: 'neutral',
  queued: 'info',
  running: 'info',
  completed: 'success',
  incomplete: 'warning',
  failed: 'error',
  cancelled: 'neutral',
  expired: 'neutral',
}

export function statusVariant(status: string): StatusBadgeVariant {
  return STATUS_VARIANTS[status] ?? 'neutral'
}

export function runProgressPercent(run: Pick<DataExitRunRow, 'status' | 'totals' | 'estimate'>): number | null {
  if (run.status === 'completed' || run.status === 'incomplete') return 100
  const estimated = run.estimate?.totals.records ?? 0
  if (!estimated) return null
  return Math.min(99, Math.floor((run.totals.records / estimated) * 100))
}

export const ACTIVE_STATUSES = new Set(['scheduled', 'queued', 'running'])

export function isCancellable(run: Pick<DataExitRunRow, 'status' | 'cancelRequested'>): boolean {
  return ACTIVE_STATUSES.has(run.status) && !run.cancelRequested
}

export function partDownloadHref(runId: string, seq: number): string {
  return `/api/data_exit/runs/${encodeURIComponent(runId)}/parts/${seq}`
}
