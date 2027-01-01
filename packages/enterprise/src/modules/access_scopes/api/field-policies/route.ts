import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createCrudOpenApiFactory } from '@open-mercato/shared/lib/openapi/crud'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeFieldPolicyDeleteSchema,
  accessScopeFieldPolicyItemSchema,
  accessScopeFieldPolicyListQuerySchema,
  accessScopeFieldPolicyListResponseSchema,
  accessScopeFieldPolicyUpdateSchema,
} from '../../data/validators'
import { listFieldPolicyItems } from '../../services/fieldPolicies'
import {
  ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
  type FieldPolicyDeleteResult,
  type FieldPolicyUpdateResult,
} from '../../commands/fieldPolicies'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.fields.view'] },
  PUT: { requireAuth: true, requireFeatures: ['access_scopes.fields.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['access_scopes.fields.manage'] },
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
    error: translated[0]?.message ?? translate('access_scopes.errors.invalidFieldPolicy', 'Invalid field policy.'),
    issues: translated,
  }, { status: 400 })
}

type FieldPolicyCommandId = 'access_scopes.field_policies.update' | 'access_scopes.field_policies.delete'

async function runFieldPolicyCommand<TInput extends { entityId: string; field: string }, TResult extends { id: string }>(
  req: Request,
  auth: AuthContext & { tenantId: string },
  commandId: FieldPolicyCommandId,
  operation: 'update' | 'delete',
  parsed: TInput,
  reparse: (value: unknown) => TInput,
): Promise<Response | { result: TResult }> {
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
      resourceKind: ACCESS_SCOPE_FIELD_POLICY_RESOURCE_KIND,
      resourceId: `${parsed.entityId}:${parsed.field}`,
      operation,
      mutationPayload: parsed,
    },
  })
  if (!guard.ok) return guard.response
  const input = reparse({ ...parsed, ...(guard.modifiedPayload ?? {}) })
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<TInput, TResult>(commandId, {
      input,
      ctx: {
        container,
        auth,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
        request: req,
      },
    })
    await guard.runAfterSuccess(result.id)
    return { result }
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const url = new URL(req.url)
  const query = accessScopeFieldPolicyListQuerySchema.safeParse({ entityId: url.searchParams.get('entityId') ?? undefined })
  if (!query.success) return invalidInput(query.error.issues)
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  return NextResponse.json({ items: await listFieldPolicyItems(em, auth.tenantId, query.data.entityId ?? null) })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const parsed = accessScopeFieldPolicyUpdateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  const outcome = await runFieldPolicyCommand<z.infer<typeof accessScopeFieldPolicyUpdateSchema>, FieldPolicyUpdateResult>(
    req,
    { ...auth, tenantId: auth.tenantId },
    'access_scopes.field_policies.update',
    'update',
    parsed.data,
    (value) => accessScopeFieldPolicyUpdateSchema.parse(value),
  )
  if (outcome instanceof Response) return outcome
  return NextResponse.json({ ok: true, ...outcome.result })
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const url = new URL(req.url)
  const body = await readJsonSafe<Record<string, unknown>>(req, {})
  const parsed = accessScopeFieldPolicyDeleteSchema.safeParse({
    entityId: url.searchParams.get('entityId') ?? undefined,
    field: url.searchParams.get('field') ?? undefined,
    ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}),
  })
  if (!parsed.success) return invalidInput(parsed.error.issues)
  const outcome = await runFieldPolicyCommand<z.infer<typeof accessScopeFieldPolicyDeleteSchema>, FieldPolicyDeleteResult>(
    req,
    { ...auth, tenantId: auth.tenantId },
    'access_scopes.field_policies.delete',
    'delete',
    parsed.data,
    (value) => accessScopeFieldPolicyDeleteSchema.parse(value),
  )
  if (outcome instanceof Response) return outcome
  return NextResponse.json({ ok: true, ...outcome.result })
}

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeFieldPolicy',
  pluralName: 'AccessScopeFieldPolicies',
  description: 'Field access policies for fields that bindings declare eligible. A field without a stored policy is visible and editable as before. A policy makes the field read-only, masked or hidden; the unlocking features (the declared lists plus access_scopes.fields.<entityId>.<field>.reveal|edit) resolve per company, so the same user can see a value in one company and a mask in another.',
  querySchema: accessScopeFieldPolicyListQuerySchema,
  listResponseSchema: accessScopeFieldPolicyListResponseSchema,
  update: {
    schema: accessScopeFieldPolicyUpdateSchema,
    responseSchema: z.object({
      ok: z.literal(true),
      id: z.string().uuid(),
      entityId: accessScopeFieldPolicyItemSchema.shape.entityId,
      field: z.string(),
      updatedAt: z.string(),
    }),
    description: 'Creates or replaces the policy of one eligible field. Regex mask rules are length-capped and rejected when they could backtrack catastrophically. Optimistic-locked on updatedAt (body field or the optimistic-lock header); a stale update answers 409.',
  },
  del: {
    schema: accessScopeFieldPolicyDeleteSchema,
    responseSchema: z.object({
      ok: z.literal(true),
      id: z.string().uuid(),
      entityId: z.string(),
      field: z.string(),
    }),
    description: 'Removes the policy of one field (the field becomes visible again). Accepts entityId and field as query parameters or in the body. Optimistic-locked on updatedAt; a stale delete answers 409.',
  },
})
