import { isDeepStrictEqual } from 'node:util'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerCompanyIdentifier, type CustomerEntity } from '../data/entities'
import { requireCompanyIdentifierScopeAccess } from '../lib/companyIdentifierAccess'
import { hashCompanyIdentifier } from '../lib/companyIdentifierLookup'
import {
  duplicateIdentifier,
  identifierConflict,
  isIdentifierCiphertext,
  legacyTaxIdentifier,
  sameIdentifier,
  type IdentifierValues,
} from '../lib/companyIdentifierValues'
import type { QueryIndexEventEntry } from './shared'

export type IdentifierScope = Pick<CustomerCompanyIdentifier, 'tenantId' | 'organizationId' | 'companyEntityId'>
export type IdentifierSnapshot = Omit<CustomerCompanyIdentifier, 'valueHash'>
type IdentifierIdentity = Pick<CustomerCompanyIdentifier, 'category' | 'type' | 'country' | 'value'>
const snapshotDates = ['createdAt', 'updatedAt', 'deletedAt', 'verifiedAt'] as const

export async function requireIdentifierWriteAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: Pick<IdentifierScope, 'tenantId' | 'organizationId'> & { companyEntityId?: string },
  id?: string,
) {
  if (!ctx.auth && ctx.systemActor === true) return
  const { tenantId, organizationId, companyEntityId } = scope
  const allowed = ctx.organizationScope
  const companyContext = allowed && !allowed.selectionRejected && !isExplicitlyEmptyOrganizationScope(allowed)
    ? {
      ...ctx,
      selectedOrganizationId: organizationId,
      organizationIds: [organizationId],
      organizationScope: { ...allowed, selectedId: organizationId, filterIds: [organizationId] },
    }
    : ctx
  await requireCompanyIdentifierScopeAccess(companyContext, { tenantId, organizationId }, 'manage', {
    em, companyEntityId, id, lockParent: true,
  })
}

export function identifierScope(company: Pick<CustomerEntity, 'id' | 'tenantId' | 'organizationId'>): IdentifierScope {
  return { tenantId: company.tenantId, organizationId: company.organizationId, companyEntityId: company.id }
}

function requireReadable(value: string) {
  if (isIdentifierCiphertext(value)) throw new EncryptionUnavailableError()
  return value
}

export function identifierSnapshot(row: CustomerCompanyIdentifier): IdentifierSnapshot {
  return {
    id: row.id,
    companyEntityId: row.companyEntityId,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    category: row.category,
    type: row.type,
    country: row.country,
    value: requireReadable(row.value),
    rawValue: requireReadable(row.rawValue),
    normalizationVersion: row.normalizationVersion,
    isPrimary: row.isPrimary,
    verifiedAt: row.verifiedAt,
    verificationSource: row.verificationSource,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  }
}

export function restoreIdentifierValues(snapshot: IdentifierSnapshot): IdentifierValues & { deletedAt: Date | null } {
  const row = reviveSnapshotDates(snapshot, snapshotDates)
  return {
    category: row.category,
    type: row.type,
    country: row.country,
    value: requireReadable(row.value),
    rawValue: requireReadable(row.rawValue),
    valueHash: hashCompanyIdentifier(row.value, row.organizationId),
    normalizationVersion: row.normalizationVersion,
    isPrimary: row.isPrimary,
    verifiedAt: row.verifiedAt,
    verificationSource: row.verificationSource,
    deletedAt: row.deletedAt,
  }
}

export function matchesUndoVersion(current: Date, after: Date, undoneAt: Date | string | undefined) {
  const logged = new Date(undoneAt ?? '').getTime()
  const prior = new Date(after).getTime()
  return Number.isFinite(logged) && current.getTime() > prior && current.getTime() <= Math.max(logged, prior + 1)
}

export function identifierIndexEntries(rows: readonly IdentifierSnapshot[]): QueryIndexEventEntry[] {
  return rows.map(({ id, tenantId, organizationId }) => ({
    entityType: 'customers:customer_company_identifier', recordId: id, tenantId, organizationId,
  }))
}

