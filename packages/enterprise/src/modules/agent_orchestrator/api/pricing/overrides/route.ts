import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { pricingOverrideCreateSchema } from '../../../data/validators'
import {
  CREATE_PRICING_OVERRIDE_COMMAND_ID,
  RETIRE_PRICING_OVERRIDE_COMMAND_ID,
  hasPricingOverrideWriteAccess,
  type CreatePricingOverrideInput,
  type RetirePricingOverrideInput,
} from '../../../commands/pricing'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Tenant price overrides: POST adds a new price VERSION for a model (never an
 * in-place edit — past run costs stay reproducible); DELETE `?id=` retires one
 * version so the next source in the chain takes over. Both run as undoable,
 * audited commands. Overrides price every organization's runs, so both need
 * `pricing.manage` in every organization of the tenant; retiring honours the
 * optimistic-lock header against the version's `updatedAt`.
 */

type HandlerContext = { auth?: AuthContext | null }
export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['agent_orchestrator.pricing.manage'] },
}

async function commandContext(req: Request, handlerCtx: HandlerContext) {
  const auth = handlerCtx.auth ?? null
  if (!auth) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!auth.tenantId) return { error: NextResponse.json({ error: 'A tenant scope is required' }, { status: 400 }) }
  const container = await createRequestContainer()
  if (!(await hasPricingOverrideWriteAccess(container, auth, auth.tenantId))) {
    return { error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  }
  let organizationId: string | null
  try {
    organizationId = await resolveRequestOrganizationId({ req, auth, container })
  } catch (err) {
    if (isCrudHttpError(err)) return { error: await crudHttpErrorResponse(err) }
    throw err
  }
  if (!organizationId) {
    const { translate } = await resolveTranslations()
    return { error: NextResponse.json({ error: translate('agent_orchestrator.pricing.errors.organizationRequired') }, { status: 400 }) }
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth: { ...auth, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request: req,
  }
  return { auth, container, ctx, tenantId: auth.tenantId, organizationId }
}

export async function POST(req: Request, handlerCtx: HandlerContext = {}) {
  const scope = await commandContext(req, handlerCtx)
  if ('error' in scope) return scope.error
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = pricingOverrideCreateSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ error: 'Invalid price override', details: parsed.error.issues }, { status: 400 })
  const commandBus = scope.container.resolve('commandBus') as CommandBus
  try {
    const { result } = await commandBus.execute<CreatePricingOverrideInput, { id: string }>(CREATE_PRICING_OVERRIDE_COMMAND_ID, {
      input: { ...parsed.data, tenantId: scope.tenantId, organizationId: scope.organizationId },
      ctx: scope.ctx,
    })
    return NextResponse.json(result, { status: 201 })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

export async function DELETE(req: Request, handlerCtx: HandlerContext = {}) {
  const scope = await commandContext(req, handlerCtx)
  if ('error' in scope) return scope.error
  const id = new URL(req.url).searchParams.get('id')
  if (!id || !z.string().uuid().safeParse(id).success) return NextResponse.json({ error: 'A valid id is required' }, { status: 400 })
  const commandBus = scope.container.resolve('commandBus') as CommandBus
  try {
    const { result } = await commandBus.execute<RetirePricingOverrideInput, { id: string }>(RETIRE_PRICING_OVERRIDE_COMMAND_ID, {
      input: { id, tenantId: scope.tenantId, organizationId: scope.organizationId },
      ctx: scope.ctx,
    })
    return NextResponse.json({ id: result.id })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Model price overrides',
  methods: {
    POST: {
      summary: 'Add a tenant price version for a model',
      description:
        'Creates a new tenant override version (negotiated discount, regional price, or a model not yet in the public catalogs). Rules are per-1M decimal strings per meter with optional context-threshold, service-tier and region conditions; a standard input and output rule are required. Runs priced from effectiveFrom on use it. Requires agent_orchestrator.pricing.manage in every organization of the tenant (or super admin).',
      requestBody: { contentType: 'application/json', schema: pricingOverrideCreateSchema },
      responses: [{ status: 201, description: 'Created', schema: z.object({ id: z.string().uuid() }) }],
      errors: [
        { status: 400, description: 'Invalid override', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.pricing.manage in some organization of the tenant', schema: errorSchema },
      ],
    },
    DELETE: {
      summary: 'Retire a tenant price version',
      description: 'Soft-deletes one override version (`?id=`); the next price source takes over for new runs. Undoable. Send the version updatedAt from GET /pricing/history in the x-om-ext-optimistic-lock-expected-updated-at header to reject a stale retire with 409. Requires agent_orchestrator.pricing.manage in every organization of the tenant (or super admin); only super administrators may retire legacy tenant-wide overrides.',
      responses: [{ status: 200, description: 'Retired', schema: z.object({ id: z.string().uuid() }) }],
      errors: [
        { status: 400, description: 'Missing id', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.pricing.manage in some organization of the tenant or non-superadmin retiring a legacy tenant-wide override', schema: errorSchema },
        { status: 404, description: 'Not found', schema: errorSchema },
        { status: 409, description: 'The version changed since it was read', schema: errorSchema },
      ],
    },
  },
}
