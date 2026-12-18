import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { invalidateCoverageForPurgedRecords } from './coverage'
import { deleteSearchTokensForRecord } from './search-tokens'

const purgeScopeSchema = z.object({
  entityType: z.string().min(1),
  recordIds: z.array(z.string().min(1)),
  tenantId: z.uuid().nullable(),
  organizationId: z.uuid().nullable(),
})

type ProjectionDatabase = {
  entity_indexes: {
    entity_type: string
    entity_id: string
    tenant_id: string | null
    organization_id: string | null
  }
}

type PurgeExecutor = ReturnType<EntityManager['getKysely']>

export type PurgeIndexedRecordsOptions = Omit<z.input<typeof purgeScopeSchema>, 'recordIds'> & {
  recordIds: readonly string[]
  trx?: PurgeExecutor
}

export async function purgeIndexedRecords(em: EntityManager, options: PurgeIndexedRecordsOptions): Promise<void> {
  const { recordIds, ...scope } = purgeScopeSchema.parse(options)
  const ids = [...new Set(recordIds)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  if (!ids.length) return

  const db = options.trx ?? em.getKysely()
  const purge = async (trx: PurgeExecutor): Promise<void> => {
    await (trx as Kysely<ProjectionDatabase>)
      .deleteFrom('entity_indexes')
      .where('entity_type', '=', scope.entityType)
      .where(sql<boolean>`entity_id = any(${ids}::text[])`)
      .where(sql<boolean>`tenant_id is not distinct from ${scope.tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${scope.organizationId}`)
      .execute()

    for (const recordId of ids) {
      await deleteSearchTokensForRecord(trx, { ...scope, recordId }, { trx })
    }
    await invalidateCoverageForPurgedRecords(trx, scope)
  }

  if (db.isTransaction) await purge(db)
  else await db.transaction().execute(purge)
}
