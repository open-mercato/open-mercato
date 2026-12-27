import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { CrudEventAction } from '@open-mercato/shared/lib/crud/types'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerCompanyIdentifier, type CustomerCompanyProfile } from '../data/entities'
import { identifierConflict, legacyTaxIdentifier, sameIdentifier } from '../lib/companyIdentifierValues'
import {
  assertIdentifierAvailable,
  identifierSnapshot,
  matchesUndoVersion,
  requireIdentifierWriteAccess,
  restoreIdentifierValues,
  stageInitialIdentifiers,
  type IdentifierScope,
  type IdentifierSnapshot,
} from './companyIdentifierRecords'

export type CompanyTaxChange = { before: IdentifierSnapshot | null; after: IdentifierSnapshot }
export type CompanyTaxWrite = CompanyTaxChange & { action: CrudEventAction | null }

export type CompanyTaxReplay = {
  change?: CompanyTaxChange | null
  previousTaxId?: string | null
  undoneAt?: Date | string
}

const locked = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const

function taxWrite(before: IdentifierSnapshot | null, row: CustomerCompanyIdentifier, wasActive = !!before && !before.deletedAt): CompanyTaxWrite {
  const after = identifierSnapshot(row)
  const action = after.deletedAt
    ? (wasActive ? 'deleted' : null)
    : (wasActive ? 'updated' : 'created')
  return { before, after, action }
}

function loadPrimary(em: EntityManager, scope: IdentifierScope) {
  return findOneWithDecryption(em, CustomerCompanyIdentifier, {
    ...scope, isPrimary: true, deletedAt: null,
  }, locked, scope)
}

function matchesPrimary(primary: CustomerCompanyIdentifier | null, expected: IdentifierSnapshot | null) {
  if (!expected || !primary) return expected === primary
  return primary.id === expected.id && primary.companyEntityId === expected.companyEntityId &&
    primary.tenantId === expected.tenantId && primary.organizationId === expected.organizationId &&
    primary.isPrimary === expected.isPrimary && primary.normalizationVersion === expected.normalizationVersion &&
    sameIdentifier(primary, expected) && primary.rawValue === expected.rawValue &&
    primary.verificationSource === expected.verificationSource &&
    (primary.verifiedAt?.getTime() ?? null) === (expected.verifiedAt ? new Date(expected.verifiedAt).getTime() : null)
}

export async function writeCompanyTaxId(
  em: EntityManager,
  scope: IdentifierScope,
  profile: CustomerCompanyProfile,
  taxId: string | null,
  translate: TranslateWithFallbackFn,
  ctx: CommandRuntimeContext,
  replay?: CompanyTaxReplay,
): Promise<CompanyTaxWrite | null> {
  if (replay?.change === null || (!replay && (profile.taxId ?? null) === taxId)) return null
  let primary = await loadPrimary(em, scope)
  await requireIdentifierWriteAccess(ctx, em, scope, primary?.id ?? replay?.change?.after.id)
  if (primary && primary.value !== profile.taxId) throw identifierConflict(translate)
  if (replay?.change) {
    const { before, after } = replay.change
    if (!matchesPrimary(primary, before) || (profile.taxId ?? null) !== (before?.value ?? null) ||
        (after.deletedAt ? null : after.value) !== taxId ||
        (primary && !matchesUndoVersion(primary.updatedAt, after.updatedAt, replay.undoneAt))) throw identifierConflict(translate)
    if (!before) {
      const row = await findOneWithDecryption(em, CustomerCompanyIdentifier, { ...scope, id: after.id }, locked, scope)
      if (!row?.deletedAt || !matchesPrimary(row, after) || !matchesUndoVersion(row.updatedAt, after.updatedAt, replay.undoneAt)) throw identifierConflict(translate)
      await assertIdentifierAvailable(em, scope, after, translate, row.id)
      Object.assign(row, restoreIdentifierValues(after))
      profile.taxId = taxId
      await em.flush()
      return taxWrite(null, row)
    }
  } else if (replay) {
    if ((replay.previousTaxId !== undefined && (profile.taxId ?? null) !== replay.previousTaxId) ||
        (primary && (primary.type !== 'generic_tax' || primary.country !== null || primary.rawValue !== primary.value ||
          primary.verifiedAt || primary.verificationSource))) throw identifierConflict(translate)
  }
  if ((profile.taxId ?? null) === taxId) return null
  const wasActive = !!primary
  if (!primary && profile.taxId && profile.taxId !== taxId) {
    const prior = legacyTaxIdentifier(profile.taxId, scope.organizationId)
    await assertIdentifierAvailable(em, scope, prior, translate)
    primary = stageInitialIdentifiers(em, scope, [prior])[0]
    await em.flush()
  }
  const before = primary ? identifierSnapshot(primary) : null
  if (taxId) {
    const next = legacyTaxIdentifier(taxId, scope.organizationId)
    await assertIdentifierAvailable(em, scope, next, translate, primary?.id)
    if (primary) Object.assign(primary, next)
    else primary = stageInitialIdentifiers(em, scope, [next])[0]
  } else if (primary) {
    primary.deletedAt = new Date()
  } else return null
  profile.taxId = taxId
  await em.flush()
  return taxWrite(before, primary, wasActive)
}

