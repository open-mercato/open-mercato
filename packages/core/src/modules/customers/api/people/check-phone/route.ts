import { NextResponse } from 'next/server'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerEntity } from '../../../data/entities'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveDetailTenantScope } from '@open-mercato/shared/lib/crud/detailTenantScope'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { MATCH_CANDIDATE_LIMIT } from '../../../lib/findPeopleByAddresses'
import {
  hasPersonPhoneLookupPepper,
  normalizePhoneLookupDigits,
  personPhoneHashCandidates,
} from '../../../lib/personPhoneLookup'

const INDEXED_MATCH_PAGE_SIZE = 50
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

type AuthorizedPhoneScopeResult =
  | { kind: 'allow'; organizationIds: string[] | null; decryptOrganizationId: string | null }
  | { kind: 'empty' }
  | { kind: 'forbidden' }
  | { kind: 'selection_rejected' }

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeOrganizationIds(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

function resolveAuthorizedPhoneScope(
  scope: OrganizationScope | null | undefined,
  auth: AuthContext | null | undefined,
): AuthorizedPhoneScopeResult {
  if (!scope) {
    return { kind: 'empty' }
  }

  if (scope.selectionRejected === true) {
    if (
      (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0)
      || (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope))
    ) {
      return { kind: 'forbidden' }
    }
    return { kind: 'selection_rejected' }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { kind: 'empty' }
  }

  const selectedId = normalizeOrganizationId(scope.selectedId)
  const filterIds = normalizeOrganizationIds(scope.filterIds)
  const allowedIds = normalizeOrganizationIds(scope.allowedIds)

  if (
    selectedId
    && (
      (allowedIds !== null && !allowedIds.includes(selectedId))
      || (filterIds !== null && !filterIds.includes(selectedId))
    )
  ) {
    return { kind: 'forbidden' }
  }

  // Only allow unconstrained all-organization lookup when both filterIds and
  // allowedIds are explicitly null (never undefined) for a resolved tenant scope
  // or an explicit superadmin principal.
  if (
    selectedId === null
    && scope.selectedId === null
    && scope.filterIds === null
    && scope.allowedIds === null
    && (normalizeOrganizationId(scope.tenantId) !== null || auth?.isSuperAdmin === true)
  ) {
    return { kind: 'allow', organizationIds: null, decryptOrganizationId: null }
  }

  const allowedSet = allowedIds !== null ? new Set(allowedIds) : null
  let organizationIds: string[] | null = null

  if (filterIds !== null) {
    organizationIds = allowedSet ? filterIds.filter((id) => allowedSet.has(id)) : filterIds
  } else if (selectedId) {
    organizationIds = [selectedId]
  } else if (allowedIds !== null) {
    organizationIds = allowedIds
  }

  if (!organizationIds || organizationIds.length === 0) {
    return { kind: 'empty' }
  }

  const decryptOrganizationId = selectedId ?? (organizationIds.length === 1 ? organizationIds[0] : null)

  return {
    kind: 'allow',
    organizationIds,
    decryptOrganizationId,
  }
}

