import type { BackupSchedulePreset } from '../data/validators'

function formatUnit(value: number, unit: string, locale?: string, maximumFractionDigits = 0): string {
  return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits }).format(value)
}

export function formatBytes(value: number | string | null | undefined, locale?: string): string {
  if (value === null || value === undefined || value === '') return '—'
  const num = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(num) || num < 0) return '—'
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte']
  let size = num
  let unitIndex = 0
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024
    unitIndex += 1
  }
  return formatUnit(size, units[unitIndex], locale, unitIndex === 0 || size >= 100 ? 0 : 1)
}

export function formatDuration(ms: number | null | undefined, locale?: string): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${formatUnit(hours, 'hour', locale)} ${formatUnit(minutes, 'minute', locale)}`
  if (minutes > 0) return `${formatUnit(minutes, 'minute', locale)} ${formatUnit(seconds, 'second', locale)}`
  return formatUnit(seconds, 'second', locale)
}

export function formatHoursAgo(iso: string | null | undefined, locale?: string): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  const diffMs = Math.max(0, Date.now() - date.getTime())
  const minutes = Math.max(1, Math.floor(diffMs / 60000))
  return minutes < 60
    ? formatUnit(minutes, 'minute', locale)
    : formatUnit(Math.floor(minutes / 60), 'hour', locale)
}

export function formatUtcTimestamp(iso: string | null | undefined, locale?: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
    hourCycle: 'h23',
  }).format(date)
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

export function resolveScheduleTiming(preset: BackupSchedulePreset, cron: string) {
  const timeUtc = extractTimeFromCron(cron)
  const matchesPreset = buildCronFromPresetAndTime(preset, timeUtc, cron) === cron
  return { preset: matchesPreset ? preset : 'custom', timeUtc, customCron: cron } as const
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
    const sorted = [hour, secondHour].sort((leftHour, rightHour) => leftHour - rightHour)
    return `${minute} ${sorted[0]},${sorted[1]} * * *`
  }
  // weekly (Sunday)
  return `${minute} ${hour} * * 0`
}
