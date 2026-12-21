import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity } from '../data/entities'
import { findPeopleByAddresses, normalizeAddresses, type MatchedPerson } from './findPeopleByAddresses'

export type PersonEmailMatchScope = {
  tenantId: string
  organizationId: string
}

export type MatchedPersonWithName = MatchedPerson & {
  displayName: string | null
}

export interface CustomerPersonEmailMatcher {
  matchPeopleByEmails(
    emails: string[],
    scope: PersonEmailMatchScope,
  ): Promise<MatchedPersonWithName[]>
  getPrimaryEmails(
    personIds: string[],
    scope: PersonEmailMatchScope,
  ): Promise<Map<string, string | null>>
}

export function createCustomerPersonEmailMatcher(em: EntityManager): CustomerPersonEmailMatcher {
  return {
    async matchPeopleByEmails(emails, scope) {
      const normalized = normalizeAddresses(emails)
      if (!normalized.length || !scope.organizationId || !scope.tenantId) return []
      const matched = await findPeopleByAddresses(em, normalized, scope.tenantId, scope.organizationId)
      if (matched.length === 0) return []
      const ids = Array.from(new Set(matched.map((entry) => entry.id)))
      const entities = await findWithDecryption(
        em,
        CustomerEntity,
        {
          id: { $in: ids },
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          kind: 'person',
          deletedAt: null,
        },
        { fields: ['id', 'displayName'] },
        scope,
      )
      const displayNameById = new Map<string, string | null>(
        entities.map((entity) => [entity.id, entity.displayName ?? null]),
      )
      return matched.map((entry) => ({
        ...entry,
        displayName: displayNameById.get(entry.id) ?? null,
      }))
    },

    async getPrimaryEmails(personIds, scope) {
      const uniqueIds = Array.from(new Set(personIds.filter((id) => typeof id === 'string' && id.trim().length > 0)))
      const result = new Map<string, string | null>()
      if (!uniqueIds.length || !scope.organizationId || !scope.tenantId) return result
      const entities = await findWithDecryption(
        em,
        CustomerEntity,
        {
          id: { $in: uniqueIds },
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          kind: 'person',
          deletedAt: null,
        },
        { fields: ['id', 'primaryEmail'] },
        scope,
      )
      for (const entity of entities) {
        const raw = typeof entity.primaryEmail === 'string' ? entity.primaryEmail.trim().toLowerCase() : null
        result.set(entity.id, raw && raw.length > 0 ? raw : null)
      }
      return result
    },
  }
}
