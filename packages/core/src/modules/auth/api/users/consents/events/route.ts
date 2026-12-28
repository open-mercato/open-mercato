import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { ConsentEvent, ConsentSubject, User } from '@open-mercato/core/modules/auth/data/entities'
import {
  deriveConsentSubjectRef,
  verifyConsentEventIntegrityHash,
} from '@open-mercato/core/modules/auth/lib/consentIntegrity'
import type { ConsentLogService } from '@open-mercato/core/modules/auth/lib/consentLogService'
import type { ConsentEventItem } from '@open-mercato/core/modules/auth/lib/consentTypes'
import {
  assertActorCanAccessUserTarget,
  assertActorCanModifySuperAdminUserTarget,
} from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

export const metadata = {
  path: '/auth/users/consents/events',
  GET: {
    requireAuth: true,
    requireFeatures: ['auth.users.edit'],
  },
}

const querySchema = z.object({
  userId: z.string().uuid(),
  consentType: z.string().trim().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

export async function GET(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const url = new URL(req.url)
  const parsed = querySchema.safeParse({
    userId: url.searchParams.get('userId'),
    consentType: url.searchParams.get('consentType') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!parsed.success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ ok: false, error: translate('errors.invalid_input', 'Invalid input') }, { status: 400 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const rbacService = container.resolve('rbacService') as RbacService
  const tenantId = auth.tenantId ?? null
  const organizationId = auth.orgId ?? null

  const actorAcl = auth.sub ? await rbacService.loadAcl(auth.sub, { tenantId, organizationId }) : null
  const actorIsSuperAdmin = !!actorAcl?.isSuperAdmin

  if (!actorIsSuperAdmin && !tenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        ok: false,
        error: translate('auth.users.consents.errors.tenantContextRequired', 'Tenant context is required'),
      },
      { status: 403 },
    )
  }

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

  if (auth.sub) {
    try {
      await assertActorCanModifySuperAdminUserTarget({
        em,
        rbacService,
        actorUserId: auth.sub,
        tenantId,
        organizationId,
        targetUserId: parsed.data.userId,
        actorIsSuperAdmin,
      })
      await assertActorCanAccessUserTarget({
        em,
        rbacService,
        actorUserId: auth.sub,
        tenantId,
        organizationId,
        targetUserId: parsed.data.userId,
        actorIsSuperAdmin,
        organizationScope,
      })
    } catch (err) {
      if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
      throw err
    }
  }

  const { page, pageSize, consentType, userId } = parsed.data
  let scopeTenantId = tenantId
  if (!scopeTenantId) {
    const target = await findOneWithDecryption(
      em,
      User,
      { id: userId } as FilterQuery<User>,
      {},
      { tenantId: null, organizationId: null },
    )
    if (!target) {
      return NextResponse.json({ ok: true, items: [], total: 0, page, pageSize })
    }
    scopeTenantId = target.tenantId ?? null
  }

  let subjectRef: string | null = null
  try {
    const consentLogService = container.resolve<ConsentLogService>('consentLogService')
    subjectRef = await consentLogService.resolveSubjectRef({ userId, tenantId: scopeTenantId })
  } catch {
    const subject = await findOneWithDecryption(
      em,
      ConsentSubject,
      { userId, tenantId: scopeTenantId } as FilterQuery<ConsentSubject>,
      undefined,
      { tenantId: scopeTenantId, organizationId: null },
    )
    subjectRef = subject?.subjectSalt ? deriveConsentSubjectRef(subject.subjectSalt, userId) : null
  }

  if (!subjectRef) {
    // No consent events or subject has been erased under Art. 17: return an empty page cleanly.
    return NextResponse.json({ ok: true, items: [], total: 0, page, pageSize })
  }

  const where: Record<string, unknown> = {
    subjectRef,
    tenantId: scopeTenantId,
  }
  if (consentType) {
    where.consentType = consentType
  }
  // Unconditional organization scope enforcement when the actor has restricted/selected orgs.
  if (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length > 0) {
    where.organizationId = { $in: organizationScope.filterIds }
  }

  const decryptScope = {
    tenantId: scopeTenantId,
    organizationId: organizationScope.selectedId ?? organizationId,
  }
  const [rows, total] = await Promise.all([
    findWithDecryption(
      em,
      ConsentEvent,
      where as FilterQuery<ConsentEvent>,
      {
        orderBy: { occurredAt: 'DESC', createdAt: 'DESC' },
        limit: pageSize,
        offset: (page - 1) * pageSize,
      },
      decryptScope,
    ),
    em.count(ConsentEvent, where as FilterQuery<ConsentEvent>),
  ])

  const items: ConsentEventItem[] = rows.map((event) => ({
    id: event.id,
    consentType: event.consentType,
    action: event.action,
    occurredAt: event.occurredAt.toISOString(),
    source: event.source ?? null,
    documentId: event.documentId ?? null,
    documentKind: event.documentKind ?? null,
    documentVersion: typeof event.documentVersion === 'number' ? event.documentVersion : null,
    documentContentHash: event.documentContentHash ?? null,
    labelKey: event.labelKey ?? null,
    labelHash: event.labelHash ?? null,
    integrityValid: verifyConsentEventIntegrityHash(
      {
        subjectRef: event.subjectRef,
        labelKey: event.labelKey,
        labelHash: event.labelHash,
        tenantId: event.tenantId ?? null,
        consentType: event.consentType,
        action: event.action,
        occurredAt: event.occurredAt,
        source: event.source ?? null,
        documentId: event.documentId ?? null,
        documentKind: event.documentKind ?? null,
        documentVersion: typeof event.documentVersion === 'number' ? event.documentVersion : null,
        documentContentHash: event.documentContentHash ?? null,
      },
      event.integrityHash,
    ),
    anonymizedAt: event.anonymizedAt?.toISOString() ?? null,
  }))

  return NextResponse.json({
    ok: true,
    items,
    total,
    page,
    pageSize,
  })
}

export default GET

const consentEventsGetDoc: OpenApiMethodDoc = {
  summary: 'List user consent history events',
  description:
    'Returns paginated append-only consent events for a user resolved through the salted subject pseudonym, with consent event seal verification. Returns an empty list after Art. 17 erasure.',
  tags: ['Auth'],
  query: querySchema,
  responses: [
    { status: 200, description: 'Paginated consent event list returned' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Auth',
  summary: 'User consent history events',
  methods: {
    GET: consentEventsGetDoc,
  },
}
