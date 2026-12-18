import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager, EntityName } from '@mikro-orm/postgresql'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { findAndCountWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AssistedSellingThread } from '../../data/entities'
import {
  assistedSellingThreadListQuerySchema,
  assistedSellingThreadOpenRequestSchema,
} from '../../data/validators'
import { resolveAssistedSellingOrganizationIds } from '../../lib/organizationScope'
import { resolveCartService, type AssistedSellingCartSummary } from '../../lib/cartAccess'
import {
  ASSISTED_SELLING_THREAD_OPEN_FEATURES,
  openThreadCommand,
  type AssistedSellingThreadOpenInput,
  type AssistedSellingThreadOpenResult,
} from '../../commands/threads'
import { ASSISTED_SELLING_THREAD_RESOURCE_KIND } from '../../commands/shared'

const logger = createLogger('assisted_selling').child({ component: 'api' })

const DEFAULT_PAGE_SIZE = 25

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['assisted_selling.threads.view'] },
  POST: { requireAuth: true, requireFeatures: ASSISTED_SELLING_THREAD_OPEN_FEATURES },
}

type RouteContext = {
  auth?: AuthContext
}

type CustomerNameRow = { id: string; tenantId: string; organizationId: string; deletedAt?: Date | null; displayName?: string | null }

type CallerContext = {
  container: AppContainer
  auth: NonNullable<AuthContext>
  userId: string
  tenantId: string
  organizationIds: string[] | null
}

async function resolveCaller(req: Request, routeCtx: RouteContext | undefined): Promise<CallerContext> {
  const auth = routeCtx?.auth ?? null
  if (!auth?.sub || !auth.tenantId) {
    throw new CrudHttpError(401, { error: 'assisted_selling.errors.unauthorized' })
  }
  const container = await createRequestContainer()
  const organizationIds = await resolveAssistedSellingOrganizationIds({ container, auth, request: req })
  return { container, auth, userId: auth.sub, tenantId: auth.tenantId, organizationIds }
}

async function respondWithError(err: unknown, fallbackKey: string, code: string) {
  const { translate } = await resolveTranslations()
  if (isCrudHttpError(err)) {
    return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status })
  }
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('assisted_selling.errors.invalidInput', 'Invalid input'), issues: err.issues },
      { status: 400 },
    )
  }
  logger.error(`${code} failed`, { err })
  getTelemetryRuntime()?.reportError(err, { module: 'assisted_selling', code })
  return NextResponse.json({ error: translate(fallbackKey) }, { status: 500 })
}

async function resolveCustomerNames(
  container: AppContainer,
  em: EntityManager,
  tenantId: string,
  decryptionOrganizationId: string | null,
  customerIds: string[],
  organizationIds: string[],
): Promise<Map<string, string | null>> {
  if (customerIds.length === 0 || organizationIds.length === 0) return new Map()
  const customerEntity = tryResolve<EntityName<CustomerNameRow>>(container, 'CustomerEntity')
  if (!customerEntity) return new Map()
  const customers = await findWithDecryption(
    em,
    customerEntity,
    { id: { $in: customerIds }, tenantId, organizationId: { $in: organizationIds }, deletedAt: null },
    { fields: ['id', 'displayName'] },
    { tenantId, organizationId: decryptionOrganizationId },
  )
  return new Map(customers.map((customer) => [customer.id, customer.displayName ?? null]))
}

async function resolveAssigneeNames(
  em: EntityManager,
  tenantId: string,
  decryptionOrganizationId: string | null,
  assigneeIds: string[],
): Promise<Map<string, string | null>> {
  if (assigneeIds.length === 0) return new Map()
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: assigneeIds }, tenantId },
    { fields: ['id', 'name'] },
    { tenantId, organizationId: decryptionOrganizationId },
  )
  return new Map(users.map((user) => [user.id, user.name?.trim() || null]))
}

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0)))
}

