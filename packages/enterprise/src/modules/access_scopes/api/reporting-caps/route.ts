import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  accessScopeReportingCapsResponseSchema,
  accessScopeReportingCapsUpdateSchema,
} from '../../data/validators'
import { loadReportingCapsState, serializeReportingCaps } from '../../services/reportingCaps'
import {
  ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND,
  requireReportingCapsStore,
  type ReportingCapsUpdateResult,
} from '../../commands/reportingCaps'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.view'] },
  PUT: { requireAuth: true, requireFeatures: ['access_scopes.hierarchy.manage'] },
}

async function tenantRequired(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
}

async function invalidInput(issues: z.ZodIssue[]): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({
    error: translate('access_scopes.errors.invalidReportingCaps', 'Enter whole numbers within the allowed limits.'),
    issues: issues.map((issue) => ({ path: issue.path, message: issue.message })),
  }, { status: 400 })
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const container = await createRequestContainer()
  try {
    const store = await requireReportingCapsStore({ container })
    return NextResponse.json(serializeReportingCaps(await loadReportingCapsState(store, auth.tenantId)))
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) return tenantRequired()
  const parsed = accessScopeReportingCapsUpdateSchema.safeParse(await readJsonSafe(req, {}))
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
      resourceKind: ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND,
      resourceId: auth.tenantId,
      operation: 'update',
      mutationPayload: parsed.data,
    },
  })
  if (!guard.ok) return guard.response
  const reparsed = accessScopeReportingCapsUpdateSchema.safeParse({ ...parsed.data, ...(guard.modifiedPayload ?? {}) })
  if (!reparsed.success) return invalidInput(reparsed.error.issues)
  const commandBus = container.resolve<CommandBus>('commandBus')
  try {
    const { result } = await commandBus.execute<typeof reparsed.data, ReportingCapsUpdateResult>(
      'access_scopes.reporting_caps.update',
      {
        input: reparsed.data,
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
    await guard.runAfterSuccess(auth.tenantId)
    return NextResponse.json({ ok: true, ...serializeReportingCaps(result) })
  } catch (error) {
    if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(error)
    if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    throw error
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Reporting hierarchy limits',
  methods: {
    GET: {
      summary: 'Read the tenant reporting hierarchy limits',
      description: 'Returns the depth cap and reach cap applied to subordinate rules, with the defaults and the allowed maximums.',
      responses: [{ status: 200, description: 'Current limits', schema: accessScopeReportingCapsResponseSchema }],
      errors: [
        { status: 400, description: 'Missing tenant context', schema: errorSchema },
        { status: 503, description: 'Module configuration is unavailable', schema: errorSchema },
      ],
    },
    PUT: {
      summary: 'Change the tenant reporting hierarchy limits',
      description: 'Sets the depth cap and reach cap. Lowering a cap never widens access: managers above the new reach cap keep a capped set of reports. Invalidates the cached reach and row-access decisions of the tenant. Optimistic-locked on updatedAt (body field or the optimistic-lock header); a stale update answers 409.',
      requestBody: { contentType: 'application/json', schema: accessScopeReportingCapsUpdateSchema },
      responses: [{
        status: 200,
        description: 'Limits saved',
        schema: accessScopeReportingCapsResponseSchema.extend({ ok: z.literal(true) }),
      }],
      errors: [
        { status: 400, description: 'Invalid limits or missing tenant context', schema: errorSchema },
        { status: 409, description: 'Stale updatedAt (optimistic lock)', schema: errorSchema },
        { status: 503, description: 'Module configuration is unavailable', schema: errorSchema },
      ],
    },
  },
}
