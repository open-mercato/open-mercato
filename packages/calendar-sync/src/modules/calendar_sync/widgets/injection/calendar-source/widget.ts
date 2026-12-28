import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'

type ExternalEventListResponse = {
  items?: Array<{
    key: string
    sourceId: string
    id: string
    startsAt: string
    endsAt: string
    allDay: boolean
    timezone?: string | null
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
  }>
  nextCursor?: string | null
  truncated?: boolean
}

const MAX_ITEMS = 500

const widget: InjectionWidgetModule & {
  source: {
    id: string
    labelKey: string
    fetchItems: (
      range: { from: Date; to: Date },
      ctx: { signal: AbortSignal },
    ) => Promise<{ items: NonNullable<ExternalEventListResponse['items']>; truncated: boolean }>
  }
} = {
  metadata: {
    id: 'calendar_sync.injection.calendar-source',
    title: 'Synced external calendar source',
    features: ['calendar_sync.view'],
  },
  Widget: () => null,
  source: {
    id: 'calendar_sync',
    labelKey: 'calendar_sync.connections.pageTitle',
    async fetchItems(range, ctx) {
      const collected: NonNullable<ExternalEventListResponse['items']> = []
      let cursor: string | null = null
      let truncated = false

      while (collected.length < MAX_ITEMS) {
        if (ctx.signal.aborted) break
        const remaining = Math.min(100, MAX_ITEMS - collected.length)
        const qs = new URLSearchParams({
          from: range.from.toISOString(),
          to: range.to.toISOString(),
          limit: String(remaining),
        })
        if (cursor) qs.set('cursor', cursor)
        const res = await apiCall<ExternalEventListResponse>(
          `/api/calendar_sync/events?${qs.toString()}`,
          { signal: ctx.signal },
        )
        if (!res.ok || !res.result) {
          throw new Error('[internal] calendar_sync.events.load_failed')
        }
        const batch = Array.isArray(res.result.items) ? res.result.items : []
        collected.push(...batch)
        if (!res.result.nextCursor || batch.length === 0) {
          truncated = Boolean(res.result.truncated)
          break
        }
        cursor = res.result.nextCursor
        if (collected.length >= MAX_ITEMS) {
          truncated = true
          break
        }
      }

      return { items: collected.slice(0, MAX_ITEMS), truncated }
    },
  },
}

export default widget
