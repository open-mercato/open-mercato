import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode } from '@mikro-orm/core'
import type { registerDeletedTranslationHooks } from '@open-mercato/core/helpers/localization/deletedTranslations'
import { EntityTranslation } from '../data/entities'

export const deletedTranslationHooks: Parameters<typeof registerDeletedTranslationHooks>[0] = {
  async capture(em, scope, owners) {
    if (!owners.length) return []
    if (!em.isInTransaction()) throw new Error('[internal] Translation deletion must share the owner transaction')
    const rows = await findWithDecryption<EntityTranslation>(em, EntityTranslation, { ...scope, $or: owners }, {
      lockMode: LockMode.PESSIMISTIC_WRITE,
      refresh: true,
      orderBy: { id: 'asc' },
    }, scope)
    if (rows.length) await em.nativeDelete(EntityTranslation, { ...scope, id: { $in: rows.map(({ id }) => id) } })
    return rows.map(({ id, entityType, entityId, translations, createdAt }) => ({
      id, entityType, entityId, translations, createdAt: createdAt.toISOString(),
    }))
  },

  async restore(em, scope, rows) {
    if (!rows.length) return
    // Either the original ID or its scoped owner may now belong to a replacement.
    await em.execute(
      `insert into entity_translations
        (id, entity_type, entity_id, tenant_id, organization_id, translations, created_at, updated_at)
       select id, "entityType", "entityId", ?::uuid, ?::uuid, translations, "createdAt", now()
       from jsonb_to_recordset(?::jsonb) as saved
         (id uuid, "entityType" text, "entityId" text, translations jsonb, "createdAt" timestamptz)
       on conflict do nothing`,
      [scope.tenantId, scope.organizationId, JSON.stringify(rows)],
    )
  },
}
