import { createHash } from 'node:crypto'
import { isAllowedMeetingEntryPointUri, isAllowedMeetingUrl } from '@open-mercato/shared/lib/url/meetingEntryPoint'
import type { CalendarMeetingDetails, NormalizedCalendarEvent } from './provider/types'

const KNOWN_MEETING_HOST_PATTERNS: Array<{ provider: string; pattern: RegExp }> = [
  { provider: 'google_meet', pattern: /^https:\/\/meet\.google\.com\/[a-z0-9-]+/i },
  { provider: 'zoom', pattern: /^https:\/\/([a-z0-9-]+\.)?zoom\.us\/[jw]\/[a-z0-9?=&_-]+/i },
  { provider: 'teams', pattern: /^https:\/\/teams\.(microsoft|live)\.com\/l\/meetup-join\/[^\s<>"]+/i },
  { provider: 'webex', pattern: /^https:\/\/([a-z0-9-]+\.)?webex\.com\/[^\s<>"]+/i },
]

export function hashAttendeeEmail(email: string): string {
  const normalized = email.trim().toLowerCase()
  return createHash('sha256').update(normalized).digest('hex')
}

export function extractEmailDomain(email: string): string | null {
  const normalized = email.trim().toLowerCase()
  const at = normalized.lastIndexOf('@')
  if (at <= 0 || at === normalized.length - 1) return null
  return normalized.slice(at + 1)
}

export function computeSyntheticIcalUid(
  providerKey: string,
  connectionId: string,
  externalId: string,
): string {
  return `provider:${providerKey}:${connectionId}:${externalId}`
}

export function computeCrmIcalUid(linkId: string, insertGeneration: number): string {
  const digest = createHash('sha256')
    .update(`${linkId}:${insertGeneration}`)
    .digest('hex')
    .slice(0, 32)
  return `${digest}@open-mercato`
}

export function computeIdempotencyKey(linkId: string, insertGeneration: number): string {
  return `${linkId}:${insertGeneration}`
}

export function stripHtmlPreservingLinks(input: string | null | undefined): string | null {
  if (input == null) return null
  const trimmed = input.trim()
  if (!trimmed) return null
  if (!/[<>]/.test(trimmed)) return trimmed

  let out = trimmed
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  out = out.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
    const cleanInner = inner.replace(/<[^>]+>/g, '').trim()
    const cleanHref = href.trim()
    if (!cleanHref || cleanInner === cleanHref) return cleanInner || cleanHref
    return cleanInner ? `${cleanInner} (${cleanHref})` : cleanHref
  })
  out = out.replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, '\n')
  out = out.replace(/<li\b[^>]*>/gi, '- ')
  out = out.replace(/<[^>]+>/g, '')
  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join('\n')
    .trim()

  return out || null
}

export function normalizeEventDescription(
  desc: NormalizedCalendarEvent['description'],
): string | null {
  if (!desc || !desc.value) return null
  if (desc.format === 'html') return stripHtmlPreservingLinks(desc.value)
  const trimmed = desc.value.trim()
  return trimmed || null
}

export function extractMeetingUrlFromText(
  location?: string | null,
  description?: string | null,
): { url: string; provider: string } | null {
  const haystack = `${location ?? ''}\n${description ?? ''}`
  const urlMatches = haystack.match(/https:\/\/[^\s<>")'\]]+/gi) ?? []
  for (const raw of urlMatches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, '')
    if (!isAllowedMeetingUrl(cleaned)) continue
    for (const entry of KNOWN_MEETING_HOST_PATTERNS) {
      if (entry.pattern.test(cleaned)) {
        return { url: cleaned, provider: entry.provider }
      }
    }
  }
  return null
}

export function sanitizeConferenceData(
  event: Pick<NormalizedCalendarEvent, 'conference' | 'location' | 'description'>,
): {
  meetingUrl: string | null
  meetingProvider: string | null
  meetingDetails: CalendarMeetingDetails | null
} {
  if (event.conference) {
    const rawDetails = event.conference.details
    const allowedPoints = (rawDetails?.entryPoints ?? []).filter((ep) =>
      isAllowedMeetingEntryPointUri(ep.type, ep.uri),
    )
    const joinUrl =
      event.conference.url && isAllowedMeetingUrl(event.conference.url)
        ? event.conference.url
        : allowedPoints.find((ep) => ep.type === 'video' && isAllowedMeetingUrl(ep.uri))?.uri ?? null
    const details: CalendarMeetingDetails = {
      ...(rawDetails?.conferenceId ? { conferenceId: rawDetails.conferenceId } : {}),
      ...(allowedPoints.length > 0 ? { entryPoints: allowedPoints } : {}),
      ...(rawDetails?.notes ? { notes: rawDetails.notes } : {}),
    }
    return {
      meetingUrl: joinUrl,
      meetingProvider: event.conference.provider || null,
      meetingDetails: Object.keys(details).length > 0 ? details : null,
    }
  }

  const descText = normalizeEventDescription(event.description)
  const fallback = extractMeetingUrlFromText(event.location, descText)
  if (fallback) {
    return {
      meetingUrl: fallback.url,
      meetingProvider: fallback.provider,
      meetingDetails: null,
    }
  }

  return {
    meetingUrl: null,
    meetingProvider: null,
    meetingDetails: null,
  }
}

export function extractRecurrenceEnd(recurrence: string[] | null | undefined): Date | null {
  if (!recurrence || recurrence.length === 0) return null
  for (const line of recurrence) {
    const m = /UNTIL=(\d{8}(?:T\d{6}Z?)?)/i.exec(line)
    if (m) {
      const raw = m[1]
      if (raw.length === 8) {
        const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T23:59:59.000Z`
        const d = new Date(iso)
        if (!Number.isNaN(d.getTime())) return d
      } else {
        const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}${raw.endsWith('Z') ? 'Z' : 'Z'}`
        const d = new Date(iso)
        if (!Number.isNaN(d.getTime())) return d
      }
    }
  }
  return null
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString())
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(',')}}`
}

export function computeEventContentHash(event: NormalizedCalendarEvent): string {
  const conference = sanitizeConferenceData(event)
  const sortedAttendees = [...event.attendees]
    .map((a) => ({
      email: a.email.trim().toLowerCase(),
      name: a.name ?? null,
      status: a.status,
      organizer: Boolean(a.organizer),
      resource: Boolean(a.resource),
    }))
    .sort((a, b) => a.email.localeCompare(b.email))

  const payload = {
    title: event.title?.trim() ?? null,
    description: normalizeEventDescription(event.description),
    start: event.start,
    end: event.end,
    allDay: event.allDay,
    timezone: event.timezone ?? null,
    location: event.location?.trim().slice(0, 500) ?? null,
    meetingUrl: conference.meetingUrl,
    meetingProvider: conference.meetingProvider,
    meetingDetails: conference.meetingDetails,
    attendees: sortedAttendees,
    kind: event.kind,
    isPrivate: event.isPrivate,
    isBusy: event.isBusy,
    recurrence: event.recurrence ?? null,
  }
  return createHash('sha256').update(stableJson(payload)).digest('hex')
}

export function computeSyncedFieldsHash(storedFields: unknown): string {
  return createHash('sha256').update(stableJson(storedFields)).digest('hex')
}

export function arraysEqualSorted(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const left = [...(a ?? [])].sort()
  const right = [...(b ?? [])].sort()
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}
