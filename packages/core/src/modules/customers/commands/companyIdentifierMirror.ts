import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { CustomerCompanyIdentifier, type CustomerCompanyProfile } from '../data/entities'
import { identifierConflict, legacyTaxIdentifier, sameIdentifier } from '../lib/companyIdentifierValues'
import {
  assertIdentifierAvailable,
  identifierSnapshot,
  restoreIdentifierValues,
  stageInitialIdentifiers,
  type IdentifierScope,
  type IdentifierSnapshot,
} from './companyIdentifierRecords'

export type CompanyTaxChange = { before: IdentifierSnapshot | null; after: IdentifierSnapshot }

const locked = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const

function loadPrimary(em: EntityManager, scope: IdentifierScope) {
  return findOneWithDecryption(em, CustomerCompanyIdentifier, {
    ...scope, isPrimary: true, deletedAt: null,
  }, locked, scope)
}

function matchesPrimary(primary: CustomerCompanyIdentifier | null, expected: IdentifierSnapshot | null) {
  if (!expected || !primary) return expected === primary
  return primary.id === expected.id && sameIdentifier(primary, expected) && primary.rawValue === expected.rawValue &&
    primary.verificationSource === expected.verificationSource &&
    (primary.verifiedAt?.getTime() ?? null) === (expected.verifiedAt ? new Date(expected.verifiedAt).getTime() : null)
}

export async function writeCompanyTaxId(
  em: EntityManager,
  scope: IdentifierScope,
  profile: CustomerCompanyProfile,
  taxId: string | null,
  translate: TranslateWithFallbackFn,
  replay?: CompanyTaxChange | null,
): Promise<CompanyTaxChange | null> {
  if (replay === null) return null
  let primary = await loadPrimary(em, scope)
  if (primary && primary.value !== profile.taxId) throw identifierConflict(translate)
  if (replay && (!matchesPrimary(primary, replay.before) || (profile.taxId ?? null) !== (replay.before?.value ?? null))) {
    throw identifierConflict(translate)
  }
  if ((profile.taxId ?? null) === taxId && (primary || !taxId)) return null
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
  return { before, after: identifierSnapshot(primary) }
}

export async function restoreCompanyTaxId(
  em: EntityManager,
  scope: IdentifierScope,
  profile: CustomerCompanyProfile,
  taxId: string | null,
  change: CompanyTaxChange | undefined,
  translate: TranslateWithFallbackFn,
): Promise<IdentifierSnapshot | null> {
  if (!change) {
    const legacy = await writeCompanyTaxId(em, scope, profile, taxId, translate)
    return legacy?.after ?? null
  }
  const { before, after } = change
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
  return identifierSnapshot(row)
}
