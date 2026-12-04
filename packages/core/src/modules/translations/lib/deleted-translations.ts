import { LockMode } from '@mikro-orm/core'
import type { registerDeletedTranslationHooks } from '../../core/lib/deletedTranslations'
import { EntityTranslation } from '../data/entities'

export const deletedTranslationHooks: Parameters<typeof registerDeletedTranslationHooks>[0] = {
  async capture(em, scope, owners) {
    if (!owners.length) return []
    if (!em.isInTransaction()) throw new Error('[internal] Translation deletion must share the owner transaction')
    const rows = await em.find(EntityTranslation, { ...scope, $or: owners }, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
    })
    if (rows.length) await em.nativeDelete(EntityTranslation, { ...scope, id: { $in: rows.map(({ id }) => id) } })
    return rows.map(({ id, entityType, entityId, translations, createdAt }) => ({
      id, entityType, entityId, translations, createdAt: createdAt.toISOString(),
    }))
  },

  async restore(em, scope, rows) {
    for (const row of rows) {
      // A new translation can occupy either the original PK or the unique scoped owner.
      // Keep both kinds of replacement intact, even if one arrives during undo.
      await em.execute(
        `insert into entity_translations
          (id, entity_type, entity_id, tenant_id, organization_id, translations, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?::jsonb, ?, now()) on conflict do nothing`,
        [row.id, row.entityType, row.entityId, scope.tenantId, scope.organizationId,
          JSON.stringify(row.translations), row.createdAt],
      )
    }
  },
}
