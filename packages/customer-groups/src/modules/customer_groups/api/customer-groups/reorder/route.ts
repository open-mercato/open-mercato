import { attachCustomerGroupOperation } from '../../../lib/writeOperation'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { CommandRuntimeContext, CommandBus } from '@open-mercato/shared/lib/commands'
import { customerGroupReorderSchema, type CustomerGroupReorderInput } from '../../../data/validators'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  resolveAuthorizedMultiOrgScope,
} from '../../../lib/authorizedOrgScope'

const logger = createLogger('customer_groups')

// Groups are tenant-scoped, but reordering rewrites tenant-wide priorities that
// affect customers across organizations, so we resolve the caller's organization
// scope and pass it to the command to enforce cross-org member and all-org checks.
const CUSTOMER_GROUP_RESOURCE_KIND = 'customer_groups.group'

// Upper bound on one reorder payload, enforced here rather than in the shared
// `customerGroupReorderSchema`: the command loads and rewrites every listed group
// inside one transaction, so an unbounded array is an unbounded write. The admin
// list sends at most one page (pageSize 100) of ids.
const REORDER_MAX_IDS = 500

const reorderRequestSchema = customerGroupReorderSchema.extend({
  ids: customerGroupReorderSchema.shape.ids.max(REORDER_MAX_IDS),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['customer_groups.groups.manage'] },
}

export async function POST(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(req)
    if (!auth) throw new CrudHttpError(401, { error: translate('customer_groups.errors.unauthorized', 'Unauthorized') })

    const rawOrganizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    const authorized = await resolveAuthorizedMultiOrgScope({
      container,
      scope: rawOrganizationScope,
      auth,
      request: req,
      translate,
      emptyScopeBehavior: 'forbidden',
    })
    const {
      tenantId,
      scope: organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds,
      scopedAuth,
    } = authorized

    const ctx: CommandRuntimeContext = {
      container,
      auth: scopedAuth,
      organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds,
      request: req,
    }

    const body = (await readJsonSafe<Record<string, unknown>>(req, {})) ?? {}
    assertExplicitBodyScopeMatches(body, {
      tenantId,
      organizationId,
      scope: organizationScope,
    })
    const parsedInput = reorderRequestSchema.safeParse({ ...body, tenantId })
    function invalidPayloadResponse() {
      return NextResponse.json(
        { error: translate('customer_groups.errors.invalid_input', 'Invalid input') },
        { status: 400 },
      )
    }

    if (!parsedInput.success) return invalidPayloadResponse()
    let input: CustomerGroupReorderInput = parsedInput.data

    const guardResult = await runRouteMutationGuards({
      container: ctx.container,
      req,
      auth: { tenantId, organizationId, userId: auth.sub },
      input: {
        resourceKind: CUSTOMER_GROUP_RESOURCE_KIND,
        resourceId: tenantId,
        operation: 'custom',
        mutationPayload: input,
      },
      legacyOperation: 'custom',
    })
    if (!guardResult.ok) {
      return guardResult.response
    }
    if (guardResult.modifiedPayload) {
      const updated = reorderRequestSchema.safeParse({ ...guardResult.modifiedPayload, tenantId })
      if (!updated.success) return invalidPayloadResponse()
      input = updated.data
    }

    const commandBus = ctx.container.resolve('commandBus') as CommandBus
    const { logEntry } = await commandBus.execute('customer_groups.groups.reorder', { input, ctx })

    await guardResult.runAfterSuccess()

    const response = NextResponse.json({ ok: true })
    attachCustomerGroupOperation(response, logEntry)
    return response
  } catch (err) {
    if (isCrudHttpError(err)) {
      return buildCrudErrorResponse(err)
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    logger.error('customer_groups.groups.reorder failed', { err })
    getTelemetryRuntime()?.reportError(err, { module: 'customer_groups', code: 'customer_groups.reorder_failed' })
    return NextResponse.json(
      { error: translate('customer_groups.errors.reorder_failed', 'Failed to reorder customer groups') },
      { status: 500 },
    )
  }
}

const reorderOkResponseSchema = z.object({ ok: z.boolean() })
const reorderErrorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'CustomerGroups',
  summary: 'Reorder customer groups',
  methods: {
    POST: {
      summary: 'Reorder customer groups',
      description:
        'Rewrites CustomerGroup.priority for the given ordered list of ids (at most 500) inside one transaction. When the list covers every group in the tenant, priorities are renumbered in gaps of 10; otherwise the listed groups are reordered among the priority values they already hold and unlisted groups are left untouched.',
      requestBody: { contentType: 'application/json', schema: reorderRequestSchema },
      responses: [{ status: 200, description: 'Groups reordered', schema: reorderOkResponseSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: reorderErrorSchema },
        { status: 401, description: 'Unauthorized', schema: reorderErrorSchema },
        { status: 403, description: 'Changing customer group priority requires access to all organizations', schema: reorderErrorSchema },
        { status: 409, description: 'Group has members outside the caller organization scope, or priority conflict', schema: reorderErrorSchema },
        { status: 500, description: 'Unexpected failure', schema: reorderErrorSchema },
      ],
    },
  },
}
