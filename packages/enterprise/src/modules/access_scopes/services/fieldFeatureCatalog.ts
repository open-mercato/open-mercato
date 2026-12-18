import type { EntityManager } from '@mikro-orm/postgresql'
import type { AclFeatureCatalogItem, AclFeatureCatalogProvider } from '@open-mercato/shared/lib/auth/featureCatalog'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { fieldUnlockFeatureId, type FieldUnlock } from '../lib/fieldAccess'
import { compareCodeUnits } from '../lib/resolution'
import { findFieldPolicies, isEligibleField, listEligibleFields } from './fieldPolicies'

type Translate = (key: string, fallback: string, params?: Record<string, string>) => string

type StoredFieldPolicy = { entityId: string; field: string; defaultAccess: string }

export type FieldFeatureCatalogDeps = {
  loadPolicies?: (em: EntityManager, tenantId: string, entityIds: readonly string[]) => Promise<StoredFieldPolicy[]>
  resolveTranslate?: () => Promise<Translate>
}

const TITLE_KEYS: Readonly<Record<FieldUnlock, { key: string; fallback: string }>> = {
  reveal: { key: 'access_scopes.fieldFeatures.reveal', fallback: 'Reveal field {field} of {entity}' },
  edit: { key: 'access_scopes.fieldFeatures.edit', fallback: 'Edit protected field {field} of {entity}' },
}

async function defaultTranslate(): Promise<Translate> {
  const { translate } = await resolveTranslations()
  return (key, fallback, params) => translate(key, fallback, params)
}

/** Unlocking features of the fields that carry a stored policy: `edit` always, `reveal` only for masked or hidden fields. */
export function fieldFeatureCatalogItems(policies: readonly StoredFieldPolicy[], translate: Translate): AclFeatureCatalogItem[] {
  const items = new Map<string, AclFeatureCatalogItem>()
  for (const policy of policies) {
    if (!isEligibleField(policy.entityId, policy.field)) continue
    const unlocks: FieldUnlock[] = policy.defaultAccess === 'read_only' ? ['edit'] : ['reveal', 'edit']
    for (const unlock of unlocks) {
      const id = fieldUnlockFeatureId(policy.entityId, policy.field, unlock)
      const title = TITLE_KEYS[unlock]
      items.set(id, {
        id,
        title: translate(title.key, title.fallback, { field: policy.field, entity: policy.entityId }),
        module: 'access_scopes',
      })
    }
  }
  return [...items.values()].sort((left, right) => compareCodeUnits(left.id, right.id))
}

export function createFieldFeatureCatalogProvider(deps: FieldFeatureCatalogDeps = {}): AclFeatureCatalogProvider {
  const loadPolicies = deps.loadPolicies ?? findFieldPolicies
  const resolveTranslate = deps.resolveTranslate ?? defaultTranslate
  return {
    async listFeatures({ tenantId, container }) {
      if (!tenantId) return []
      const entityIds = Array.from(new Set(listEligibleFields().map((item) => item.entityId))).sort(compareCodeUnits)
      if (entityIds.length === 0) return []
      const em = tryResolve<EntityManager>(container, 'em')
      if (!em) return []
      const policies = await loadPolicies(em.fork(), tenantId, entityIds)
      if (policies.length === 0) return []
      return fieldFeatureCatalogItems(policies, await resolveTranslate())
    },
  }
}

export const fieldFeatureCatalogProvider = createFieldFeatureCatalogProvider()
