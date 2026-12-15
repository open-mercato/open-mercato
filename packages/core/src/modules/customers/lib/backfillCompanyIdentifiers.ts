import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithServiceWritePin } from '@open-mercato/shared/lib/encryption/serviceKeys'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import { emitQueryIndexUpsertEvents } from '../commands/shared'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../data/entities'
import { COMPANY_TAX_ID_MAX_LENGTH } from '../data/validators'
import { hashCompanyIdentifier } from './companyIdentifierLookup'
import { isIdentifierCiphertext, legacyTaxIdentifier } from './companyIdentifierValues'

const BATCH_SIZE = 100
type Scope = Pick<UpgradeActionContext, 'tenantId' | 'organizationId'>

function readableValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || isIdentifierCiphertext(value)) {
    throw new Error('[internal] Company identifier backfill requires readable, non-empty values')
  }
  return value
}

async function reconcileExistingIdentifiers(
  em: EntityManager,
  scope: Scope,
  encryptionService: TenantDataEncryptionService,
  companyIds: string[],
  missing: Map<string, string>,
): Promise<void> {
  const matchingSecondaries = new Set<string>()
  let afterId: string | undefined
  for (;;) {
    const identifiers: CustomerCompanyIdentifier[] = await findWithDecryption(em, CustomerCompanyIdentifier, {
      ...scope,
      companyEntityId: { $in: companyIds },
      deletedAt: null,
      $or: [{ isPrimary: true }, { type: 'generic_tax', country: null }, { valueHash: null }],
      ...(afterId ? { id: { $gt: afterId } } : {}),
    }, {
      fields: ['id', 'tenantId', 'organizationId', 'companyEntityId', 'type', 'country', 'isPrimary', 'value', 'valueHash'],
      orderBy: { id: 'asc' }, limit: BATCH_SIZE, refresh: true,
    }, { ...scope, encryptionService })
    for (const identifier of identifiers) {
      const { id, companyEntityId, isPrimary, type, country } = identifier
      const taxId = missing.get(companyEntityId)
      const value = readableValue(identifier.value)
      if (taxId !== undefined && isPrimary) {
        if (value !== taxId) throw new Error('[internal] The primary company identifier conflicts with the VAT ID')
        missing.delete(companyEntityId)
      } else if (type === 'generic_tax' && country === null && value === taxId) {
        matchingSecondaries.add(companyEntityId)
      }
      if (identifier.valueHash !== null) continue
      const valueHash = hashCompanyIdentifier(value, scope.organizationId)
      if (!valueHash) continue
      const updated = await em.nativeUpdate(CustomerCompanyIdentifier, {
        ...scope, id, companyEntityId, valueHash: null, deletedAt: null,
      }, { valueHash })
      if (updated !== 1) throw new Error('[internal] Company identifier changed during digest backfill')
    }
    if (identifiers.length < BATCH_SIZE) break
    afterId = identifiers[identifiers.length - 1].id
    em.clear()
  }
  for (const companyId of matchingSecondaries) {
    if (missing.has(companyId)) throw new Error('[internal] A secondary company identifier conflicts with the VAT ID')
  }
}

async function backfillBatch(
  em: EntityManager,
  scope: Scope,
  encryptionService: TenantDataEncryptionService,
  companyIds: string[],
): Promise<string[]> {
  const profiles = await findWithDecryption(em, CustomerCompanyProfile, {
    ...scope, entity: { $in: companyIds }, taxId: { $ne: null },
  }, {
    fields: ['id', 'entity', 'tenantId', 'organizationId', 'taxId'], refresh: true,
  }, { ...scope, encryptionService })
  const missing = new Map<string, string>()
  for (const profile of profiles) {
    const taxId = readableValue(profile.taxId)
    if (taxId.length > COMPANY_TAX_ID_MAX_LENGTH) throw new Error('[internal] The company VAT ID exceeds the primary identifier limit')
    missing.set(profile.entity.id, taxId)
  }
  await reconcileExistingIdentifiers(em, scope, encryptionService, companyIds, missing)
  if (!missing.size) return []
  const created = Array.from(missing, ([companyEntityId, taxId]) => em.create(CustomerCompanyIdentifier, {
    ...scope, companyEntityId, ...legacyTaxIdentifier(taxId, scope.organizationId),
  }))
  em.persist(created)
  await em.flush()
  return created.map(({ id }) => id)
}

export async function backfillCompanyIdentifiers({
  em, tenantId, organizationId, container, deferAfterCommit,
}: UpgradeActionContext): Promise<void> {
  if (!tenantId || !organizationId) throw new Error('[internal] Company identifier backfill requires a tenant and organization')
  const scope = { tenantId, organizationId }
  const encryptionService = container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
  await runWithServiceWritePin(encryptionService, tenantId, async () => {
    let afterId: string | undefined
    for (;;) {
      const companies: CustomerEntity[] = await findWithDecryption(em, CustomerEntity, {
        ...scope, kind: 'company', deletedAt: null, ...(afterId ? { id: { $gt: afterId } } : {}),
      }, {
        fields: ['id'], orderBy: { id: 'asc' }, limit: BATCH_SIZE, lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
      }, { ...scope, encryptionService })
      if (!companies.length) break
      const ids = await backfillBatch(em, scope, encryptionService, companies.map(({ id }) => id))
      if (ids.length) {
        deferAfterCommit?.(() => emitQueryIndexUpsertEvents({
          container, tenantId, auth: null, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId],
        }, ids.map((recordId) => ({ ...scope, entityType: 'customers:customer_company_identifier', recordId }))))
      }
      em.clear()
      if (companies.length < BATCH_SIZE) break
      afterId = companies[companies.length - 1].id
    }
  })
}
