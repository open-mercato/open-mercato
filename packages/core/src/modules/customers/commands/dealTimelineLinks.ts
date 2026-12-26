import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { E } from '#generated/entities.ids.generated'
import { CustomerActivity, CustomerComment, type CustomerDeal } from '../data/entities'
import type { QueryIndexEventEntry } from './shared'

type DealScope = Pick<CustomerDeal, 'id' | 'tenantId' | 'organizationId'>
type TimelineLink = { id: string; updatedAt: string }
export type DealTimelineLinks = { comments: TimelineLink[]; activities: TimelineLink[] }

function snapshot({ id, updatedAt }: CustomerActivity | CustomerComment): TimelineLink {
  return { id, updatedAt: updatedAt.toISOString() }
}

export async function loadDealTimelineLinks(em: EntityManager, deal: DealScope): Promise<DealTimelineLinks> {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const filter = { ...scope, deal: deal.id }
  const options = {
    fields: ['id', 'updatedAt'],
    orderBy: { id: 'asc' as const },
    ...(em.isInTransaction?.() ? { lockMode: LockMode.PESSIMISTIC_WRITE as const } : {}),
  }
  const comments = await findWithDecryption(em, CustomerComment, { ...filter, deletedAt: null }, options, scope)
  const activities = await findWithDecryption(em, CustomerActivity, filter, options, scope)
  return { comments: comments.map(snapshot), activities: activities.map(snapshot) }
}

export function timelineLinkIndexEntries(deal: DealScope, links: DealTimelineLinks): QueryIndexEventEntry[] {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  return [
    ...links.comments.map(({ id }) => ({ ...scope, entityType: E.customers.customer_comment, recordId: id })),
    ...links.activities.map(({ id }) => ({ ...scope, entityType: E.customers.customer_activity, recordId: id })),
  ]
}

export async function restoreDealTimelineLinks(
  em: EntityManager,
  deal: CustomerDeal,
  links: DealTimelineLinks,
): Promise<QueryIndexEventEntry[]> {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const options = {
    fields: ['id', 'updatedAt', 'deal'],
    orderBy: { id: 'asc' as const },
    lockMode: LockMode.PESSIMISTIC_WRITE as const,
    refresh: true,
  }
  const detached = (entries: TimelineLink[]) => ({ ...scope, deal: null, id: { $in: entries.map(({ id }) => id) } })
  const comments = links.comments.length
    ? await findWithDecryption(em, CustomerComment, { ...detached(links.comments), deletedAt: null }, options, scope)
    : []
  const activities = links.activities.length
    ? await findWithDecryption(em, CustomerActivity, detached(links.activities), options, scope)
    : []

  function reattach(rows: Array<CustomerComment | CustomerActivity>, versions: TimelineLink[]) {
    const original = new Map(versions.map(({ id, updatedAt }) => [id, updatedAt]))
    const restored: TimelineLink[] = []
    for (const row of rows) {
      if (row.deal != null || original.get(row.id) !== row.updatedAt.toISOString()) continue
      row.deal = deal
      restored.push(snapshot(row))
    }
    return restored
  }

  return timelineLinkIndexEntries(deal, {
    comments: reattach(comments, links.comments),
    activities: reattach(activities, links.activities),
  })
}
