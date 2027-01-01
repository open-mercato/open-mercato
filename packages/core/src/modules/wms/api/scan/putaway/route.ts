import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { assertCommandFeatures } from '../../../commands/featureGuard'
import { putawayTaskCompleteSchema, scanPutawaySchema } from '../../../data/validators'
import { PUTAWAY_EXECUTION_FEATURES } from '../../../lib/putaway'
import { resolveScanPutawayCommandInput } from '../../../lib/scanResolve'
import { executeWmsCustomPostRoute } from '../../inventory/helpers'

const logger = createLogger('wms')

export const metadata = {
  // Same OR floor ACL as putaway-tasks/:id/complete (`wms.manage_putaway` or
  // `wms.adjust_inventory`), enforced before task/location lookup and in the command.
  POST: { requireAuth: true },
}

const successSchema = z.object({
  ok: z.literal(true),
  movementId: z.string().uuid(),
})
const errorSchema = z.object({ error: z.string() })

export async function POST(request: Request) {
  try {
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(request)
    if (!auth?.tenantId) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    const organizationScope = await resolveOrganizationScopeForRequest({
      container,
      auth,
      request,
    })
    const organizationId = resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? null
    const authCtx: CommandRuntimeContext = {
      container,
      auth,
      organizationScope,
      selectedOrganizationId: organizationId,
      organizationIds: organizationScope?.filterIds ?? (organizationId ? [organizationId] : null),
      request,
    }
    await assertCommandFeatures(authCtx, PUTAWAY_EXECUTION_FEATURES, {
      tenantId: auth.tenantId,
      organizationId,
    })
    if (!organizationId) {
      throw new CrudHttpError(400, { error: 'organization_scope_required' })
    }
    const body = await readJsonSafe<Record<string, unknown>>(request, {})
    const parsed = scanPutawaySchema.parse(body)
    if (parsed.tenantId !== auth.tenantId && !auth.isSuperAdmin) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    // Scope organization from auth/session — never trust body organizationId for
    // task/location resolve (same contract as scan/receive and resolve-location/lot).
    const scoped = {
      ...parsed,
      tenantId: auth.tenantId,
      organizationId,
    }
    // Isolate read-only scan resolution from the command's EntityManager identity map.
    const em = (container.resolve('em') as EntityManager).fork()
    const commandInput = await resolveScanPutawayCommandInput(em, scoped)
    const scopedRequest = new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(commandInput),
    })
    return executeWmsCustomPostRoute({
      request: scopedRequest,
      routePath: 'wms/scan/putaway',
      inputSchema: putawayTaskCompleteSchema,
      stampAuthenticatedActor: true,
      commandId: 'wms.putaway-tasks.complete',
      requiredFeatureSets: PUTAWAY_EXECUTION_FEATURES,
      resolvedContext: {
        container,
        auth,
        ctx: authCtx,
        featureCheckDone: true,
      },
      describeResource: (input) => ({
        resourceKind: 'wms.putawayTask',
        resourceId: input.id,
      }),
      mapSuccess: (result: { movementId: string }) => ({
        ok: true,
        movementId: result.movementId,
      }),
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: 'Validation failed', details: error.issues }, { status: 400 })
    }
    logger.error('scan putaway failed', { err: error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Scan-assisted putaway complete',
  methods: {
    POST: {
      summary: 'Complete putaway from scanned target location code',
      description:
        'Resolves the scanned target location code, then executes the same command path as POST /api/wms/putaway-tasks/:id/complete. Organization is taken from the authenticated session scope, not the request body. Callers with `wms.manage_putaway` may complete any task in organization scope; callers with `wms.adjust_inventory` may complete only tasks assigned to themselves. Audit attribution uses the authenticated staff user or API key. The request still requires `performedBy` for compatibility.',
      requestBody: { contentType: 'application/json', schema: scanPutawaySchema },
      responses: [{ status: 200, description: 'Putaway completed', schema: successSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Task or location not found', schema: errorSchema },
        { status: 409, description: 'Invalid putaway state or insufficient stock', schema: errorSchema },
        { status: 422, description: 'Invalid or inactive location', schema: errorSchema },
      ],
    },
  },
}
