import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ENCRYPTION_HASH_FIELD_NOT_ALLOWED_ERROR_CODE,
  ENCRYPTION_SETTINGS_LOCKED_ERROR_CODE,
  findDisallowedHashRules,
  getDeclaredHashRules,
  isEncryptionSettingsLocked,
} from '@open-mercato/shared/lib/encryption/mapSettings'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { ModuleEncryptionFieldRule } from '@open-mercato/shared/modules/encryption'
import { getDefaultEncryptionMaps } from '@open-mercato/shared/modules/registry'
import { EncryptionMap } from '../data/entities'
import { resolveCanonicalEncryptionMap, type CanonicalEncryptionMap } from './encryption-maps'

export type EncryptionMapSettingsScope = {
  entityId: string
  tenantId: string | null
  organizationId: string | null
}

/** The map stored for exactly this scope, without the tenant-wide or global fallback. */
export async function findStoredEncryptionMap(
  em: EntityManager,
  { entityId, tenantId, organizationId }: EncryptionMapSettingsScope,
): Promise<CanonicalEncryptionMap | null> {
  const records = await em.getRepository(EncryptionMap).find(
    { entityId, tenantId, organizationId, deletedAt: null },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
  )
  return resolveCanonicalEncryptionMap(records)
}

async function findEffectiveEncryptionMap(
  em: EntityManager,
  { entityId, tenantId, organizationId }: EncryptionMapSettingsScope,
): Promise<CanonicalEncryptionMap | null> {
  return (organizationId ? await findStoredEncryptionMap(em, { entityId, tenantId, organizationId }) : null)
    ?? (tenantId ? await findStoredEncryptionMap(em, { entityId, tenantId, organizationId: null }) : null)
    ?? findStoredEncryptionMap(em, { entityId, tenantId: null, organizationId: null })
}

/** The `field` → `hashField` pairs an administrator may choose for `entityId`. */
export function getSelectableHashRules(entityId: string): Array<{ field: string; hashField: string }> {
  return getDeclaredHashRules(entityId, getDefaultEncryptionMaps(tryGetModules() ?? []))
}

/** Refuses a user-driven change to an entity whose settings follow its module's declaration only. */
export async function assertEncryptionSettingsEditable(entityId: string): Promise<void> {
  if (!isEncryptionSettingsLocked(entityId)) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate(
      'entities.encryption.errors.settingsLocked',
      'Encryption settings of this entity are managed by the system and cannot be changed.',
    ),
    code: ENCRYPTION_SETTINGS_LOCKED_ERROR_CODE,
  })
}

/**
 * Refuses hash columns the owning module does not declare for exactly that field. A rule that the
 * scope already applies is kept, so a map stored before this check can still be saved; it cannot be
 * moved to another field or column, nor switched back on once the map is inactive.
 */
export async function assertHashFieldsAllowed(
  em: EntityManager,
  input: EncryptionMapSettingsScope & { fields: readonly ModuleEncryptionFieldRule[]; isActive: boolean },
): Promise<void> {
  const undeclared = findDisallowedHashRules(input.fields, getSelectableHashRules(input.entityId))
  if (!undeclared.length) return
  const stored = await findEffectiveEncryptionMap(em, input)
  const keepsStoredRules = stored !== null && (stored.isActive || !input.isActive)
  const refused = keepsStoredRules ? findDisallowedHashRules(undeclared, stored.fieldsJson) : undeclared
  if (!refused.length) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate(
      'entities.encryption.errors.hashFieldNotAllowed',
      'A hash field can only be a column that the module defines for that field.',
    ),
    code: ENCRYPTION_HASH_FIELD_NOT_ALLOWED_ERROR_CODE,
    fields: refused.map(({ field }) => field),
  })
}