export async function restoreCompanyTaxId(
  em: EntityManager,
  scope: IdentifierScope,
  profile: CustomerCompanyProfile,
  taxId: string | null,
  change: CompanyTaxChange | undefined,
  translate: TranslateWithFallbackFn,
  ctx: CommandRuntimeContext,
  previousTaxId?: string | null,
): Promise<CompanyTaxWrite | null> {
  if (!change) {
    return writeCompanyTaxId(em, scope, profile, taxId, translate, ctx, { previousTaxId })
  }
  const { before, after } = change
  await requireIdentifierWriteAccess(ctx, em, scope, after.id)
  const row = await findOneWithDecryption(em, CustomerCompanyIdentifier, { ...scope, id: after.id }, locked, scope)
  if (!row || !row.isPrimary || !matchesPrimary(row, after) ||
      row.updatedAt.getTime() !== new Date(after.updatedAt).getTime() ||
      (row.deletedAt?.getTime() ?? null) !== (after.deletedAt ? new Date(after.deletedAt).getTime() : null) ||
      (profile.taxId ?? null) !== (after.deletedAt ? null : after.value)) throw identifierConflict(translate)
  if (row.deletedAt && await loadPrimary(em, scope)) throw identifierConflict(translate)
  if (before) {
    if (before.id !== row.id || before.companyEntityId !== scope.companyEntityId ||
        before.tenantId !== scope.tenantId || before.organizationId !== scope.organizationId ||
        !before.isPrimary || before.deletedAt || before.value !== taxId) throw identifierConflict(translate)
    await assertIdentifierAvailable(em, scope, before, translate, row.id)
    Object.assign(row, restoreIdentifierValues(before))
  } else {
    if (taxId !== null) throw identifierConflict(translate)
    row.deletedAt = new Date()
  }
  profile.taxId = taxId
  await em.flush()
  return taxWrite(after, row)
}

export async function mergeCompanyIdentifiers(
  em: EntityManager,
  survivor: IdentifierScope,
  sourceId: string,
  taxId: string | null,
  ctx: CommandRuntimeContext,
): Promise<Array<{ row: CustomerCompanyIdentifier; action: CrudEventAction }>> {
  const { tenantId, organizationId, companyEntityId } = survivor
  const scope = { tenantId, organizationId }
  const rows = await findWithDecryption(em, CustomerCompanyIdentifier, {
    ...scope, companyEntityId: { $in: [companyEntityId, sourceId] },
  }, { ...locked, orderBy: { id: 'asc' } }, scope)
  if (!rows.length && !taxId) return []
  const before = new Map(rows.map((row) => [row.id, identifierSnapshot(row)]))
  const moving = rows.filter((row) => row.companyEntityId !== companyEntityId)
  await requireIdentifierWriteAccess(ctx, em, survivor)
  if (moving.length) await requireIdentifierWriteAccess(ctx, em, { ...scope, companyEntityId: sourceId })

  const kept = rows.filter((row) => row.companyEntityId === companyEntityId && !row.deletedAt)
  for (const row of moving) {
    if (row.deletedAt) continue
    if (kept.some((other) => sameIdentifier(other, row))) row.deletedAt = new Date()
    else kept.push(row)
  }
  const matching = kept.filter((row) => taxId !== null && row.category === 'tax' && row.value === taxId)
  const primary = matching.find((row) => row.isPrimary) ?? matching[0]
  for (const row of kept) if (row !== primary) row.isPrimary = false
  // The partial unique indexes are checked per row, so free the primary and duplicate slots before moving rows.
  await em.flush()

  for (const row of moving) row.companyEntityId = companyEntityId
  if (primary) primary.isPrimary = true
  const created = !primary && taxId ? stageInitialIdentifiers(em, survivor, [legacyTaxIdentifier(taxId, organizationId)]) : []
  const changed = rows.filter((row) => {
    const prior = before.get(row.id)!
    return !prior.deletedAt && (row.companyEntityId !== prior.companyEntityId || row.isPrimary !== prior.isPrimary)
  })
  for (const row of changed) row.updatedAt = new Date(Math.max(Date.now(), before.get(row.id)!.updatedAt.getTime() + 1))
  await em.flush()
  return [
    ...changed.map((row) => ({ row, action: row.deletedAt ? 'deleted' as const : 'updated' as const })),
    ...created.map((row) => ({ row, action: 'created' as const })),
  ]
}
