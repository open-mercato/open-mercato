import { LockMode } from '@mikro-orm/core'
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

function backfillContext({ em, tenantId, organizationId, container }: UpgradeActionContext) {
  if (!tenantId?.trim() || !organizationId?.trim()) {
    throw new Error('[internal] Company identifier backfill requires a tenant and organization')
  }
  const encryptionService = container.resolve<TenantDataEncryptionService>('tenantEncryptionService')
  const scope = { tenantId: tenantId.trim().toLowerCase(), organizationId: organizationId.trim().toLowerCase() }
  return { em, scope, encryptionService }
}

type BackfillContext = ReturnType<typeof backfillContext>

function readableValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || isIdentifierCiphertext(value)) {
    throw new Error('[internal] Company identifier backfill requires readable, non-empty values')
  }
  return value
}

async function* companyBatches({ em, scope, encryptionService }: BackfillContext, lock: boolean) {
  let afterId: string | undefined
  for (;;) {
    const companies: CustomerEntity[] = await findWithDecryption(em, CustomerEntity, {
      ...scope, kind: 'company', deletedAt: null, ...(afterId ? { id: { $gt: afterId } } : {}),
    }, {
      fields: ['id'], orderBy: { id: 'asc' }, limit: BATCH_SIZE, refresh: true,
      ...(lock ? { lockMode: LockMode.PESSIMISTIC_WRITE } : {}),
    }, { ...scope, encryptionService })
    if (!companies.length) break
    yield companies.map(({ id }) => id)
    em.clear()
    if (companies.length < BATCH_SIZE) break
    afterId = companies[companies.length - 1].id
  }
}

async function* activeIdentifiers(
  { em, scope, encryptionService }: BackfillContext,
  companyIds: string[],
  purpose: 'vat' | 'digests',
) {
  let afterId: string | undefined
  for (;;) {
    const identifiers: CustomerCompanyIdentifier[] = await findWithDecryption(em, CustomerCompanyIdentifier, {
      ...scope,
      companyEntityId: { $in: companyIds },
      deletedAt: null,
      ...(purpose === 'vat' ? { $or: [{ isPrimary: true }, { type: 'generic_tax', country: null }, { valueHash: null }] } : {}),
      ...(afterId ? { id: { $gt: afterId } } : {}),
    }, {
      fields: ['id', 'tenantId', 'organizationId', 'companyEntityId', 'type', 'country', 'isPrimary', 'value', 'valueHash'],
      orderBy: { id: 'asc' }, limit: BATCH_SIZE, refresh: true, disableIdentityMap: true,
    }, { ...scope, encryptionService })
    yield* identifiers
    if (identifiers.length < BATCH_SIZE) break
    afterId = identifiers[identifiers.length - 1].id
  }
}

async function updateDigest(
  { em, scope }: BackfillContext,
  { id, companyEntityId, valueHash }: CustomerCompanyIdentifier,
  digest: string,
) {
  const updated = await em.nativeUpdate(CustomerCompanyIdentifier, {
    ...scope, id, companyEntityId, valueHash, deletedAt: null,
  }, { valueHash: digest })
  if (updated !== 1) throw new Error('[internal] Company identifier changed during digest backfill')
}

async function reconcileExistingIdentifiers(
  context: BackfillContext,
  companyIds: string[],
  missing: Map<string, string>,
): Promise<void> {
  const matchingSecondaries = new Set<string>()
  for await (const identifier of activeIdentifiers(context, companyIds, 'vat')) {
    const { companyEntityId, isPrimary, type, country } = identifier
    const taxId = missing.get(companyEntityId)
    const value = readableValue(identifier.value)
    if (taxId !== undefined && isPrimary) {
      if (value !== taxId) throw new Error('[internal] The primary company identifier conflicts with the VAT ID')
      missing.delete(companyEntityId)
    } else if (type === 'generic_tax' && country === null && value === taxId) {
      matchingSecondaries.add(companyEntityId)
    }
    if (identifier.valueHash !== null) continue
    const digest = hashCompanyIdentifier(value, context.scope.organizationId)
    if (digest) await updateDigest(context, identifier, digest)
  }
  for (const companyId of matchingSecondaries) {
    if (missing.has(companyId)) throw new Error('[internal] A secondary company identifier conflicts with the VAT ID')
  }
}

async function backfillBatch(context: BackfillContext, companyIds: string[]): Promise<string[]> {
  const { em, scope, encryptionService } = context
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
  await reconcileExistingIdentifiers(context, companyIds, missing)
  if (!missing.size) return []
  const created = Array.from(missing, ([companyEntityId, taxId]) => em.create(CustomerCompanyIdentifier, {
    ...scope, companyEntityId, ...legacyTaxIdentifier(taxId, scope.organizationId),
  }))
  em.persist(created)
  await em.flush()
  return created.map(({ id }) => id)
}

export async function backfillCompanyIdentifiers(ctx: UpgradeActionContext): Promise<void> {
  const context = backfillContext(ctx)
  const { tenantId, organizationId } = context.scope
  const { container, deferAfterCommit } = ctx
  await runWithServiceWritePin(context.encryptionService, tenantId, async () => {
    for await (const companyIds of companyBatches(context, true)) {
      const ids = await backfillBatch(context, companyIds)
      if (ids.length) {
        deferAfterCommit?.(() => emitQueryIndexUpsertEvents({
          container, tenantId, auth: null, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId],
        }, ids.map((recordId) => ({ ...context.scope, entityType: 'customers:customer_company_identifier', recordId }))))
      }
    }
  })
}

function requireDigest(value: string, organizationId: string): string {
  const digest = hashCompanyIdentifier(value, organizationId)
  if (!digest) throw new Error('[internal] Company identifier digest backfill requires an active lookup key')
  return digest
}

export async function backfillCompanyIdentifierDigests(ctx: UpgradeActionContext, { apply = false } = {}) {
  const context = backfillContext(ctx)
  requireDigest('', context.scope.organizationId)
  if (apply && !ctx.em.isInTransaction()) {
    throw new Error('[internal] Company identifier digest backfill requires a transaction')
  }
  let scanned = 0
  let changed = 0
  for await (const companyIds of companyBatches(context, apply)) {
    for await (const identifier of activeIdentifiers(context, companyIds, 'digests')) {
      const digest = requireDigest(readableValue(identifier.value), context.scope.organizationId)
      scanned++
      if (digest === identifier.valueHash) continue
      changed++
      if (apply) await updateDigest(context, identifier, digest)
    }
  }
  return { scanned, changed }
}
