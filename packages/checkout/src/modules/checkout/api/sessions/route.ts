import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestText,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi/types'
import {
  CHECKOUT_SESSION_RESOURCE_KIND,
  createSessionCommand,
  type CheckoutSessionCreateCommandInput,
  type CheckoutSessionCreateResult,
} from '../../commands/session'
import { findAndCountWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink, CheckoutSession } from '../../data/entities'
import {
  checkoutSessionCreateSchema,
  checkoutSessionListQuerySchema,
  type CheckoutSessionCreateInput,
} from '../../data/validators'
import { CHECKOUT_CART_TOKEN_HEADER, readCheckoutCartRef } from '../../lib/cartCheckoutView'
import { buildBuyerCommandContext, checkoutSessionRateLimitMessage, type RequestContainer } from '../../lib/currentSessionWrite'
import { resolveRequestStoreScope } from '../../lib/cartSessionConsistency'
import {
  buildCheckoutCartScopedRateLimitKey,
  buildCheckoutLinkScopedRateLimitKey,
  checkoutSessionCreateRateLimitConfig,
  enforceCheckoutRateLimit,
} from '../../lib/rateLimiter'
import { checkoutSessionNotFoundResponse, toCheckoutSessionErrorResponse } from '../../lib/sessionRouteErrors'
import { toCheckoutSessionView } from '../../lib/sessionView'
import { requireAdminContext, userHasCheckoutFeature } from '../helpers'
import { checkoutTag } from '../openapi'
import {
  buyerWriteErrorDocs,
  checkoutSessionErrorDocSchema,
  checkoutSessionListDocSchema,
  checkoutSessionViewDocSchema,
} from './openapi'

const MAX_CART_TOKEN_LENGTH = 512

export const metadata = {
  path: '/checkout/sessions',
  GET: { requireAuth: true, requireFeatures: ['checkout.sessions.view'] },
  POST: { requireAuth: false },
}

const CREATE_NAMESPACE = 'checkout-session-create'

function readCartToken(request: Request): string | null {
  const value = request.headers.get(CHECKOUT_CART_TOKEN_HEADER)?.trim()
  if (!value || value.length > MAX_CART_TOKEN_LENGTH) return null
  return value
}

/** §9.0 Admin list: the caller's organization only, newest first; PII only with `checkout.viewPii`. */
export async function GET(req: Request) {
  try {
    const { auth, container, em } = await requireAdminContext(req)
    const canViewPii = await userHasCheckoutFeature(container, auth, 'checkout.viewPii')
    const url = new URL(req.url)
    const query = checkoutSessionListQuerySchema.parse(Object.fromEntries(url.searchParams))
    const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
    const [items, total] = await findAndCountWithDecryption(
      em,
      CheckoutSession,
      { ...scope, deletedAt: null, ...(query.status ? { status: query.status } : {}) },
      { orderBy: { createdAt: 'desc', id: 'desc' }, offset: (query.page - 1) * query.pageSize, limit: query.pageSize },
      scope,
    )
    return NextResponse.json({
      items: items.map((item) => toCheckoutSessionView(item, { includePii: canViewPii })),
      total,
      page: query.page,
      pageSize: query.pageSize,
      totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      canViewPii,
    })
  } catch (error) {
    return toCheckoutSessionErrorResponse(error)
  }
}

type SessionScope = { tenantId: string; organizationId: string }

async function isForeignStoreHost(container: RequestContainer, req: Request, scope: SessionScope): Promise<boolean> {
  const storeScope = await resolveRequestStoreScope(container, req)
  return storeScope != null && (storeScope.tenantId !== scope.tenantId || storeScope.organizationId !== scope.organizationId)
}

async function openSession(
  req: Request,
  container: RequestContainer,
  body: CheckoutSessionCreateInput,
  input: CheckoutSessionCreateCommandInput,
): Promise<Response> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  if (await isForeignStoreHost(container, req, scope)) return checkoutSessionNotFoundResponse()

  const guarded = await runRouteMutationGuards({
    container,
    req,
    auth: { userId: 'anonymous', ...scope, userFeatures: [] },
    input: { resourceKind: CHECKOUT_SESSION_RESOURCE_KIND, resourceId: null, operation: 'create', mutationPayload: body },
  })
  if (!guarded.ok) return guarded.response

  const commandBus = container.resolve('commandBus') as CommandBus
  const { result } = await commandBus.execute<CheckoutSessionCreateCommandInput, CheckoutSessionCreateResult>(
    createSessionCommand.id,
    { input, ctx: buildBuyerCommandContext(container, req, scope) },
  )
  await guarded.runAfterSuccess(result.session.id)
  return NextResponse.json(
    { token: result.token, session: toCheckoutSessionView(result.session, { includePii: true }) },
    { status: 201 },
  )
}