export async function GET(req: Request, routeCtx?: RouteContext) {
  try {
    const { container, userId, tenantId, organizationIds } = await resolveCaller(req, routeCtx)
    const url = new URL(req.url)
    const query = assistedSellingThreadListQuerySchema.parse(Object.fromEntries(url.searchParams.entries()))
    const page = query.page ?? 1
    const pageSize = query.pageSize ?? DEFAULT_PAGE_SIZE

    if (Array.isArray(organizationIds) && organizationIds.length === 0) {
      return NextResponse.json({ items: [], total: 0, page, pageSize })
    }

    const where: Record<string, unknown> = { tenantId, deletedAt: null }
    if (Array.isArray(organizationIds)) where.organizationId = { $in: organizationIds }
    if (query.storeId) where.storeId = query.storeId
    if (query.status) where.status = query.status
    if (query.assignedActorId === 'unassigned') where.assignedActorId = null
    else if (query.assignedActorId === 'me') where.assignedActorId = userId
    else if (query.assignedActorId) where.assignedActorId = query.assignedActorId
    if (parseBooleanToken(query.hasLiveProposals) === true) where.liveProposalCount = { $gt: 0 }

    const decryptionOrganizationId = Array.isArray(organizationIds) && organizationIds.length === 1 ? organizationIds[0] : null
    const em = container.resolve<EntityManager>('em').fork()
    const [rows, total] = await findAndCountWithDecryption(
      em,
      AssistedSellingThread,
      where,
      { orderBy: { lastActivityAt: 'DESC', id: 'DESC' }, limit: pageSize, offset: (page - 1) * pageSize },
      { tenantId, organizationId: decryptionOrganizationId },
    )

    const [customerNames, assigneeNames] = await Promise.all([
      resolveCustomerNames(container, em, tenantId, decryptionOrganizationId, uniqueIds(rows.map((row) => row.customerId)), uniqueIds(rows.map((row) => row.organizationId))),
      resolveAssigneeNames(em, tenantId, decryptionOrganizationId, uniqueIds(rows.map((row) => row.assignedActorId))),
    ])

    return NextResponse.json({
      items: rows.map((thread) => ({
        id: thread.id,
        organizationId: thread.organizationId,
        storeId: thread.storeId,
        buyerCartId: thread.buyerCartId,
        customerId: thread.customerId ?? null,
        customerName: thread.customerId ? customerNames.get(thread.customerId) ?? null : null,
        customerUserId: thread.customerUserId ?? null,
        status: thread.status,
        modeSnapshot: thread.modeSnapshot,
        assignedActorId: thread.assignedActorId ?? null,
        assignedActorName: thread.assignedActorId ? assigneeNames.get(thread.assignedActorId) ?? null : null,
        liveProposalCount: thread.liveProposalCount,
        lastActivityAt: thread.lastActivityAt.toISOString(),
        closedAt: thread.closedAt ? thread.closedAt.toISOString() : null,
        createdAt: thread.createdAt.toISOString(),
        updatedAt: thread.updatedAt.toISOString(),
      })),
      total,
      page,
      pageSize,
    })
  } catch (err) {
    return respondWithError(err, 'assisted_selling.errors.list_failed', 'assisted_selling.threads.list')
  }
}

