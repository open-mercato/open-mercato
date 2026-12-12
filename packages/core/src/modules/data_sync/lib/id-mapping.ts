import { lockEntityReferences, lockLiveEntityReferences, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { CUSTOMER_MAPPING_TYPES } from '../../integrations/lib/customer-merge-participant'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SyncExternalIdMapping } from '../../integrations/data/entities'

type MappingScope = {
  organizationId: string
  tenantId: string
}

async function lockMappingCustomers(em: EntityManager, entityType: string, ids: string[], scope: MappingScope): Promise<void> {
  if (!CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType)) return
  const missing = await lockLiveEntityReferences(em, ids.map((recordId) => ({
    ...scope, entityId: 'customers:customer_entity', recordId,
  })), scopedLiveRecordCheck('customer_entities'))
  if (missing.length > 0) throw new CrudHttpError(409, { code: 'customer_reference_changed' })
}

async function lockMappingReferences(em: EntityManager, entityType: string, ids: string[], scope: MappingScope): Promise<void> {
  if (!CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType)) return
  await lockEntityReferences(em, ids.map((recordId) => ({ ...scope, entityId: 'customers:customer_entity', recordId })))
}

export function createExternalIdMappingService(em: EntityManager) {
  return {
    async lookupLocalId(integrationId: string, entityType: string, externalId: string, scope: MappingScope): Promise<string | null> {
      const row = await findOneWithDecryption(
        em,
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
    ): Promise<SyncExternalIdMapping> {
      if (CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType) && !em.isInTransaction()) {
        return em.transactional((transactionEm) => createExternalIdMappingService(transactionEm).storeExternalIdMapping(integrationId, entityType, localId, externalId, scope))
      }
      const existingByLocalId = await findOneWithDecryption(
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

      const existingByExternalId = await findOneWithDecryption(
        em,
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

      const existingRows = [existingByLocalId, existingByExternalId].filter((row): row is SyncExternalIdMapping => row !== null)
      const previousOwners = new Map(existingRows.map((row) => [row.id, row.internalEntityId]))
      await lockMappingCustomers(em, entityType, [localId, ...previousOwners.values()], scope)
      for (const row of CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType) ? existingRows : []) {
        await em.refresh(row)
        if (row.internalEntityId !== previousOwners.get(row.id)) {
          throw new CrudHttpError(409, { code: 'customer_reference_changed' })
        }
      }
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
        await em.flush()
        return existing
      }

      const created = em.create(SyncExternalIdMapping, {
        integrationId,
        internalEntityType: entityType,
        internalEntityId: localId,
        externalId,
        syncStatus: 'synced',
        lastSyncedAt: new Date(),
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      })

      await em.persist(created).flush()
      return created
    },

    async deleteExternalIdMapping(
      integrationId: string,
      entityType: string,
      localId: string,
      scope: MappingScope,
    ): Promise<boolean> {
      if (CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType) && !em.isInTransaction()) {
        return em.transactional((transactionEm) => createExternalIdMappingService(transactionEm).deleteExternalIdMapping(integrationId, entityType, localId, scope))
      }
      await lockMappingReferences(em, entityType, [localId], scope)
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
      if (CUSTOMER_MAPPING_TYPES.some((candidate) => candidate === entityType) && !em.isInTransaction()) {
        return em.transactional((transactionEm) => createExternalIdMappingService(transactionEm).deleteExternalIdMappings(integrationId, entityType, uniqueLocalIds, scope))
      }
      await lockMappingReferences(em, entityType, uniqueLocalIds, scope)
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

export type ExternalIdMappingService = ReturnType<typeof createExternalIdMappingService>
