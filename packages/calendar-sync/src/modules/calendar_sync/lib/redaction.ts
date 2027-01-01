import { sanitizeExternalHttpUrl } from './external-url'
import type { CalendarConnection, CalendarExternalEvent } from '../data/entities'
import { getCalendarProviderAdapter } from './provider/registry'

export type SerializedExternalListItem = {
  key: string
  sourceId: string
  id: string
  startsAt: string
  endsAt: string
  allDay: boolean
  timezone: string | null
  ownerUserId: string | null
  kind: 'meeting' | 'event' | 'focus_time' | 'out_of_office' | 'busy'
  busy: boolean
  redacted: boolean
  isPrivate?: boolean
  title?: string | null
  location?: string | null
  meetingUrl?: string | null
  meetingProvider?: string | null
  attendeeCount?: number
  externalUrl?: string | null
  sourceLabelKey?: string | null
  updatedAt: string
}

export function isExternalEventRedactedForViewer(
  event: Pick<CalendarExternalEvent, 'ownerUserId' | 'isPrivate'>,
  connection: Pick<CalendarConnection, 'shareEventDetails'> | null | undefined,
  viewerUserId: string,
): boolean {
  if (event.ownerUserId === viewerUserId) return false
  if (event.isPrivate) return true
  return connection?.shareEventDetails !== true
}

export function serializeExternalEventListItem(
  event: CalendarExternalEvent,
  connection: Pick<CalendarConnection, 'shareEventDetails'> | null | undefined,
  viewerUserId: string,
): SerializedExternalListItem {
  const isOwner = event.ownerUserId === viewerUserId
  const redacted = isExternalEventRedactedForViewer(event, connection, viewerUserId)
  const adapter = getCalendarProviderAdapter(event.providerKey)
  const sourceLabelKey = adapter?.labelKey ?? `calendar_sync.providers.${event.providerKey}`

  // Non-owners viewing focus_time / out_of_office only receive kind + times (redacted = true)
  if (!isOwner && (event.kind === 'focus_time' || event.kind === 'out_of_office')) {
    return {
      key: event.id,
      sourceId: 'calendar_sync',
      id: event.id,
      startsAt: event.startsAt.toISOString(),
      endsAt: event.endsAt.toISOString(),
      allDay: event.allDay,
      timezone: event.timezone ?? null,
      ownerUserId: event.ownerUserId,
      kind: event.kind,
      busy: event.isBusy,
      redacted: true,
      sourceLabelKey,
      updatedAt: event.updatedAt.toISOString(),
    }
  }

  if (redacted) {
    return {
      key: event.id,
      sourceId: 'calendar_sync',
      id: event.id,
      startsAt: event.startsAt.toISOString(),
      endsAt: event.endsAt.toISOString(),
      allDay: event.allDay,
      timezone: event.timezone ?? null,
      ownerUserId: event.ownerUserId,
      kind: 'busy',
      busy: event.isBusy,
      redacted: true,
      sourceLabelKey,
      updatedAt: event.updatedAt.toISOString(),
    }
  }

  return {
    key: event.id,
    sourceId: 'calendar_sync',
    id: event.id,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt.toISOString(),
    allDay: event.allDay,
    timezone: event.timezone ?? null,
    ownerUserId: event.ownerUserId,
    kind: event.kind,
    busy: event.isBusy,
    redacted: false,
    ...(isOwner ? { isPrivate: event.isPrivate } : {}),
    title: event.title ?? null,
    location: event.location ?? null,
    meetingUrl: event.meetingUrl ?? null,
    meetingProvider: event.meetingProvider ?? null,
    attendeeCount: event.attendeeCount,
    externalUrl: sanitizeExternalHttpUrl(event.htmlLink),
    sourceLabelKey,
    updatedAt: event.updatedAt.toISOString(),
  }
}
