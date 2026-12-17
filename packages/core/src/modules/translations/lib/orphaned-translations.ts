import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslationOwnerMetadata } from './registered-fields'

export type TranslationCleanupScope = {
  entityType: string
  recordId: string
  tenantId: string | null
  organizationId: string | null
}

type CleanupDatabase = Record<string, Record<string, unknown>>

function selectOwner(db: Kysely<CleanupDatabase>, em: EntityManager, scope: TranslationCleanupScope) {
  const { entityType, recordId, tenantId, organizationId } = scope
  if (entityType === 'entities:custom_field_def' && recordId.includes(':')) {
    const separator = recordId.lastIndexOf(':')
    return db.selectFrom('custom_field_defs')
      .select('key')
      .where('entity_id', '=', recordId.slice(0, separator))
      .where('key', '=', recordId.slice(separator + 1))
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${organizationId}`)
  }

  if (!isOrmBackedSystemEntityId(em, entityType)) {
    return db.selectFrom('custom_entities_storage')
      .select('entity_id')
      .where('entity_type', '=', entityType)
      .where('entity_id', '=', recordId)
      .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${organizationId}`)
  }

  const owner = resolveTranslationOwnerMetadata(em, entityType)
  if (!owner) throw new Error('[internal] Translation cleanup could not resolve the owner table')
  const { source, metadata } = owner
  const primaryKey = metadata.primaryKeys.length === 1 ? metadata.properties[metadata.primaryKeys[0]] : undefined
  if (primaryKey?.fieldNames.length !== 1) return null

  const idColumn = primaryKey.fieldNames[0]
  let query = db.selectFrom(source.table).select(idColumn).where(idColumn, '=', recordId)
  if (source.tenantColumn) {
    query = query.where(sql<boolean>`${sql.ref(source.tenantColumn)} is not distinct from ${tenantId}`)
  }
  if (source.organizationColumn) {
    query = query.where(sql<boolean>`${sql.ref(source.organizationColumn)} is not distinct from ${organizationId}`)
  }
  return query
}

export async function purgeOrphanedTranslations(em: EntityManager, scope: TranslationCleanupScope): Promise<void> {
  const { entityType, recordId, tenantId, organizationId } = scope
  const db = em.getKysely<CleanupDatabase>()
  const owner = selectOwner(db, em, scope)
  const purge = db.deleteFrom('entity_translations')
    .where('entity_type', '=', entityType)
    .where('entity_id', '=', recordId)
    .where(sql<boolean>`tenant_id is not distinct from ${tenantId}`)
    .where(sql<boolean>`organization_id is not distinct from ${organizationId}`)

  // A soft-deleted owner still exists, including if undo ran before a delayed cleanup.
  await (owner ? purge.where(({ not, exists }) => not(exists(owner))) : purge).execute()
}
