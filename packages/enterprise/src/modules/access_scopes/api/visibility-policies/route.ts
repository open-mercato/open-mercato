import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createCrudOpenApiFactory } from '@open-mercato/shared/lib/openapi/crud'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeVisibilityPolicyItemSchema,
  accessScopeVisibilityPolicyListQuerySchema,
  accessScopeVisibilityPolicyListResponseSchema,
  accessScopeVisibilityPolicyUpdateSchema,
} from '../../data/validators'
import { listVisibilityPolicyItems } from '../../services/visibilityPolicies'
import {
  ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
  type VisibilityPolicyUpdateResult,
} from '../../commands/visibilityPolicies'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.visibility.view'] },
  PUT: { requireAuth: true, requireFeatures: ['access_scopes.visibility.manage'] },
}

async function tenantRequired(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
}

async function invalidInput(issues: z.ZodIssue[]): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  const translated = issues.map((issue) => {
    const params = (issue as { params?: { i18nKey?: unknown; i18nFallback?: unknown } }).params
    const message = typeof params?.i18nKey === 'string'
      ? translate(params.i18nKey, typeof params.i18nFallback === 'string' ? params.i18nFallback : issue.message)
      : issue.message
    return { path: issue.path, message }
  })
  return NextResponse.json({
    error: translated[0]?.message ?? translate('access_scopes.errors.invalidVisibilityPolicy', 'Invalid visibility policy.'),
    issues: translated,
  }, { status: 400 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const url = new URL(req.url)
  const query = accessScopeVisibilityPolicyListQuerySchema.safeParse({ entityId: url.searchParams.get('entityId') ?? undefined })
  if (!query.success) return invalidInput(query.error.issues)
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  return NextResponse.json({ items: await listVisibilityPolicyItems(em, auth.tenantId, query.data.entityId ?? null) })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const parsed = accessScopeVisibilityPolicyUpdateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  const container = await createRequestContainer()
  let organizationId: string | null
  try {
    organizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: req,
      allowAllOrganizations: true,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status, headers: error.headers })
    throw error
  }
  const guard = await runRouteMutationGuards({
    container,
    req,
    auth: { userId: auth.sub, tenantId: auth.tenantId, organizationId },
    input: {
      resourceKind: ACCESS_SCOPE_VISIBILITY_POLICY_RESOURCE_KIND,
      resourceId: parsed.data.entityId,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guard.ok) return guard.response
  const input = accessScopeVisibilityPolicyUpdateSchema.parse({ ...parsed.data, ...(guard.modifiedPayload ?? {}) })
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<typeof input, VisibilityPolicyUpdateResult>(
      'access_scopes.visibility_policies.update',
      {
        input,
        ctx: {
          container,
          auth,
          organizationScope: null,
          selectedOrganizationId: null,
          organizationIds: null,
          request: req,
        },
      },
    )
    await guard.runAfterSuccess(result.id)
    return NextResponse.json({ ok: true, id: result.id, entityId: result.entityId, updatedAt: result.updatedAt })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeVisibilityPolicy',
  pluralName: 'AccessScopeVisibilityPolicies',
  description: 'Record visibility policies per relationship-bound record type. A record type without a stored policy is open: relationship rules are not evaluated, so access is identical to the companies and restrictions layers alone.',
  querySchema: accessScopeVisibilityPolicyListQuerySchema,
  listResponseSchema: accessScopeVisibilityPolicyListResponseSchema,
  update: {
    schema: accessScopeVisibilityPolicyUpdateSchema,
    responseSchema: z.object({
      ok: z.literal(true),
      id: z.string().uuid(),
      entityId: accessScopeVisibilityPolicyItemSchema.shape.entityId,
      updatedAt: z.string(),
    }),
    description: 'Sets the read preset and the optional write preset (null = same as read) of one record type. The write preset cannot be wider than the read preset. Optimistic-locked on updatedAt (body field or the optimistic-lock header); a stale update answers 409.',
  },
})
