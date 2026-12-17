import type { EntityManager } from '@mikro-orm/postgresql'
import type { Kysely } from 'kysely'
import { findEntityIdsBySearchTokensCompat, type SearchTokenDatabase } from '@open-mercato/shared/lib/search/tokenLookup'
import type { SearchTokenKeyDeps } from '@open-mercato/shared/lib/search/tokenKey'

function getDb(em: EntityManager): Kysely<SearchTokenDatabase> {
  return em.getKysely<SearchTokenDatabase>()
}

export async function findMessageIdsBySearchTokens({
  em,
  query,
  tenantId,
  organizationId,
  fields = ['subject', 'body', 'external_name'],
  keyDeps,
}: {
  em: EntityManager
  query: string
  tenantId: string | null
  organizationId: string | null
  fields?: string[]
  keyDeps?: SearchTokenKeyDeps
}): Promise<string[] | null> {
  return findEntityIdsBySearchTokensCompat({
    db: getDb(em),
    entityType: 'messages:message',
    query,
    fields,
    scope: { tenantId, organizationId },
    keyDeps,
  })
}
