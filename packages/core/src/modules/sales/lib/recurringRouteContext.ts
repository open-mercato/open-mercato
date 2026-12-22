import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { E } from '#generated/entities.ids.generated'
import { SalesOrder } from '../data/entities'

const logger = createLogger('sales').child({ component: 'recurring-routes' })

export type RecurringRouteHandlerContext = {
  params?: Promise<{ id?: string }> | { id?: string }
  auth?: AuthContext | null
}

export type RecurringOrderRouteContext = {
  container: AwilixContainer
  em: EntityManager
  auth: NonNullable<AuthContext>
  order: SalesOrder
  scope: { tenantId: string; organizationId: string }
  ctx: CommandRuntimeContext
  rbac: RbacService
}

const paramsSchema = z.object({ id: z.string().uuid() })

/**
 * Resolves an order-scoped recurring route once per request: the dispatcher's auth, one request
 * container, the order inside the caller's visible organizations (404 otherwise, including a
 * record-level read denial), and the required features checked in the order's own organization.
 */
export async function resolveRecurringOrderRoute(
  req: Request,
  handlerContext: RecurringRouteHandlerContext,
  requiredFeatures: string[],
): Promise<RecurringOrderRouteContext> {
  const { translate } = await resolveTranslations()
  const { id } = paramsSchema.parse((await handlerContext.params) ?? {})
  const auth = handlerContext.auth ?? (await getAuthFromRequest(req))
  if (!auth?.tenantId || !auth.sub) {
    throw new CrudHttpError(401, { error: translate('sales.documents.errors.unauthorized', 'Unauthorized') })
  }
  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const orgFilter = resolveOrganizationScopeFilter(organizationScope, auth)
  const em = (container.resolve('em') as EntityManager).fork()
  const order = await findOneWithDecryption(
    em,
    SalesOrder,
    { id, tenantId: auth.tenantId, deletedAt: null, ...orgFilter.where },
    {},
    { tenantId: auth.tenantId, organizationId: orgFilter.rbacOrganizationId ?? undefined },
  )
  const missing = () => notFound(translate('sales.documents.detail.notFound', 'Document not found.'))
  if (!order) throw missing()
  const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth })
  if (!(await recordAccess.canRead(E.sales.sales_order, order.id))) throw missing()
  const scope = { tenantId: order.tenantId, organizationId: order.organizationId }
  const rbac = container.resolve('rbacService') as RbacService
  if (requiredFeatures.length && !(await rbac.userHasAllFeatures(auth.sub, requiredFeatures, scope))) {
    throw new CrudHttpError(403, { error: translate('sales.documents.errors.forbidden', 'Forbidden') })
  }
  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope,
    selectedOrganizationId: order.organizationId,
    organizationIds: [order.organizationId],
    request: req,
  }
  return { container, em, auth, order, scope, ctx, rbac }
}

export async function recurringRouteError(error: unknown, code: string): Promise<Response> {
  if (isCrudHttpError(error)) return NextResponse.json(error.body, { status: error.status })
  const rejection = getCommandInterceptorHttpRejection(error)
  if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
  const { translate } = await resolveTranslations()
  if (error instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('sales.recurring.errors.invalidRequest', 'The request is not valid.'), issues: error.issues },
      { status: 400 },
    )
  }
  logger.error('Recurring order route failed', { code, err: error })
  reportTelemetryError(error, { module: 'sales', code })
  return NextResponse.json({ error: translate('sales.recurring.errors.unexpected', 'Something went wrong. Try again.') }, { status: 500 })
}