async function readBasketForCaller(caller: CallerContext, cartId: string): Promise<AssistedSellingCartSummary> {
  const cartService = resolveCartService(caller.container)
  if (!cartService?.getForOrganizations) {
    throw new CrudHttpError(503, {
      error: 'assisted_selling.errors.cart_read_unavailable',
      code: 'cart_read_unavailable',
    })
  }
  const cart = await cartService.getForOrganizations({
    tenantId: caller.tenantId,
    organizationIds: caller.organizationIds,
    cartId,
  })
  if (!cart || cart.tenantId !== caller.tenantId || cart.kind !== 'basket') {
    throw new CrudHttpError(404, { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' })
  }
  return cart
}

export async function POST(req: Request, routeCtx?: RouteContext) {
  try {
    const caller = await resolveCaller(req, routeCtx)
    const parsed = assistedSellingThreadOpenRequestSchema.parse(await readJsonSafe<unknown>(req, {}))
    const cart = await readBasketForCaller(caller, parsed.cartId)

    const guarded = await runRouteMutationGuards({
      container: caller.container,
      req,
      auth: { userId: caller.userId, tenantId: caller.tenantId, organizationId: cart.organizationId },
      input: {
        resourceKind: ASSISTED_SELLING_THREAD_RESOURCE_KIND,
        resourceId: null,
        operation: 'create',
        mutationPayload: { ...parsed },
      },
    })
    if (!guarded.ok) return guarded.response

    const body = guarded.modifiedPayload
      ? assistedSellingThreadOpenRequestSchema.parse({ ...parsed, ...guarded.modifiedPayload })
      : parsed

    const ctx: CommandRuntimeContext = {
      container: caller.container,
      auth: caller.auth,
      organizationScope: null,
      selectedOrganizationId: cart.organizationId,
      organizationIds: caller.organizationIds,
      request: req,
    }
    const commandBus = caller.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute<AssistedSellingThreadOpenInput, AssistedSellingThreadOpenResult>(
      openThreadCommand.id,
      {
        input: {
          tenantId: caller.tenantId,
          cartId: body.cartId,
          message: body.message,
        },
        ctx,
      },
    )

    await guarded.runAfterSuccess()

    return NextResponse.json({ ok: true, result }, { status: 201 })
  } catch (err) {
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    return respondWithError(err, 'assisted_selling.errors.unexpected', 'assisted_selling.threads.open')
  }
}

const errorSchema = z.object({ error: z.string(), code: z.string().optional() }).passthrough()

const threadRowSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  storeId: z.string().uuid(),
  buyerCartId: z.string().uuid(),
  customerId: z.string().uuid().nullable(),
  customerName: z.string().nullable(),
  customerUserId: z.string().uuid().nullable(),
  status: z.enum(['open', 'closed']),
  modeSnapshot: z.string(),
  assignedActorId: z.string().uuid().nullable(),
  assignedActorName: z.string().nullable(),
  liveProposalCount: z.number(),
  lastActivityAt: z.string(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const openResultSchema = z.object({
  ok: z.literal(true),
  result: z.object({
    threadId: z.string().uuid(),
    organizationId: z.string().uuid(),
    storeId: z.string().uuid(),
    buyerCartId: z.string().uuid(),
    customerId: z.string().uuid().nullable(),
    customerUserId: z.string().uuid().nullable(),
    status: z.string(),
    modeSnapshot: z.string(),
    liveProposalCount: z.number(),
    lastActivityAt: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    participantId: z.string().uuid(),
    messageId: z.string().uuid().nullable(),
  }),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Assisted Selling',
  summary: 'Selling conversations (threads)',
  methods: {
    GET: {
      summary: 'List selling conversations',
      description:
        "Lists threads within the caller's organizations, newest activity first. Filters: storeId, status, assignedActorId (a user id, `me` or `unassigned`) and hasLiveProposals (`true` keeps threads with a live proposal). pageSize is at most 100.",
      query: assistedSellingThreadListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'A page of threads',
          schema: z.object({ items: z.array(threadRowSchema), total: z.number(), page: z.number(), pageSize: z.number() }),
        },
      ],
      errors: [
        { status: 400, description: 'Invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing assisted_selling.threads.view', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable', schema: errorSchema },
      ],
    },
    POST: {
      summary: 'Open a conversation about a basket',
      description:
        "Staff opens a conversation about a basket in the caller's organizations. The thread takes the basket's organization. Requires the store's mode to be `rep`. Without a non-blank `message` no message is written and `messageId` is null.",
      requestBody: { contentType: 'application/json', schema: assistedSellingThreadOpenRequestSchema },
      responses: [{ status: 201, description: 'The opened thread', schema: openResultSchema }],
      errors: [
        { status: 400, description: 'Invalid body, or store_required for a basket without a store', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing a required feature in the basket organization', schema: errorSchema },
        { status: 404, description: "Basket not found within the caller's organizations, or a proposal cart", schema: errorSchema },
        { status: 409, description: 'cart_not_active, thread_already_open (body carries threadId) or assisted_selling_unavailable', schema: errorSchema },
        { status: 503, description: 'organization_scope_unavailable or cart_read_unavailable', schema: errorSchema },
      ],
    },
  },
}
