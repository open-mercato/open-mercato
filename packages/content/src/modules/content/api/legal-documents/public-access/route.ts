import { NextResponse } from 'next/server'
import { localizedContentError, localizedValidationError, resolveContentTranslation } from '../../../lib/localizedErrors'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { publicAccessUpdateSchema } from '../../../data/validators'
import { invalidateDefaultTenantCache, type ContentCacheServiceLike } from '../../../lib/cache'
import {
  CONTENT_CONFIG_MODULE,
  CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
  LEGAL_DOCUMENTS_DEFAULT_TENANT_ENV,
} from '../../../lib/publicTenantScope'
import { requirePublicAccessOperator, resolveContentActorScope, tenantExistsById } from '../../../lib/scope'
import { tryResolve } from '../../../lib/tryResolve'
import { contentErrorSchema } from '../../openapi'

type ModuleConfigServiceLike = {
  getRecord<T = unknown>(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{ value: T; updatedAt: string | null } | null>
  setValue<T = unknown>(
    moduleId: string,
    name: string,
    value: T,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{ value: T; updatedAt: string | null } | null>
  invalidate?(
    moduleId: string,
    name?: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<void>
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['content.legal_documents.view'] },
  PUT: { requireAuth: true, requireFeatures: ['content.legal_documents.manage'] },
}

export async function GET(_req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    return NextResponse.json({ error: await localizedContentError('content.legalDocuments.errors.unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
  let scope
  try {
    scope = await resolveContentActorScope(container, auth)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(translateCrudErrorBody(err.body, await resolveContentTranslation()), { status: err.status })
    }
    throw err
  }

  const envValue = process.env[LEGAL_DOCUMENTS_DEFAULT_TENANT_ENV]?.trim() ?? ''
  if (envValue.length > 0) {
    return NextResponse.json({
      defaultTenantId: envValue,
      envOverride: true,
      updatedAt: null,
      canManage: scope.canManagePublicAccess,
    })
  }

  const moduleConfigService = tryResolve<ModuleConfigServiceLike>(container, 'moduleConfigService')
  if (!moduleConfigService) {
    return NextResponse.json({
      defaultTenantId: null,
      envOverride: false,
      updatedAt: null,
      canManage: scope.canManagePublicAccess,
    })
  }

  const record = await moduleConfigService.getRecord<{ defaultTenantId?: string | null }>(
    CONTENT_CONFIG_MODULE,
    CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
    { tenantId: null },
  )

  return NextResponse.json({
    defaultTenantId: typeof record?.value?.defaultTenantId === 'string' ? record.value.defaultTenantId : null,
    envOverride: false,
    updatedAt: record?.updatedAt ?? null,
    canManage: scope.canManagePublicAccess,
  })
}

export async function PUT(req: Request, { auth }: { auth: AuthContext }) {
  if (!auth) {
    return NextResponse.json({ error: await localizedContentError('content.legalDocuments.errors.unauthorized') }, { status: 401 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: await localizedContentError('content.legalDocuments.errors.invalidJson') }, { status: 400 })
  }

  const parsed = publicAccessUpdateSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      await localizedValidationError('content.legalDocuments.errors.validationFailed', parsed.error),
      { status: 400 },
    )
  }

  const container = await createRequestContainer()
  try {
    await requirePublicAccessOperator(container, auth)
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(translateCrudErrorBody(err.body, await resolveContentTranslation()), { status: err.status })
    }
    throw err
  }

  const envValue = process.env[LEGAL_DOCUMENTS_DEFAULT_TENANT_ENV]?.trim() ?? ''
  if (envValue.length > 0) {
    return NextResponse.json(
      {
        error: await localizedContentError('content.legalDocuments.publicAccess.envOverrideHint'),
        code: 'content.legalDocuments.publicAccess.envOverride',
      },
      { status: 409 },
    )
  }

  const moduleConfigService = tryResolve<ModuleConfigServiceLike>(container, 'moduleConfigService')
  if (!moduleConfigService) {
    return NextResponse.json(
      { error: await localizedContentError('content.legalDocuments.errors.settingsUnavailable') },
      { status: 503 },
    )
  }

  const em = container.resolve<EntityManager>('em')
  if (parsed.data.defaultTenantId !== null) {
    const exists = await tenantExistsById(em, parsed.data.defaultTenantId)
    if (!exists) {
      return NextResponse.json(
        { error: await localizedContentError('content.legalDocuments.errors.defaultTenantNotFound'), code: 'content.legalDocuments.publicAccess.tenantNotFound' },
        { status: 422 },
      )
    }
  }

  const currentRecord = await moduleConfigService.getRecord<{ defaultTenantId?: string | null }>(
    CONTENT_CONFIG_MODULE,
    CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
    { tenantId: null },
  )

  const guardResult = await runRouteMutationGuards({
    container,
    req,
    auth: {
      userId: auth.sub,
      tenantId: '__instance__',
      organizationId: auth.orgId ?? null,
    },
    input: {
      resourceKind: 'content.legal_documents.public_access',
      resourceId: CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
      operation: currentRecord ? 'update' : 'create',
      mutationPayload: parsed.data as Record<string, unknown>,
    },
  })
  if (!guardResult.ok) {
    return guardResult.response
  }

  const guarded = guardResult.modifiedPayload
    ? publicAccessUpdateSchema.safeParse(guardResult.modifiedPayload)
    : parsed
  if (!guarded.success) {
    return NextResponse.json(
      await localizedValidationError('content.legalDocuments.errors.validationFailed', guarded.error),
      { status: 400 },
    )
  }

  const expectedUpdatedAt =
    req.headers.get('If-Match') ||
    req.headers.get('x-om-ext-optimistic-lock-expected-updated-at') ||
    guarded.data.expectedUpdatedAt ||
    undefined

  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      resourceKind: 'content.legal_documents.public_access',
      resourceId: CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
      current: currentRecord?.updatedAt ?? null,
      expected: expectedUpdatedAt,
      request: req,
    })
  } catch (lockErr) {
    if (isCrudHttpError(lockErr)) {
      return NextResponse.json(lockErr.body, { status: lockErr.status })
    }
    throw lockErr
  }

  const updatedRecord = await moduleConfigService.setValue(
    CONTENT_CONFIG_MODULE,
    CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY,
    { defaultTenantId: guarded.data.defaultTenantId },
    { tenantId: null },
  )

  if (typeof moduleConfigService.invalidate === 'function') {
    await moduleConfigService.invalidate(CONTENT_CONFIG_MODULE, CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY, {
      tenantId: null,
    })
  }

  const cache = tryResolve<ContentCacheServiceLike>(container, 'cache')
  await invalidateDefaultTenantCache(cache)

  await guardResult.runAfterSuccess(CONTENT_LEGAL_DOCUMENTS_CONFIG_KEY)

  return NextResponse.json({
    ok: true,
    defaultTenantId: guarded.data.defaultTenantId,
    envOverride: false,
    updatedAt: updatedRecord?.updatedAt ?? null,
  })
}

const publicAccessResponseSchema = z.object({
  defaultTenantId: z.string().uuid().nullable(),
  envOverride: z.boolean(),
  updatedAt: z.string().nullable(),
  canManage: z.boolean().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Content',
  summary: 'Platform-host public legal-document access configuration',
  methods: {
    GET: {
      summary: 'Read the platform-host default tenant configuration',
      responses: [
        { status: 200, description: 'Current configuration', schema: publicAccessResponseSchema },
        { status: 401, description: 'Unauthorized', schema: contentErrorSchema },
      ],
    },
    PUT: {
      summary: 'Update the platform-host default tenant',
      requestBody: { schema: publicAccessUpdateSchema },
      responses: [
        { status: 200, description: 'Updated configuration', schema: publicAccessResponseSchema.extend({ ok: z.boolean() }) },
        { status: 403, description: 'Forbidden (operator privileges required)', schema: contentErrorSchema },
        { status: 409, description: 'Optimistic lock conflict or environment variable override active', schema: contentErrorSchema },
        { status: 422, description: 'Target tenant not found', schema: contentErrorSchema },
      ],
    },
  },
}