const querySchema = z.object({
  digits: z
    .string()
    .regex(/^\d{4,}$/)
    .transform((value) => value.trim()),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.people.view'] },
}

function respondWithMatch(person?: Pick<CustomerEntity, 'id' | 'displayName'>) {
  return NextResponse.json({
    match: person ? {
      id: person.id,
      displayName: isEncryptedPayloadShape(person.displayName) ? null : person.displayName ?? null,
    } : null,
  })
}

export async function GET(req: Request) {
  const url = new URL(req.url)
  const rawQuery: Record<string, string | null> = { digits: url.searchParams.get('digits') }
  const parse = querySchema.safeParse(rawQuery)

  if (!parse.success) {
    return NextResponse.json({ match: null })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const authorizedScope = resolveAuthorizedPhoneScope(scope, auth)

  if (authorizedScope.kind === 'selection_rejected') {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      {
        status: 422,
        headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
      },
    )
  }

  if (authorizedScope.kind === 'forbidden') {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  if (authorizedScope.kind === 'empty') {
    return NextResponse.json({ match: null })
  }

  const scopeTenantId = normalizeOrganizationId(scope?.tenantId)
  const authTenantId = normalizeOrganizationId(auth.tenantId)
  if (scopeTenantId && authTenantId && scopeTenantId !== authTenantId && auth.isSuperAdmin !== true) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('api.errors.forbidden', 'Forbidden') },
      { status: 403 },
    )
  }

  const effectiveTenantAuth = auth.isSuperAdmin === true && scopeTenantId
    ? { ...auth, tenantId: scopeTenantId }
    : auth
  const baseWhere = {
    kind: 'person' as const,
    deletedAt: null,
    primaryPhone: { $ne: null },
    ...(authorizedScope.organizationIds ? { organizationId: { $in: authorizedScope.organizationIds } } : {}),
  }
  const tenantScope = resolveDetailTenantScope(baseWhere, effectiveTenantAuth)
  if (!tenantScope.allowed) {
    return NextResponse.json({ match: null })
  }

  const em = (container.resolve('em') as EntityManager)
  const recordAccess = resolveRouteRecordReadGuard(container, {
    request: req,
    auth: effectiveTenantAuth,
    effectiveOrganizationId: authorizedScope.decryptOrganizationId,
  })
  const respondWithReadableMatch = async (person?: Pick<CustomerEntity, 'id' | 'displayName'> | null) =>
    respondWithMatch(person && (await recordAccess.canRead(E.customers.customer_entity, person.id)) ? person : undefined)

  const where = tenantScope.where
  const fields = ['id', 'displayName', 'primaryPhone', 'tenantId', 'organizationId'] as const
  const decryptScope = {
    tenantId: tenantScope.tenantId,
    organizationId: authorizedScope.decryptOrganizationId,
  }
  const digits = parse.data.digits
  const hashes = authorizedScope.organizationIds
    ? authorizedScope.organizationIds.flatMap((organizationId) => personPhoneHashCandidates(digits, organizationId))
    : []
  const matchesDigits = (candidate: Pick<CustomerEntity, 'primaryPhone'>) =>
    normalizePhoneLookupDigits(candidate.primaryPhone) === digits

  async function findIndexedMatch() {
    if (hashes.length === 0) return undefined
    let lastId: string | undefined
    for (;;) {
      const indexed = await findWithDecryption(
        em,
        CustomerEntity,
        { ...where, primaryPhoneDigitsHash: { $in: hashes }, ...(lastId ? { id: { $gt: lastId } } : {}) },
        { fields, orderBy: { id: 'ASC' }, limit: INDEXED_MATCH_PAGE_SIZE },
        decryptScope,
      )
      const match = indexed.find(matchesDigits)
      if (match || indexed.length < INDEXED_MATCH_PAGE_SIZE) return match
      lastId = indexed[indexed.length - 1].id
    }
  }

  const indexedMatch = await findIndexedMatch()
  if (indexedMatch) return respondWithReadableMatch(indexedMatch)

  if (!isTenantDataEncryptionEnabled()) {
    const person = await em.createQueryBuilder(CustomerEntity, 'person')
      .select(['person.id', 'person.displayName', 'person.primaryPhone'])
      .where(where)
      .andWhere("person.primary_phone not like '%:%:%:v1'")
      .andWhere("regexp_replace(person.primary_phone, '\\D', '', 'g') = ?", [digits])
      .limit(1)
      .getSingleResult()
    return respondWithReadableMatch(person && matchesDigits(person) ? person : await findIndexedMatch())
  }

  const hasPepper = hasPersonPhoneLookupPepper()
  const legacy = await findWithDecryption(
    em, CustomerEntity, where, { limit: MATCH_CANDIDATE_LIMIT, orderBy: { createdAt: 'DESC' }, fields }, decryptScope,
  )
  const match = legacy.find(matchesDigits) ?? await findIndexedMatch()
  if (match || !hasPepper) return respondWithReadableMatch(match)

  const recentlyUpdated = await findWithDecryption(
    em, CustomerEntity, { ...where, primaryPhoneDigitsHash: { $ne: null } },
    { limit: MATCH_CANDIDATE_LIMIT, orderBy: { updatedAt: 'DESC', id: 'ASC' }, fields }, decryptScope,
  )
  return respondWithReadableMatch(recentlyUpdated.find(matchesDigits))
}

const phoneCheckSuccessSchema = z.object({
  match: z
    .object({
      id: z.string().uuid(),
      displayName: z.string().nullable(),
    })
    .nullable(),
})

const phoneCheckErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Check customer phone number',
  methods: {
    GET: {
      summary: 'Find person by phone digits',
      description: 'Performs an exact digits comparison (stripping non-numeric characters) to determine whether a customer contact matches the provided phone fragment.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Matching contact (if any)', schema: phoneCheckSuccessSchema },
        { status: 401, description: 'Unauthorized', schema: phoneCheckErrorSchema },
      ],
      errors: [
        { status: 403, description: 'Forbidden', schema: phoneCheckErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: phoneCheckErrorSchema },
      ],
    },
  },
}
