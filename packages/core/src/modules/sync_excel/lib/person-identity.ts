import type { EventSubscriber } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { acquireAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerEntity } from '../../customers/data/entities'
import type { TenantScope } from '../../data_sync/lib/adapter'
import type { ExternalIdMappingService } from '../../data_sync/lib/id-mapping'
import { uploadRowMappingType } from './upload-storage'

export async function personExists(em: EntityManager, personId: string, scope: TenantScope): Promise<boolean> {
  const matches = await em.count(CustomerEntity, {
    id: personId,
    kind: 'person',
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  return matches > 0
}

const pendingMappings = new WeakMap<object, (person: CustomerEntity) => Promise<void>>()

const identitySubscriber: EventSubscriber<CustomerEntity> = {
  getSubscribedEntities: () => [CustomerEntity],
  async afterCreate({ em, entity }) {
    const transaction = em.getTransactionContext()
    const persist = transaction && pendingMappings.get(transaction)
    if (!persist || entity.kind !== 'person') return
    pendingMappings.delete(transaction)
    await persist(entity)
  },
  beforeTransactionCommit({ transaction }) {
    if (transaction && pendingMappings.delete(transaction)) {
      throw new Error('[internal] Expected the imported person to be created in this transaction')
    }
  },
  afterTransactionRollback({ transaction }) {
    if (transaction) pendingMappings.delete(transaction)
  },
}

export class ConcurrentPersonCreated extends Error {
  constructor(readonly personId: string) {
    super('[internal] Another delivery created this person')
  }
}

export function preparePersonIdentity(
  service: ExternalIdMappingService,
  source: string | { uploadId: string; rowNumber: number },
  scope: TenantScope,
  email?: string | null,
) {
  const entityType = typeof source === 'string' ? 'customers.person' : uploadRowMappingType(source.uploadId)
  const externalId = typeof source === 'string' ? source : `${source.uploadId}:${source.rowNumber}`
  let recordedId: string | null = null
  return {
    isRecorded: (personId: string) => recordedId === personId,
    async beforeTransactionalWrite(tx: EntityManager) {
      const transaction = tx.getTransactionContext()
      if (!transaction) throw new Error('[internal] Imported person creation requires a transaction')
      await acquireAdvisoryXactLock(tx, `sync_excel:person:${JSON.stringify([scope.tenantId.toLowerCase(), scope.organizationId.toLowerCase(), externalId])}`)
      const mapped = await service.lookupLocalId('sync_excel', entityType, externalId, scope, tx)
      const existing = mapped && await findOneWithDecryption(tx, CustomerEntity, {
        id: mapped,
        kind: 'person',
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      }, { disableIdentityMap: true }, scope)
      if (existing) {
        if (email && existing.primaryEmail?.trim().toLowerCase() === email) {
          throw new ConcurrentPersonCreated(existing.id)
        }
        const { translate } = await resolveTranslations()
        throw new Error(translate('sync_excel.import.errors.concurrentIdentity', 'Another import already created a person with this source record ID. Retry the row to use the saved mapping.'))
      }
      tx.getEventManager().registerSubscriber(identitySubscriber)
      pendingMappings.set(transaction, async (person) => {
        if (person.tenantId !== scope.tenantId || person.organizationId !== scope.organizationId) {
          throw new Error('[internal] Imported person scope changed')
        }
        const mappingEm = tx.fork({ keepTransactionContext: true })
        await service.storeExternalIdMapping('sync_excel', entityType, person.id, externalId, scope, mappingEm)
        recordedId = person.id
      })
    },
  }
}
