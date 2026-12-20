import { createHash } from 'node:crypto'

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const UTC_SECOND_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const LOCAL_WALL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/

function formatUtcSeconds(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0')
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mm = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`
}

function resolveTimezoneOffsetMs(utcGuessMs: number, timezone: string): number | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    const parts = formatter.formatToParts(new Date(utcGuessMs))
    const read = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0')
    const asUtc = Date.UTC(
      read('year'),
      read('month') - 1,
      read('day'),
      read('hour'),
      read('minute'),
      read('second'),
    )
    return asUtc - utcGuessMs
  } catch {
    return null
  }
}

function wallTimeInZoneToUtc(trimmed: string, timezone: string): Date | null {
  const match = LOCAL_WALL_PATTERN.exec(trimmed)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? '0')
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  const firstOffset = resolveTimezoneOffsetMs(wallAsUtc, timezone)
  if (firstOffset === null) return null
  const candidate = wallAsUtc - firstOffset
  const secondOffset = resolveTimezoneOffsetMs(candidate, timezone)
  if (secondOffset === null) return null
  return new Date(wallAsUtc - secondOffset)
}

/**
 * Canonical cross-provider `instanceKey` builder (`calendar-provider.v1`).
 * - Non-recurring events & series masters (`originalStart == null`): `''`
 * - All-day instances: `YYYY-MM-DD`
 * - Timed instances: UTC second precision `YYYY-MM-DDTHH:mm:ssZ`
 */
export function buildInstanceKey(input: {
  originalStart: string | null
  allDay: boolean
  timezone: string | null
}): string {
  if (!input.originalStart) return ''
  const trimmed = input.originalStart.trim()
  if (!trimmed) return ''

  if (input.allDay) {
    const dateOnly = DATE_ONLY_PATTERN.exec(trimmed)
    if (dateOnly) return trimmed
    const prefix = trimmed.slice(0, 10)
    if (DATE_ONLY_PATTERN.test(prefix)) return prefix
    const parsed = new Date(trimmed)
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`[internal] Invalid all-day originalStart: ${trimmed}`)
    }
    return parsed.toISOString().slice(0, 10)
  }

  // If explicit zone/offset is absent and an IANA timezone is supplied, convert wall time in that timezone to UTC.
  const hasExplicitZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
  if (!hasExplicitZone && input.timezone) {
    const converted = wallTimeInZoneToUtc(trimmed, input.timezone)
    if (converted && !Number.isNaN(converted.getTime())) {
      return formatUtcSeconds(converted)
    }
  }

  // Date-only string for a non-all-day event defaults to UTC midnight
  if (DATE_ONLY_PATTERN.test(trimmed)) {
    return `${trimmed}T00:00:00Z`
  }

  const parsed = new Date(hasExplicitZone ? trimmed : `${trimmed}Z`)
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`[internal] Invalid timed originalStart: ${trimmed}`)
  }
  return formatUtcSeconds(parsed)
}

export function isValidInstanceKey(key: string): boolean {
  if (key === '') return true
  return DATE_ONLY_PATTERN.test(key) || UTC_SECOND_PATTERN.test(key)
}

/**
 * Synthetic meeting key for UID-less events or UID collision fallback.
 * Scoped by connection so local IDs from different calendars never collide.
 */
export function buildSyntheticIcalUid(
  providerKey: string,
  connectionId: string,
  externalId: string,
): string {
  return `provider:${providerKey}:${connectionId}:${externalId}`
}

/**
 * Deterministic CRM-origin iCal UID derived from `<linkId>:<insertGeneration>`.
 */
export function buildCrmIcalUid(idempotencyKey: string): string {
  const digest = createHash('sha256').update(idempotencyKey, 'utf8').digest('hex').slice(0, 32)
  return `${digest}@open-mercato`
}
