import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import {
  getActiveSearchTokenProvider,
  type SearchTokenDbExecutor,
} from '@open-mercato/shared/lib/search/tokenProvider'
import { invalidateCoverageForPurgedRecords } from './coverage'
import { deleteSearchTokensForRecord } from './search-tokens'

const SEARCH_TOKEN_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
    let deleteProjections = (trx as Kysely<ProjectionDatabase>)
      .deleteFrom('entity_indexes')
      .where('entity_type', '=', scope.entityType)
      .where(sql<boolean>`entity_id = any(${ids}::text[])`)
    deleteProjections = scope.tenantId === null
      ? deleteProjections.where('tenant_id', 'is', null)
      : deleteProjections.where('tenant_id', '=', scope.tenantId)
    deleteProjections = scope.organizationId === null
      ? deleteProjections.where('organization_id', 'is', null)
      : deleteProjections.where('organization_id', '=', scope.organizationId)
    await deleteProjections.execute()

    const postgresSupport = getActiveSearchTokenProvider().postgresSupport
    if (postgresSupport && ids.length > 1) {
      const uuidIds = ids.filter((id) => SEARCH_TOKEN_UUID_RE.test(id))
      if (uuidIds.length > 1) {
        await postgresSupport.acquireShadowLocks(trx as SearchTokenDbExecutor, scope.entityType, uuidIds)
      }
    }

    for (const recordId of ids) {
      await deleteSearchTokensForRecord(trx, { ...scope, recordId }, { trx })
    }
    await invalidateCoverageForPurgedRecords(trx, scope)
  }

  if (db.isTransaction) await purge(db)
  else await db.transaction().execute(purge)
}
