import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createCrudOpenApiFactory } from '@open-mercato/shared/lib/openapi/crud'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeReportingLineApiClearSchema,
  accessScopeReportingLineApiSetSchema,
  accessScopeReportingLineListQuerySchema,
  accessScopeReportingLineListResponseSchema,
  accessScopeReportingLineSourceSchema,
} from '../../data/validators'
import {
  listReportingLines,
  readReportingCaps,
  type ReportingCapsConfigService,
} from '../../services/reportingLines'
import {
  ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND,
  type ReportingLineChangeResult,
} from '../../commands/reportingLines'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.view'] },
  PUT: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.manage'] },
  POST: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.manage'] },
}

type RouteAuth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

async function tenantRequired(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
}

async function invalidInput(issues: z.ZodIssue[]): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('access_scopes.errors.invalidReportingLine', 'Invalid reporting line.'),
    issues: issues.map((issue) => ({ path: issue.path, message: issue.message })),
  }, { status: 400 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const url = new URL(req.url)
  const query = accessScopeReportingLineListQuerySchema.safeParse({
    userId: url.searchParams.get('userId') ?? undefined,
    managerUserId: url.searchParams.get('managerUserId') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!query.success) return invalidInput(query.error.issues)
  const container = await createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  const { items, total } = await listReportingLines(em, auth.tenantId, query.data)
  const caps = await readReportingCaps(tryResolve<ReportingCapsConfigService>(container, 'moduleConfigService'), auth.tenantId)
  return NextResponse.json({
    items,
    total,
    page: query.data.page,
    pageSize: query.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / query.data.pageSize)),
    caps,
  })
}

async function runReportingCommand(
  req: Request,
  auth: RouteAuth,
  commandId: 'access_scopes.reporting_lines.set' | 'access_scopes.reporting_lines.clear',
  operation: 'update' | 'delete',
  input: { userId: string } & Record<string, unknown>,
  reparse: (value: unknown) => { userId: string } & Record<string, unknown>,
): Promise<Response> {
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
    auth: { userId: auth.sub, tenantId: auth.tenantId ?? '', organizationId },
    input: {
      resourceKind: ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND,
      resourceId: input.userId,
      operation,
      mutationPayload: input,
    },
  })
  if (!guard.ok) return guard.response
  const commandInput = reparse({ ...input, ...(guard.modifiedPayload ?? {}) })
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<typeof commandInput, ReportingLineChangeResult>(commandId, {
      input: commandInput,
      ctx: {
        container,
        auth,
        organizationScope: null,
        selectedOrganizationId: null,
        organizationIds: null,
        request: req,
      },
    })
    if (result.id) await guard.runAfterSuccess(result.id)
    return NextResponse.json({
      ok: true,
      id: result.id,
      userId: result.userId,
      managerUserId: result.managerUserId,
      source: result.source,
      updatedAt: result.updatedAt,
      changed: result.changed,
    })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

async function setManager(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const parsed = accessScopeReportingLineApiSetSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runReportingCommand(
    req,
    auth,
    'access_scopes.reporting_lines.set',
    'update',
    parsed.data,
    (value) => accessScopeReportingLineApiSetSchema.parse(value),
  )
}

export async function PUT(req: Request) {
  return setManager(req)
}

export async function POST(req: Request) {
  return setManager(req)
}

export async function DELETE(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const url = new URL(req.url)
  const body = await readJsonSafe<Record<string, unknown>>(req, {})
  const parsed = accessScopeReportingLineApiClearSchema.safeParse({
    ...(body && typeof body === 'object' ? body : {}),
    userId: (body as { userId?: unknown } | null)?.userId ?? url.searchParams.get('userId') ?? undefined,
    updatedAt: (body as { updatedAt?: unknown } | null)?.updatedAt ?? url.searchParams.get('updatedAt') ?? undefined,
  })
  if (!parsed.success) return invalidInput(parsed.error.issues)
  return runReportingCommand(
    req,
    auth,
    'access_scopes.reporting_lines.clear',
    'delete',
    parsed.data,
    (value) => accessScopeReportingLineApiClearSchema.parse(value),
  )
}

const changeResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string().uuid().nullable(),
  userId: z.string().uuid(),
  managerUserId: z.string().uuid().nullable(),
  source: accessScopeReportingLineSourceSchema.nullable(),
  updatedAt: z.string().nullable(),
  changed: z.boolean(),
})

const reportingErrors = [
  { status: 404, description: 'The user or the manager does not exist in the tenant.' },
  { status: 409, description: 'Stale updatedAt (optimistic lock).' },
  { status: 422, description: 'ACCESS_SCOPE_REPORTING_CYCLE, ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED or ACCESS_SCOPE_REPORTING_REACH_EXCEEDED.' },
]

const createOpenApi = createCrudOpenApiFactory({ defaultTag: 'Access Scopes' })

export const openApi = createOpenApi({
  resourceName: 'AccessScopeReportingLine',
  pluralName: 'AccessScopeReportingLines',
  description: 'Reporting lines (user to manager) per tenant. Every change maintains the reporting closure in one transaction, rejects cycles (422 ACCESS_SCOPE_REPORTING_CYCLE) and enforces the tenant depth cap (422 ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED) and reach cap (422 ACCESS_SCOPE_REPORTING_REACH_EXCEEDED). Without lines, access is unchanged.',
  querySchema: accessScopeReportingLineListQuerySchema,
  listResponseSchema: accessScopeReportingLineListResponseSchema,
  create: {
    schema: accessScopeReportingLineApiSetSchema,
    responseSchema: changeResponseSchema,
    status: 200,
    description: 'Sets the manager of a user (same as PUT).',
    errors: reportingErrors,
  },
  update: {
    schema: accessScopeReportingLineApiSetSchema,
    responseSchema: changeResponseSchema,
    description: 'Sets the manager of a user. Optimistic-locked on updatedAt (body field or the optimistic-lock header); a stale update answers 409.',
    errors: reportingErrors,
  },
  del: {
    schema: accessScopeReportingLineApiClearSchema,
    responseSchema: changeResponseSchema,
    description: 'Clears the manager of a user (userId in the body or query). Optimistic-locked on updatedAt; a stale delete answers 409.',
    errors: reportingErrors,
  },
})
