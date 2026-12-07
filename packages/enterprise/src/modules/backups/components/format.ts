import type { BackupSchedulePreset } from '../data/validators'

export function formatBytes(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const num = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(num) || num < 0) return '—'
  if (num === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = num
  let unitIndex = 0
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024
    unitIndex += 1
  }
  const precision = unitIndex === 0 ? 0 : size >= 100 ? 0 : 1
  return `${size.toFixed(precision)} ${units[unitIndex]}`
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

export function formatHoursAgo(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const diffMs = Math.max(0, Date.now() - date.getTime())
  const hours = Math.floor(diffMs / (60 * 60 * 1000))
  if (hours < 1) {
    const minutes = Math.max(1, Math.floor(diffMs / (60 * 1000)))
    return `${minutes} m`
  }
  return `${hours} h`
}

export function formatUtcTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    hour12: false,
  }) + ' UTC'
}

export function shortFingerprint(fingerprint: string | null | undefined): string {
  if (!fingerprint) return '—'
  if (fingerprint.length <= 12) return fingerprint
  return `${fingerprint.slice(0, 4)}…${fingerprint.slice(-4)}`
}

export function extractTimeFromCron(cron: string): string {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return '02:00'
  const minute = /^\d{1,2}$/.test(parts[0]) ? parts[0].padStart(2, '0') : '00'
  const hourToken = parts[1].split(',')[0]
  const hour = /^\d{1,2}$/.test(hourToken) ? hourToken.padStart(2, '0') : '02'
  return `${hour}:${minute}`
}

export function buildCronFromPresetAndTime(
  preset: BackupSchedulePreset,
  timeUtc: string,
  customCron: string,
): string {
  if (preset === 'custom') {
    return customCron.trim()
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeUtc.trim())
  const hour = match ? Math.min(23, Math.max(0, Number(match[1]))) : 2
  const minute = match ? Math.min(59, Math.max(0, Number(match[2]))) : 0

  if (preset === 'daily') {
    return `${minute} ${hour} * * *`
  }
  if (preset === 'twice_daily') {
    const secondHour = (hour + 12) % 24
    const sorted = [hour, secondHour].sort((a, b) => a - b)
    return `${minute} ${sorted[0]},${sorted[1]} * * *`
  }
  // weekly (Sunday)
  return `${minute} ${hour} * * 0`
}