/**
 * §9.0 create: `{ source: 'cart' }` resolves `X-Cart-Token`; `{ source: 'link', slug }` opens the
 * link in the link's own scope and ignores `X-Cart-Token`. The token is returned only here (C4).
 */
export async function POST(req: Request) {
  try {
    const container = await createRequestContainer()
    const cartToken = readCartToken(req)
    const parsed = checkoutSessionCreateSchema.safeParse(await readJsonSafe<unknown>(await readPublicRequestText(req), {}))
    const linkSlug = parsed.success && parsed.data.source === 'link' ? parsed.data.slug : null
    const limited = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutSessionCreateRateLimitConfig,
      namespace: CREATE_NAMESPACE,
      errorMessage: await checkoutSessionRateLimitMessage(),
      posture: 'fail-closed',
      noClientIpKey: linkSlug
        ? buildCheckoutLinkScopedRateLimitKey(CREATE_NAMESPACE, linkSlug)
        : cartToken ? buildCheckoutCartScopedRateLimitKey(CREATE_NAMESPACE, cartToken) : undefined,
    })
    if (limited) return limited
    if (!parsed.success) throw parsed.error
    const body = parsed.data

    if (body.source === 'link') {
      const link = await findOneWithDecryption(container.resolve('em') as EntityManager, CheckoutLink, { slug: body.slug, deletedAt: null })
      if (!link) return checkoutSessionNotFoundResponse()
      return await openSession(req, container, body, {
        source: 'link',
        linkId: link.id,
        tenantId: link.tenantId,
        organizationId: link.organizationId,
        request: req,
      })
    }

    if (!cartToken) return checkoutSessionNotFoundResponse()
    const cart = await readCheckoutCartRef(container, cartToken)
    if (!cart) return checkoutSessionNotFoundResponse()
    return await openSession(req, container, body, {
      source: 'cart',
      cartId: cart.cartId,
      tenantId: cart.tenantId,
      organizationId: cart.organizationId,
      request: req,
    })
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    return toCheckoutSessionErrorResponse(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: checkoutTag,
  summary: 'Checkout sessions',
  methods: {
    GET: {
      summary: 'List checkout sessions',
      description: 'Staff list for the selected organization, newest first. Contact and address fields are null without `checkout.viewPii`.',
      query: checkoutSessionListQuerySchema,
      responses: [{ status: 200, description: 'A page of sessions', schema: checkoutSessionListDocSchema }],
      errors: [
        { status: 400, description: 'Invalid query (invalid_request)', schema: checkoutSessionErrorDocSchema },
        { status: 401, description: 'Not signed in' },
        { status: 403, description: 'Missing checkout.sessions.view' },
      ],
    },
    POST: {
      summary: 'Create a checkout session from a cart token or a simple checkout link',
      description: '`{ source: \'cart\' }` requires `X-Cart-Token`, and the buyer\'s customer session for an identified cart. `{ source: \'link\', slug }` seeds a cart from the link\'s template lines (or resumes the live session named by `X-Checkout-Session-Token`) and ignores `X-Cart-Token`. Returns the plaintext session token once.',
      headers: z.object({ 'X-Cart-Token': z.string().optional(), 'X-Checkout-Session-Token': z.string().optional() }),
      requestBody: { schema: checkoutSessionCreateSchema },
      responses: [
        {
          status: 201,
          description: 'Session created',
          schema: z.object({ token: z.string(), session: checkoutSessionViewDocSchema }),
        },
      ],
      errors: buyerWriteErrorDocs([
        { status: 403, description: 'The link has a password and no valid access cookie (link_password_required)', schema: checkoutSessionErrorDocSchema },
        {
          status: 409,
          description: 'Optimistic-lock conflict, submit_in_progress, cart_already_ordered, cart_store_mismatch, or the link reached its usage limit (link_usage_limit_reached)',
          schema: checkoutSessionErrorDocSchema,
        },
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        {
          status: 422,
          description: 'No sales channel resolves for the cart or the link (sales_channel_unresolved), or the link cannot seed a cart: no template lines, more than one currency, or a line the catalog refuses (link_unavailable)',
          schema: checkoutSessionErrorDocSchema,
        },
        { status: 423, description: 'The cart is locked by another checkout (cart_locked)' },
      ]),
    },
  },
}
