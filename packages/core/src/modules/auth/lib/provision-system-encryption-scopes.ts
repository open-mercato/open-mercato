import type { EntityManager } from '@mikro-orm/postgresql'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import type { KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  assertScopeProvisioningBinding,
  claimFirstSystemScopeIssuance,
  pinFreshScopeProvisioningBinding,
} from '@open-mercato/shared/lib/encryption/scopeProvisioning'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export async function provisionSystemEncryptionScopes(
  em: EntityManager,
  kms: KmsService,
  encryption: TenantDataEncryptionService,
  maps: readonly ModuleEncryptionMap[],
  requestedEntityId?: string,
): Promise<void> {
  if (!kms.provisionNewScopeDek) {
    if (requestedEntityId) throw new Error('[internal] The KMS driver does not support authorized scope provisioning.')
    return
  }
  const [inventory] = await em.getConnection().execute<{ has_tenants: boolean }[]>(
    'select exists (select 1 from tenants) as has_tenants',
  )
  const freshInstall = inventory?.has_tenants === false
  const systemMaps = maps.filter((map) => map.keyScope === 'system')
  const entityIds = requestedEntityId
    ? systemMaps.filter((map) => map.entityId === requestedEntityId).map((map) => map.entityId)
    : freshInstall
      ? systemMaps.map((map) => map.entityId)
      : []
  if (requestedEntityId && entityIds.length === 0) {
    throw new Error('[internal] This entity has no installed system-scoped encryption map.')
  }
  const metadata = listEntityMetadata(em)
  for (const entityId of new Set(entityIds)) {
    const matches = metadata.filter((entry) => resolveEntityIdFromMetadata(entry) === entityId)
    const [entity] = matches
    if (matches.length !== 1 || !entity?.tableName || entity.virtual) {
      throw new Error('[internal] Could not verify that the system encryption scope has no persisted rows.')
    }
    const table = entity.schema ? `${entity.schema}.${entity.tableName}` : entity.tableName
    const row = await em.getKysely<Record<string, Record<string, unknown>>>()
      .selectFrom(table)
      .select((expression) => expression.val(true).as('found'))
      .limit(1)
      .executeTakeFirst()
    if (row) {
      throw new Error('[internal] The requested system encryption scope already has data.')
    }
  }
  if (kms.scopeProvisioningIdentity && freshInstall) {
    await pinFreshScopeProvisioningBinding(em, kms.scopeProvisioningIdentity)
  } else if (kms.scopeProvisioningIdentity && requestedEntityId) {
    await assertScopeProvisioningBinding(em, kms.scopeProvisioningIdentity)
  }
  for (const entityId of new Set(entityIds)) {
    const keyId = `system:${entityId}`
    if (await claimFirstSystemScopeIssuance(em, keyId)) {
      await encryption.provisionNewScopeDek(keyId)
    } else {
      const dek = await encryption.requireWriteDek(keyId, { createIfMissing: false })
      if (!dek) throw new Error('[internal] A previous system scope issuance attempt must be recovered before continuing.')
    }
  }
}
