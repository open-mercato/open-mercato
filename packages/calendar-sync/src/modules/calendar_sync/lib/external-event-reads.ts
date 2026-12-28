import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CalendarExternalEvent, type CalendarEventLink } from '../data/entities'

function externalEventQuery(link: CalendarEventLink) {
  const scope = { tenantId: link.tenantId, organizationId: link.organizationId }
  return [CalendarExternalEvent, { ...scope, link: link.id, deletedAt: null }, undefined, scope] as const
}

export function findOneExternalEventForLink(em: EntityManager, link: CalendarEventLink) {
  return findOneWithDecryption(em, ...externalEventQuery(link))
}

export function findExternalEventsForLink(em: EntityManager, link: CalendarEventLink) {
  return findWithDecryption(em, ...externalEventQuery(link))
}
