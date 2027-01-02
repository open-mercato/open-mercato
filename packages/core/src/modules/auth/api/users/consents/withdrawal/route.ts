import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isReadHttpMethod,
  ORGANIZATION_OUTSIDE_SCOPE_CODE,
  ORGANIZATION_SELECTION_ADJUSTED_CODE,
} from '@open-mercato/shared/lib/access/effectiveOrganization'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  resolveFeatureCheckContext,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { User, UserConsent } from '@open-mercato/core/modules/auth/data/entities'
import { ConsentWithdrawalConflict, type ConsentLogService } from '@open-mercato/core/modules/auth/lib/consentLogService'
import {
  assertActorCanAccessUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export const metadata = {
  path: '/auth/users/consents/withdrawal',
  GET: { requireAuth: true },
  POST: { requireAuth: true },
}

const bodySchema = z.object({ userId: z.string().uuid().optional() }).strict()

async function consentWithdrawal(req: Request, auth: AuthContext, targetUserId?: string) {
  const { translate } = await resolveTranslations()
  if (!auth?.sub || auth.isApiKey) {
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em')
  const rbacService = container.resolve<RbacService>('rbacService')
  const tenantId = auth.tenantId ?? null
  let effectiveTenantId = tenantId
  let organizationId: string | null = null
  const forbidden = () => NextResponse.json({ error: translate('api.errors.forbidden', 'Forbidden') }, { status: 403 })

  let organizationScope: OrganizationScope | null = null
  if (targetUserId) {
    const featureContext = await resolveFeatureCheckContext({
      container,
      auth,
      request: req,
      tenantId,
      requiredFeatures: ['auth.users.edit'],
    })
    organizationScope = featureContext.scope
    effectiveTenantId = organizationScope.tenantId ?? tenantId
    organizationId = featureContext.organizationId ?? null
    if (featureContext.outsideScope) {
      return NextResponse.json(
        {
          error: translate('api.errors.organizationOutsideScope', 'The selected organization is outside your access scope.'),
          code: ORGANIZATION_OUTSIDE_SCOPE_CODE,
        },
        { status: 403 },
      )
    }
    const hasEmptyOrganizationScope = Array.isArray(featureContext.allowedOrganizationIds)
      && featureContext.allowedOrganizationIds.length === 0
    if (hasEmptyOrganizationScope || isExplicitlyEmptyOrganizationScope(organizationScope)) {
      return forbidden()
    }
    const featureScope = {
      tenantId: effectiveTenantId,
      organizationId,
    }
    if (!await rbacService.userHasAllFeatures(auth.sub, ['auth.users.edit'], featureScope)) {
      return forbidden()
    }
    if (featureContext.adjusted && !isReadHttpMethod(req.method)) {
      return NextResponse.json(
        {
          error: translate(
            'api.errors.organizationSelectionAdjusted',
            'Your organization selection was adjusted. Review the page and try again.',
          ),
          code: ORGANIZATION_SELECTION_ADJUSTED_CODE,
        },
        { status: 409 },
      )
    }
    if (organizationScope.selectionRejected && !isReadHttpMethod(req.method)) {
      return NextResponse.json(
        {
          error: translate(
            'api.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422 },
      )
    }
  }

  const scope = { tenantId: effectiveTenantId, organizationId }
  const actorAcl = targetUserId || !effectiveTenantId ? await rbacService.loadAcl(auth.sub, scope) : null
  if (!effectiveTenantId && !actorAcl?.isSuperAdmin) return forbidden()

  const userId = targetUserId ?? auth.sub
  if (targetUserId && organizationScope) {
    try {
      await assertActorCanModifySuperAdminUserTarget({
        em, rbacService, actorUserId: auth.sub, tenantId: effectiveTenantId, organizationId, targetUserId,
        actorIsSuperAdmin: !!actorAcl?.isSuperAdmin,
      })
      await assertActorCanAccessUserTarget({
        em, rbacService, actorUserId: auth.sub, tenantId: effectiveTenantId, organizationId, targetUserId,
        actorIsSuperAdmin: !!actorAcl?.isSuperAdmin,
        organizationScope,
      })
    } catch (error) {
      if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
      throw error
    }
  }

  const target = await findOneWithDecryption(em, User, {
    id: userId,
    ...(!effectiveTenantId && actorAcl?.isSuperAdmin ? {} : { tenantId: effectiveTenantId }),
  }, undefined, scope)
  if (!target) {
    return NextResponse.json({ error: translate('auth.users.errors.notFound', 'User not found') }, { status: 404 })
  }

  const targetScope = { tenantId: target.tenantId ?? null, organizationId: target.organizationId ?? null }
  const filterIds = organizationScope?.filterIds
  if (targetUserId && Array.isArray(filterIds) && (!targetScope.organizationId || !filterIds.includes(targetScope.organizationId))) {
    return forbidden()
  }

  const projection = await findOneWithDecryption(em, UserConsent, {
    userId, ...targetScope, consentType: 'marketing_email', deletedAt: null,
  }, undefined, targetScope)
  if (req.method === 'GET') return NextResponse.json({ isGranted: projection?.isGranted === true })
  if (!projection?.isGranted) return NextResponse.json({ isGranted: false })

  const grantUpdatedAt = projection.updatedAt ?? projection.createdAt
  try {
    await container.resolve<ConsentLogService>('consentLogService').record({
      userId,
      ...targetScope,
      consentType: 'marketing_email',
      action: 'withdrawn',
      source: targetUserId ? 'admin' : 'profile',
      idempotencyKey: `withdrawal:${projection.id}:${grantUpdatedAt.toISOString()}`,
      expectedGrantUpdatedAt: grantUpdatedAt,
    })
  } catch (error) {
    if (!(error instanceof ConsentWithdrawalConflict)) throw error
    return NextResponse.json({ error: translate('auth.consents.withdrawal.error', 'Could not load or update marketing email consent.') }, { status: 409 })
  }
  return NextResponse.json({ isGranted: false })
}

export function GET(req: Request, { auth }: { auth: AuthContext }) {
  return consentWithdrawal(req, auth)
}

export async function POST(req: Request, { auth }: { auth: AuthContext }) {
  const parsed = bodySchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
  }
  return consentWithdrawal(req, auth, parsed.data.userId)
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Auth',
  summary: 'Marketing email consent withdrawal',
  methods: {
    GET: { summary: 'Get current staff marketing consent', tags: ['Auth'], responses: [{ status: 200, description: 'Current consent' }] },
    POST: {
      summary: 'Withdraw marketing consent',
      description: 'Withdraws the signed-in user’s consent. Recording withdrawal for a supplied user ID requires auth.users.edit in scope.',
      tags: ['Auth'],
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 200, description: 'Consent withdrawn' }],
    },
  },
}