export async function assertIdentifierAvailable(
  em: EntityManager,
  scope: IdentifierScope,
  identity: IdentifierIdentity,
  translate: TranslateWithFallbackFn,
  excludeId?: string,
): Promise<void> {
  const { category, type, country } = identity
  let afterId: string | undefined
  for (;;) {
    const rows: CustomerCompanyIdentifier[] = await findWithDecryption(em, CustomerCompanyIdentifier, {
      ...scope, category, type, country, deletedAt: null,
      ...(afterId ? { id: { $gt: afterId } } : {}),
    }, {
      fields: ['id', 'value', 'tenantId', 'organizationId'],
      orderBy: { id: 'asc' }, limit: 100, refresh: true, disableIdentityMap: true,
    }, scope)
    if (rows.some((row) => row.id !== excludeId && requireReadable(row.value) === identity.value)) {
      throw duplicateIdentifier(translate)
    }
    if (rows.length < 100) return
    afterId = rows[rows.length - 1].id
  }
}

export function stageInitialIdentifiers(em: EntityManager, scope: IdentifierScope, entries: IdentifierValues[]) {
  return entries.map((entry) => {
    const row = em.create(CustomerCompanyIdentifier, { ...scope, ...entry })
    em.persist(row)
    return row
  })
}

export async function removeCompanyIdentifiers(
  em: EntityManager,
  scope: IdentifierScope,
  translate: TranslateWithFallbackFn,
  expected?: readonly IdentifierSnapshot[],
): Promise<IdentifierSnapshot[]> {
  const rows = await findWithDecryption(em, CustomerCompanyIdentifier, scope, {
    lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'asc' }, refresh: true,
  }, scope)
  const snapshots = rows.map(identifierSnapshot)
  if (expected) {
    const originals = new Map(expected.map((entry) => [entry.id, reviveSnapshotDates(entry, snapshotDates)]))
    if (snapshots.length !== expected.length || snapshots.some((row) => !isDeepStrictEqual(originals.get(row.id), row))) {
      throw identifierConflict(translate)
    }
  }
  if (rows.length) await em.nativeDelete(CustomerCompanyIdentifier, scope)
  return snapshots
}

export async function restoreCompanyIdentifiers(
  em: EntityManager,
  scope: IdentifierScope,
  snapshots: readonly IdentifierSnapshot[] | undefined,
  taxId: string | null,
  translate: TranslateWithFallbackFn,
): Promise<CustomerCompanyIdentifier[]> {
  const current = await findWithDecryption(em, CustomerCompanyIdentifier, scope, {
    fields: ['id'], limit: 1, lockMode: LockMode.PESSIMISTIC_WRITE,
  }, scope)
  if (current.length) throw identifierConflict(translate)
  if (!snapshots?.length && !taxId) return []
  const restored: CustomerCompanyIdentifier[] = []
  for (const snapshot of snapshots ?? []) {
    const row = reviveSnapshotDates(snapshot, snapshotDates)
    if (row.tenantId !== scope.tenantId || row.organizationId !== scope.organizationId ||
        row.companyEntityId !== scope.companyEntityId) throw identifierConflict(translate)
    if (!row.deletedAt && restored.some((other) => !other.deletedAt && (sameIdentifier(other, row) || (row.isPrimary && other.isPrimary)))) {
      throw identifierConflict(translate)
    }
    const identifier = em.create(CustomerCompanyIdentifier, {
      ...scope, id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt, ...restoreIdentifierValues(row),
    })
    em.persist(identifier)
    restored.push(identifier)
  }
  const primary = restored.find((row) => row.isPrimary && !row.deletedAt)
  if (primary && primary.value !== taxId) throw identifierConflict(translate)
  if (!primary && taxId) {
    const entry = legacyTaxIdentifier(taxId, scope.organizationId)
    if (restored.some((row) => !row.deletedAt && sameIdentifier(row, entry))) throw identifierConflict(translate)
    restored.push(...stageInitialIdentifiers(em, scope, [entry]))
  }
  return restored
}
