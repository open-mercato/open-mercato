import {
  isAllowedMeetingEntryPointUri,
  isAllowedMeetingUrl,
} from '@open-mercato/shared/lib/url/meetingEntryPoint'
import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import type { CustomerInteractionMeetingDetails } from '../../data/entities'
import type { CalendarCategory, CalendarItem, CalendarRange } from '../../components/calendar/types'
import { detectPlatform } from './mapItem'

export const EXTERNAL_SOURCE_MAX_ITEMS = 500

export type CalendarExternalItemKind =
  | 'meeting'
  | 'event'
  | 'focus_time'
  | 'out_of_office'
  | 'busy'

export type CalendarExternalItem = {
  key: string
  sourceId: string
  id: string
  startsAt: string
  endsAt: string
  allDay: boolean
  timezone?: string | null
  ownerUserId: string | null
  kind: CalendarExternalItemKind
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
}

export type CalendarItemSource = {
  id: string
  labelKey: string
  fetchItems(
    range: { from: Date; to: Date },
    ctx: { signal: AbortSignal },
  ): Promise<{ items: CalendarExternalItem[]; truncated: boolean }>
}

export type CalendarItemSourceWidget = InjectionWidgetModule & {
  source?: CalendarItemSource
  sources?: readonly CalendarItemSource[]
}

export type CalendarExternalItemDetailsProps = {
  item: CalendarExternalItem
  onPromoted?: () => void
}

export type FetchExternalCalendarItemsResult = {
  items: CalendarItem[]
  truncated: boolean
  failedSources: Array<{ id: string; labelKey: string }>
}

export function resolveExternalSourcesFromWidgets(
  modules: ReadonlyArray<unknown>,
): CalendarItemSource[] {
  const seen = new Set<string>()
  const sources: CalendarItemSource[] = []
  for (const mod of modules) {
    if (!mod || typeof mod !== 'object') continue
    const candidate = mod as CalendarItemSourceWidget
    const list: CalendarItemSource[] = []
    if (candidate.source && typeof candidate.source.fetchItems === 'function') {
      list.push(candidate.source)
    }
    if (Array.isArray(candidate.sources)) {
      for (const entry of candidate.sources) {
        if (entry && typeof entry.fetchItems === 'function') list.push(entry)
      }
    }
    for (const source of list) {
      if (!source.id || seen.has(source.id)) continue
      seen.add(source.id)
      sources.push(source)
    }
  }
  return sources
}

function externalKindToCategory(kind: CalendarExternalItemKind): CalendarCategory {
  if (kind === 'meeting') return 'meeting'
  if (kind === 'event') return 'event'
  return 'other'
}

export function mapExternalItemToCalendarItem(
  ext: CalendarExternalItem,
  fallbackSourceLabelKey?: string | null,
): CalendarItem | null {
  const start = new Date(ext.startsAt)
  const end = new Date(ext.endsAt)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return null
  }
  const normalizedExternal: CalendarExternalItem = {
    ...ext,
    sourceLabelKey: ext.sourceLabelKey ?? fallbackSourceLabelKey ?? null,
  }
  const location = ext.redacted ? null : (ext.location ?? null)
  const meetingUrl = ext.redacted ? null : (ext.meetingUrl ?? null)
  const platform = detectPlatform(meetingUrl ?? location)
  return {
    id: `ext:${ext.sourceId}:${ext.key}`,
    title: ext.redacted ? '' : (ext.title ?? ''),
    interactionType: ext.kind,
    category: externalKindToCategory(ext.kind),
    status: 'planned',
    start,
    end,
    allDay: ext.allDay,
    location,
    meetingUrl,
    meetingProvider: ext.redacted ? null : (ext.meetingProvider ?? null),
    meetingDetails: null,
    platform,
    locationKind: location
      ? (/^(https?:\/\/|www\.)/i.test(location.trim()) ? 'url' : platform ? 'platform' : 'venue')
      : null,
    participants: [],
    ownerUserId: ext.ownerUserId ?? null,
    entityId: null,
    dealId: null,
    color: null,
    isRecurringOccurrence: false,
    updatedAt: null,
    external: normalizedExternal,
    raw: {
      id: `ext:${ext.sourceId}:${ext.key}`,
      interactionType: ext.kind,
      status: 'planned',
      title: ext.redacted ? null : (ext.title ?? null),
      location,
      meetingUrl,
      meetingProvider: ext.redacted ? null : (ext.meetingProvider ?? null),
      ownerUserId: ext.ownerUserId ?? null,
      allDay: ext.allDay,
      timezone: ext.timezone ?? null,
    },
  }
}

export async function fetchExternalCalendarItems(
  sources: readonly CalendarItemSource[],
  range: CalendarRange,
  signal: AbortSignal,
  capPerSource: number = EXTERNAL_SOURCE_MAX_ITEMS,
): Promise<FetchExternalCalendarItemsResult> {
  if (sources.length === 0) {
    return { items: [], truncated: false, failedSources: [] }
  }
  const settled = await Promise.allSettled(
    sources.map((source) => source.fetchItems({ from: range.from, to: range.to }, { signal })),
  )
  const items: CalendarItem[] = []
  let truncated = false
  const failedSources: Array<{ id: string; labelKey: string }> = []

  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]
    const result = settled[index]
    if (result.status === 'rejected') {
      if (signal.aborted) continue
      const reason = result.reason as { name?: string } | null
      if (reason?.name === 'AbortError') continue
      failedSources.push({ id: source.id, labelKey: source.labelKey })
      continue
    }
    const rawItems = Array.isArray(result.value?.items) ? result.value.items : []
    if (result.value?.truncated || rawItems.length > capPerSource) {
      truncated = true
    }
    const limited = rawItems.slice(0, capPerSource)
    for (const ext of limited) {
      const mapped = mapExternalItemToCalendarItem(ext, source.labelKey)
      if (mapped) items.push(mapped)
    }
  }

  return { items, truncated, failedSources }
}

/**
 * Resolves the Join URL for a calendar item, preferring first-class `meetingUrl`
 * (validated with `isAllowedMeetingUrl`) before falling back to a URL in `location`.
 */
export function resolveCalendarJoinUrl(item: {
  meetingUrl?: string | null
  location?: string | null
}): string | null {
  const meetingUrl = item.meetingUrl?.trim() ?? ''
  if (meetingUrl && isAllowedMeetingUrl(meetingUrl)) {
    return meetingUrl
  }
  const location = item.location?.trim() ?? ''
  if (!location) return null
  if (/^https?:\/\//i.test(location)) {
    return isAllowedMeetingUrl(location) ? location : null
  }
  if (/^www\./i.test(location)) {
    const candidate = `https://${location}`
    return isAllowedMeetingUrl(candidate) ? candidate : null
  }
  return null
}

export type RenderableMeetingEntryPoint = {
  type: 'video' | 'phone' | 'sip' | 'more'
  uri: string
  label?: string
  pin?: string
  regionCode?: string
  isSafeLink: boolean
}

/**
 * Defence-in-depth render-time URI validation for `meetingDetails.entryPoints`.
 * Entries failing `isAllowedMeetingEntryPointUri` are returned with `isSafeLink: false`
 * so UI components render them as plain text, never as anchors.
 */
export function resolveRenderableMeetingEntryPoints(
  details: CustomerInteractionMeetingDetails | null | undefined,
): RenderableMeetingEntryPoint[] {
  if (!details || !Array.isArray(details.entryPoints)) return []
  return details.entryPoints.map((entry) => ({
    ...entry,
    isSafeLink: isAllowedMeetingEntryPointUri(entry.type, entry.uri),
  }))
}
