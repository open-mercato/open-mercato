import type { TranslationSearchSource } from '@open-mercato/shared/lib/localization/overlay-plugin'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { applyLocalizedContent } from '@open-mercato/shared/lib/localization/resolver'
import { getTranslatableFields } from '@open-mercato/shared/lib/localization/translatable-fields'
import { batchLoadTranslations } from './batch'
import { getRegisteredTextFields, resolveTranslationOwnerMetadata } from './registered-fields'

function overlayFields(em: EntityManager, entityType: string) {
  const isSystemEntity = isOrmBackedSystemEntityId(em, entityType)
  const owner = isSystemEntity ? resolveTranslationOwnerMetadata(em, entityType) : null
  if (isSystemEntity && !owner) return new Set<string>()
  return getRegisteredTextFields(entityType, owner?.metadata)
}

export const translationSearchSource: TranslationSearchSource = ({
  entityType, field, locale, tenantId, organizationIds, container,
}) => {
  if (!organizationIds.length || !getTranslatableFields(entityType)?.includes(field)
    || !overlayFields(container.resolve<EntityManager>('em'), entityType).has(field)) {
    return { sql: 'select null::text as entity_id, null::uuid as organization_id, null::text as translated where false', params: [] }
  }
  return {
    sql: `select entity_id, organization_id, content #>> '{}' as translated
          from (
            select entity_id, organization_id, jsonb_extract_path(translations, ?, ?) as content
            from entity_translations
            where entity_type = ? and tenant_id = ? and organization_id = any(array[?]::uuid[])
          ) as scoped_translations
          where jsonb_typeof(content) = 'string'`,
    params: [locale, field, entityType, tenantId, organizationIds],
  }
}

export async function applyTranslationOverlays(
  items: Record<string, unknown>[],
  options: {
    entityType: string
    locale: string
    tenantId?: string | null
    organizationId?: string | null
    container: AwilixContainer
  },
): Promise<Record<string, unknown>[]> {
  if (!items.length || !getTranslatableFields(options.entityType)?.length) return items
  const em = options.container.resolve<EntityManager>('em')
  const fields = overlayFields(em, options.entityType)
  if (!fields.size) return items
  const db = em.getKysely()
  const entityIds = items.map((item) => String(item.id)).filter(Boolean)
  const translationsMap = await batchLoadTranslations(db, options.entityType, entityIds, {
    tenantId: options.tenantId,
    organizationId: options.organizationId,
  })

  return items.map((item) => {
    const entityId = String(item.id)
    const translations = translationsMap.get(entityId)
    return applyLocalizedContent(item, translations, options.locale, options.entityType, fields)
  })
}
