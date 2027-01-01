import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SyncExternalIdMapping } from '../../integrations/data/entities'

type MappingScope = {
  organizationId: string
  tenantId: string
}

export function createExternalIdMappingService(em: EntityManager) {
  return {
    async lookupLocalId(
      integrationId: string,
      entityType: string,
      externalId: string,
      scope: MappingScope,
      readEm: EntityManager = em,
    ): Promise<string | null> {
      const row = await findOneWithDecryption(
        readEm,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        externalId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        { disableIdentityMap: true },
        scope,
      )
      return row?.internalEntityId ?? null
    },

    async lookupExternalId(integrationId: string, entityType: string, localId: string, scope: MappingScope): Promise<string | null> {
      const row = await findOneWithDecryption(
        em,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: localId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        undefined,
        scope,
      )
      return row?.externalId ?? null
    },

    async storeExternalIdMapping(
      integrationId: string,
      entityType: string,
      localId: string,
      externalId: string,
      scope: MappingScope,
      writeEm: EntityManager = em,
    ): Promise<SyncExternalIdMapping> {
      const existingByLocalId = await findOneWithDecryption(
        writeEm,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: localId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        undefined,
        scope,
      )

      const existingByExternalId = await findOneWithDecryption(
        writeEm,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        externalId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        undefined,
        scope,
      )

      const existing = existingByExternalId ?? existingByLocalId

      if (existing) {
        const now = new Date()
        existing.internalEntityId = localId
        existing.externalId = externalId
        existing.syncStatus = 'synced'
        existing.lastSyncedAt = now
        existing.deletedAt = null
        if (
          existingByExternalId &&
          existingByLocalId &&
          existingByExternalId.id !== existingByLocalId.id
        ) {
          const duplicate = existing.id === existingByExternalId.id
            ? existingByLocalId
            : existingByExternalId
          duplicate.deletedAt = now
        }
        await writeEm.flush()
        return existing
      }

      const created = writeEm.create(SyncExternalIdMapping, {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: localId,
        externalId,
        syncStatus: 'synced',
        lastSyncedAt: new Date(),
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })

      await writeEm.persist(created).flush()
      return created
    },

    async deleteExternalIdMapping(
      integrationId: string,
      entityType: string,
      localId: string,
      scope: MappingScope,
    ): Promise<boolean> {
      const row = await findOneWithDecryption(
        em,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: localId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        undefined,
        scope,
      )
      if (!row) return false
      row.deletedAt = new Date()
      await em.flush()
      return true
    },

    async deleteExternalIdMappings(
      integrationId: string,
      entityType: string,
      localIds: string[],
      scope: MappingScope,
    ): Promise<number> {
      const uniqueLocalIds = Array.from(new Set(localIds))
      if (uniqueLocalIds.length === 0) return 0
      const rows = await findWithDecryption(
        em,
        SyncExternalIdMapping,
        {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: { $in: uniqueLocalIds },
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
        },
        undefined,
        scope,
      )
      if (rows.length === 0) return 0
      const now = new Date()
      for (const row of rows) {
        row.deletedAt = now
      }
      await em.flush()
      return rows.length
    },
  }
}

export async function pruneScopedIdMappings(
  tx: EntityManager,
  integrationId: string,
  entityType: string,
  scope: MappingScope,
) {
  return tx.nativeDelete(SyncExternalIdMapping, {
    integrationId,
    internalEntityType: entityType,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
}

export type ExternalIdMappingService = ReturnType<typeof createExternalIdMappingService>
