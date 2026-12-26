import { projectCalendarInteractionTiming } from '@open-mercato/core/helpers/calendar/interactionTiming'
import type {
  CalendarInteractionPayload,
  CalendarItem,
  CalendarItemStatus,
  CalendarLocationKind,
  CalendarParticipant,
  CalendarPlatform,
} from '../../components/calendar/types'
import { categoryOf } from './categories'
import { participantActorKey } from './participantIdentity'
import { isTerminalInteractionStatus } from '../interactionStatus'

export function calendarDisplayStatus(status: string): CalendarItemStatus {
  if (status === 'canceled') return 'canceled'
  return isTerminalInteractionStatus(status) ? 'done' : 'planned'
}

export function detectPlatform(location: string | null): CalendarPlatform | null {
  if (!location) return null
  const normalized = location.toLowerCase()
  if (normalized.includes('zoom.us') || normalized.includes('zoom')) return 'zoom'
  if (normalized.includes('meet.google') || normalized.includes('on meet')) return 'meet'
  if (normalized.includes('slack')) return 'slack'
  if (normalized.includes('teams')) return 'teams'
  return null
}

function detectLocationKind(location: string | null, platform: CalendarPlatform | null): CalendarLocationKind | null {
  if (!location) return null
  const normalized = location.trim().toLowerCase()
  if (normalized.startsWith('http') || normalized.startsWith('www')) return 'url'
  if (platform) return 'platform'
  return 'venue'
}

function mapParticipants(payload: CalendarInteractionPayload): CalendarParticipant[] {
  const participants = payload.participants
  if (!Array.isArray(participants)) return []
  const seen = new Set<string>()
  const mapped: CalendarParticipant[] = []
  for (const participant of participants) {
    const dedupeKey = participantActorKey(participant)
    if (dedupeKey) {
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
    }
    const entry: CalendarParticipant = {}
    if (typeof participant.userId === 'string') entry.userId = participant.userId
    if (typeof participant.name === 'string') entry.name = participant.name
    if (typeof participant.email === 'string') entry.email = participant.email
    if (typeof participant.status === 'string') entry.status = participant.status
    if (typeof participant.role === 'string') entry.role = participant.role
    if (typeof participant.rsvpStatus === 'string') entry.rsvpStatus = participant.rsvpStatus
    mapped.push(entry)
  }
  return mapped
}

export function mapInteractionToCalendarItem(
  payload: CalendarInteractionPayload,
  typeColorByType: Record<string, string | null>,
): CalendarItem | null {
  const timing = projectCalendarInteractionTiming(payload)
  if (!timing) return null

  const location = payload.location ?? null
  const meetingUrl = payload.meetingUrl ?? null
  const meetingProvider = payload.meetingProvider ?? null
  const meetingDetails = payload.meetingDetails ?? null
  const platform = detectPlatform(meetingUrl ?? location)

  return {
    id: payload.id,
    title: payload.title ?? '',
    interactionType: payload.interactionType,
    category: categoryOf(payload.interactionType),
    status: calendarDisplayStatus(payload.status),
    ...timing,
    location,
    meetingUrl,
    meetingProvider,
    meetingDetails,
    platform,
    locationKind: detectLocationKind(location, platform),
    participants: mapParticipants(payload),
    ownerUserId: payload.ownerUserId ?? null,
    entityId: payload.entityId ?? null,
    dealId: payload.dealId ?? null,
    color: payload.appearanceColor ?? typeColorByType[payload.interactionType] ?? null,
    isRecurringOccurrence: false,
    updatedAt: payload.updatedAt ?? null,
    raw: payload,
  }
}
