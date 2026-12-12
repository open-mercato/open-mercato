import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AccessScopeDimension, type AccessScopeRestrictions } from '../data/entities'
import type { AccessScopeDimensionItem } from '../data/validators'
import { findUnknownDimensionCodes, isCustomDimensionCode } from '../lib/dimensions'
import { getAccessScopeDimension, listAccessScopeDimensions, type AccessScopeDeclaredDimension } from '../lib/registry'
import { compareCodeUnits } from '../lib/resolution'

export type ResolvedAccessScopeDimension =
  | { origin: 'declared'; code: string; declared: AccessScopeDeclaredDimension }
  | { origin: 'custom'; code: string; custom: AccessScopeDimension }

export async function loadCustomDimensions(
  em: EntityManager,
  tenantId: string,
  codes?: readonly string[],
): Promise<AccessScopeDimension[]> {
  const where: Record<string, unknown> = { tenantId, deletedAt: null }
  if (codes) {
    if (codes.length === 0) return []
    where.code = { $in: [...codes] }
  }
  const rows = await findWithDecryption(
    em,
    AccessScopeDimension,
    where as FilterQuery<AccessScopeDimension>,
    {},
    { tenantId, organizationId: null },
  )
  return rows.sort((left, right) => compareCodeUnits(left.code, right.code))
}

export async function findCustomDimension(
  em: EntityManager,
  tenantId: string,
  where: { id: string } | { code: string },
): Promise<AccessScopeDimension | null> {
  return findOneWithDecryption(
    em,
    AccessScopeDimension,
    { ...where, tenantId, deletedAt: null } as FilterQuery<AccessScopeDimension>,
    {},
    { tenantId, organizationId: null },
  )
}

export async function resolveAccessScopeDimension(
  em: EntityManager,
  tenantId: string,
  code: string,
): Promise<ResolvedAccessScopeDimension | null> {
  if (isCustomDimensionCode(code)) {
    const custom = await findCustomDimension(em, tenantId, { code })
    return custom ? { origin: 'custom', code, custom } : null
  }
  const declared = getAccessScopeDimension(code)
  return declared ? { origin: 'declared', code, declared } : null
}

export function serializeDeclaredDimension(dimension: AccessScopeDeclaredDimension): AccessScopeDimensionItem {
  return {
    code: dimension.code,
    origin: 'declared',
    readOnly: true,
    id: null,
    moduleId: dimension.moduleId,
    label: null,
    labelKey: dimension.labelKey,
    valueSource: dimension.valueSource.kind,
    dictionaryId: null,
    multiValue: dimension.multiValue === true,
    updatedAt: null,
  }
}

export function serializeCustomDimension(dimension: AccessScopeDimension): AccessScopeDimensionItem {
  return {
    code: dimension.code,
    origin: 'custom',
    readOnly: false,
    id: dimension.id,
    moduleId: null,
    label: dimension.label,
    labelKey: null,
    valueSource: dimension.valueSource,
    dictionaryId: dimension.dictionaryId ?? null,
    multiValue: dimension.multiValue === true,
    updatedAt: dimension.updatedAt instanceof Date ? dimension.updatedAt.toISOString() : String(dimension.updatedAt),
  }
}

export async function listAllDimensions(em: EntityManager, tenantId: string): Promise<AccessScopeDimensionItem[]> {
  const declared = listAccessScopeDimensions().map(serializeDeclaredDimension)
  const custom = (await loadCustomDimensions(em, tenantId)).map(serializeCustomDimension)
  return [...declared, ...custom]
}

export async function assertKnownRestrictionDimensions(
  em: EntityManager,
  tenantId: string,
  restrictions: AccessScopeRestrictions | null | undefined,
): Promise<void> {
  const codes = Object.keys(restrictions ?? {})
  if (codes.length === 0) return
  const customCodes = codes.filter(isCustomDimensionCode)
  const known = new Set<string>(codes.filter((code) => !isCustomDimensionCode(code) && getAccessScopeDimension(code) !== null))
  for (const dimension of await loadCustomDimensions(em, tenantId, customCodes)) known.add(dimension.code)
  const unknown = findUnknownDimensionCodes(codes, known)
  if (unknown.length === 0) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(400, {
    error: translate('access_scopes.errors.unknownDimension', 'One of the restrictions names a dimension that does not exist.'),
    code: 'ACCESS_SCOPE_UNKNOWN_DIMENSION',
    dimensions: unknown,
  })
}
