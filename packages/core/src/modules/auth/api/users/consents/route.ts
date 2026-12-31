import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { User, UserConsent } from '@open-mercato/core/modules/auth/data/entities'
import { verifyConsentIntegrityHash } from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import { assertActorCanAccessUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ConsentItem } from '@open-mercato/core/modules/auth/lib/consentTypes'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'

export const metadata = {
  path: '/auth/users/consents',
  GET: {
    requireAuth: true,
    requireFeatures: ['auth.users.edit'],
  },
}

const querySchema = z.object({
  userId: z.string().uuid(),
})

function resolveScopedOrganizationFilterIds(scope: OrganizationScope): string[] | null {
  if (Array.isArray(scope.filterIds)) return scope.filterIds
  if (Array.isArray(scope.allowedIds)) return scope.allowedIds
  return scope.selectedId ? [scope.selectedId] : null
}

function resolveScopedOrganizationId(scope: OrganizationScope): string | null {
  if (scope.selectedId) return scope.selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length > 0) {
    return scope.filterIds[0] ?? null
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length > 0) {
    return scope.allowedIds[0] ?? null
  }
  return null
}

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = querySchema.safeParse({ userId: url.searchParams.get('userId') })
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Invalid userId' }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const rbacService = container.resolve('rbacService') as RbacService
  const tenantId = auth.tenantId ?? null

  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
    tenantId,
  })
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })
  }
  if (organizationScope.selectionRejected) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate(
          'api.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      {
        status: 422,
        headers: { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` },
      },
    )
  }

  const effectiveTenantId = organizationScope.tenantId ?? tenantId
  const effectiveOrganizationId = resolveScopedOrganizationId(organizationScope)
  const scopedOrganizationIds = resolveScopedOrganizationFilterIds(organizationScope)

  const actorAcl = auth.sub
    ? await rbacService.loadAcl(auth.sub, { tenantId: effectiveTenantId, organizationId: effectiveOrganizationId })
    : null
  const actorIsSuperAdmin = !!actorAcl?.isSuperAdmin

  if (!actorIsSuperAdmin && !effectiveTenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({
      ok: false,
      error: translate('auth.users.consents.errors.tenantContextRequired', 'Tenant context is required'),
    }, { status: 403 })
  }

  if (auth.sub) {
    try {
<<<<<<< HEAD
=======
      await assertActorCanModifySuperAdminUserTarget({
        em,
        rbacService,
        actorUserId: auth.sub,
        tenantId,
        organizationId: effectiveOrganizationId,
        targetUserId: parsed.data.userId,
        actorIsSuperAdmin,
      })
>>>>>>> e3fa4a445c (fix(auth): enforce authorized organization scope in user consents and events routes (#14779) (#14781))
      await assertActorCanAccessUserTarget({
        em,
        rbacService,
        actorUserId: auth.sub,
        tenantId,
        organizationId: effectiveOrganizationId,
        targetUserId: parsed.data.userId,
        actorIsSuperAdmin,
        organizationScope,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }
  }

  let scopeTenantId = effectiveTenantId
  if (!scopeTenantId) {
    const target = await findOneWithDecryption(
      em,
      User,
      { id: parsed.data.userId } as FilterQuery<User>,
      {},
      { tenantId: null, organizationId: null },
    )
    if (!target) return NextResponse.json({ ok: true, items: [] })
    scopeTenantId = target.tenantId ?? null
  }

  const where: Record<string, unknown> = {
    userId: parsed.data.userId,
    deletedAt: null,
    tenantId: scopeTenantId,
  }
  if (scopedOrganizationIds && scopedOrganizationIds.length > 0) {
    where.organizationId = { $in: scopedOrganizationIds }
  }

  const decryptOrganizationId = organizationScope.selectedId
    ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null)

  const consents = await findWithDecryption(
    em,
    UserConsent,
    where as FilterQuery<UserConsent>,
    { orderBy: { createdAt: 'DESC' } },
    { tenantId: scopeTenantId, organizationId: decryptOrganizationId },
  )

  const items: ConsentItem[] = consents.map((c) => ({
    id: c.id,
    consentType: c.consentType,
    isGranted: c.isGranted,
    grantedAt: c.grantedAt?.toISOString() ?? null,
    withdrawnAt: c.withdrawnAt?.toISOString() ?? null,
    source: c.source ?? null,
    ipAddress: c.ipAddress ?? null,
    documentId: c.documentId ?? null,
    documentKind: c.documentKind ?? null,
    documentVersion: typeof c.documentVersion === 'number' ? c.documentVersion : null,
    documentContentHash: c.documentContentHash ?? null,
    integrityValid: verifyConsentIntegrityHash({
      userId: c.userId,
      tenantId: c.tenantId ?? null,
      consentType: c.consentType,
      isGranted: c.isGranted,
      grantedAt: c.grantedAt,
      withdrawnAt: c.withdrawnAt,
      ipAddress: c.ipAddress,
      source: c.source,
      documentId: c.documentId ?? null,
      documentKind: c.documentKind ?? null,
      documentVersion: typeof c.documentVersion === 'number' ? c.documentVersion : null,
      documentContentHash: c.documentContentHash ?? null,
    }, c.integrityHash),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt?.toISOString() ?? null,
  }))

  return NextResponse.json({ ok: true, items })
}

export default GET

const consentsGetDoc: OpenApiMethodDoc = {
  summary: 'List user consents',
  description: 'Returns all consent records for a given user, with integrity verification status.',
  tags: ['Auth'],
  query: querySchema,
  responses: [
    { status: 200, description: 'Consent list returned' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Auth',
  summary: 'User consents',
  methods: {
    GET: consentsGetDoc,
  },
}
