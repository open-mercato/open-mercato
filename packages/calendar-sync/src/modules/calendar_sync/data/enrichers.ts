import { sanitizeExternalHttpUrl } from '../lib/external-url'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { EnricherContext, ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import { CalendarEventLink } from './entities'

type InteractionRecord = Record<string, unknown> & { id: string }

export type CalendarSyncInteractionEnrichment = {
  linked: boolean
  providerKey: string | null
  htmlLink: string | null
  origin: 'provider' | 'crm' | null
  isOrganizer: boolean
  conferencePending: boolean
  sharedWith: number
}

const interactionCalendarLinkEnricher: ResponseEnricher<
  InteractionRecord,
  { _calendarSync?: CalendarSyncInteractionEnrichment }
> = {
  id: 'calendar_sync.interaction-link',
  targetEntity: 'customers.interaction',
  priority: 10,
  features: ['calendar_sync.view'],
  cacheableOnListHit: false,
  async enrichOne(record, context: EnricherContext) {
    const [enriched] = await this.enrichMany!([record], context)
    return enriched
  },
  async enrichMany(records, context: EnricherContext) {
    if (!records.length || !context.tenantId || !context.organizationId) {
      return records
    }
    const ids = records
      .map((r) => (typeof r.id === 'string' ? r.id : null))
      .filter((id): id is string => Boolean(id))
    if (ids.length === 0) return records

    const em = (context.em as EntityManager).fork()
    const links = await em.find(CalendarEventLink, {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      interactionId: { $in: ids },
      placement: 'interaction',
      state: { $nin: ['unlinked', 'deleting'] },
      deletedAt: null,
    }, { populate: ['connection'] })

    const byInteraction = new Map<string, CalendarEventLink[]>()
    for (const link of links) {
      if (!link.interactionId) continue
      const list = byInteraction.get(link.interactionId) ?? []
      list.push(link)
      byInteraction.set(link.interactionId, list)
    }

    return records.map((record) => {
      const group = byInteraction.get(record.id) ?? []
      if (group.length === 0) {
        return {
          ...record,
          _calendarSync: {
            linked: false,
            providerKey: null,
            htmlLink: null,
            origin: null,
            isOrganizer: false,
            conferencePending: false,
            sharedWith: 0,
          },
        }
      }
      const own = group.filter((link) => context.userId && link.connection.userId === context.userId)
      const primary = own.find((link) => link.isPrimary) ?? own[0]
      return {
        ...record,
        _calendarSync: {
          linked: true,
          providerKey: primary?.providerKey ?? null,
          htmlLink: sanitizeExternalHttpUrl(primary?.htmlLink),
          origin: primary?.origin ?? null,
          isOrganizer: primary?.isOrganizer ?? false,
          conferencePending: primary?.conferencePending ?? false,
          sharedWith: Math.max(0, group.length - 1),
        },
      }
    })
  },
}

export const enrichers: ResponseEnricher[] = [interactionCalendarLinkEnricher]

export default enrichers
