import { runWithDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError, translateCrudErrorBody } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { runRouteMutationGuards, type RouteMutationGuardResult } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { eventListQuerySchema, listClaimEvents, loadPortalEndingTransitions } from '../../../lib/claimEventPages'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import { WarrantyClaim, WarrantyClaimEvent } from '../../../data/entities'
import type { CommentClaimInput } from '../../../data/validators'
import { WARRANTY_CLAIM_RESOURCE_KIND } from '../../../commands/shared'
import { loadPortalOwnedClaim } from '../../../lib/portalClaimAccess'
import { resolveAuthorizedLinkedCustomerAuth } from '../../../lib/portalAuthGuard'

export const metadata = {
  GET: { requireAuth: false },
  POST: { requireAuth: false },
}

const portalCommentSchema = z
  .object({
    claimId: z.string().uuid(),
    body: z.string().trim().min(1).max(8000),
  })
  .strict()

type PortalContext = {
  auth: CustomerAuthContext
  customerId: string
  tenantId: string
  organizationId: string
  em: EntityManager
  commandCtx: CommandRuntimeContext
}

function toRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function relationId(value: unknown): string | null {
  if (typeof value === 'string') return value
  const record = toRecord(value)
  return typeof record.id === 'string' ? record.id : null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString()
}

function serializeEvent(event: WarrantyClaimEvent) {
  return {
    id: event.id,
    claimId: relationId(event.claim),
    kind: event.kind,
    visibility: event.visibility,
    body: event.body ?? null,
    payload: event.payload ?? null,
    actorCustomerId: event.actorCustomerId ?? null,
    createdAt: toIso(event.createdAt),
  }
}

async function resolvePortalContext(req: Request, requiredFeature: string): Promise<PortalContext | Response> {
  const container = await createRequestContainer()
  const authOrResponse = await resolveAuthorizedLinkedCustomerAuth(req, requiredFeature, container)
  if (authOrResponse instanceof Response) return authOrResponse
  const auth = authOrResponse
  const em = container.resolve('em') as EntityManager
  const commandAuth: NonNullable<AuthContext> = {
    sub: auth.sub,
    sid: auth.sid,
    tenantId: auth.tenantId,
    orgId: auth.orgId,
    email: auth.email,
    customerEntityId: auth.customerEntityId ?? null,
    personEntityId: auth.personEntityId ?? null,
  }
  return {
    auth,
    customerId: auth.customerEntityId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    em,
    commandCtx: {
      container,
      auth: commandAuth,
      organizationScope: null,
      selectedOrganizationId: auth.orgId,
      organizationIds: [auth.orgId],
      request: req,
    },
  }
}

async function loadOwnedClaim(context: PortalContext, claimId: string): Promise<WarrantyClaim | null> {
  return loadPortalOwnedClaim(
    context.em,
    {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      customerId: context.customerId,
    },
    claimId,
  )
}

async function runPortalCommentGuard(
  req: Request,
  context: PortalContext,
  claimId: string,
  mutationPayload: Record<string, unknown>,
): Promise<RouteMutationGuardResult> {
  return runRouteMutationGuards({
    container: context.commandCtx.container,
    req,
    auth: {
      userId: context.auth.sub,
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      userFeatures: [],
    },
    input: {
      resourceKind: WARRANTY_CLAIM_RESOURCE_KIND,
      resourceId: claimId,
      operation: 'create',
      mutationPayload,
    },
  })
}

export async function GET(req: Request) {
  const contextOrResponse = await resolvePortalContext(req, 'portal.warranty_claims.view')
  if (contextOrResponse instanceof Response) return contextOrResponse
  const context = contextOrResponse
  return await runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: context.tenantId, source: 'portal', operation: 'portal-request' }, async () => {
    const { translate } = await resolveTranslations()
    const url = new URL(req.url)
    const parsed = eventListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const claim = await loadOwnedClaim(context, parsed.data.claimId)
    if (!claim) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }
    const scope = { tenantId: context.tenantId, organizationId: context.organizationId }
    const { events, nextCursor } = await listClaimEvents(context.em, scope, { ...parsed.data, claimId: claim.id }, 'customer')
    const endingTransitions = !parsed.data.cursor && nextCursor && ['cancelled', 'rejected', 'closed'].includes(claim.status)
      ? await loadPortalEndingTransitions(context.em, scope, claim.id, claim.status)
      : undefined
    return NextResponse.json({ items: events.map(serializeEvent), nextCursor, endingTransitions })
  })
}

export async function POST(req: Request) {
  const contextOrResponse = await resolvePortalContext(req, 'portal.warranty_claims.manage')
  if (contextOrResponse instanceof Response) return contextOrResponse
  const context = contextOrResponse
  return await runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: context.tenantId, source: 'portal', operation: 'portal-request' }, async () => {
    const { translate } = await resolveTranslations()
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const parsed = portalCommentSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.invalidInput', 'Invalid input') }, { status: 400 })
    }
    const claim = await loadOwnedClaim(context, parsed.data.claimId)
    if (!claim) {
      return NextResponse.json({ ok: false, error: translate('warranty_claims.errors.notFound', 'Claim not found.') }, { status: 404 })
    }
    const input: CommentClaimInput = {
      claimId: claim.id,
      body: parsed.data.body,
      visibility: 'customer',
      actorCustomerId: context.customerId,
    }
    const guarded = await runPortalCommentGuard(req, context, claim.id, { ...input })
    if (!guarded.ok) {
      return guarded.response
    }
    const effectiveInput: CommentClaimInput = guarded.modifiedPayload
      ? {
          ...input,
          ...guarded.modifiedPayload,
          claimId: input.claimId,
          visibility: input.visibility,
          actorCustomerId: input.actorCustomerId,
        }
      : input

    const commandBus = context.commandCtx.container.resolve('commandBus') as CommandBus
    try {
      await commandBus.execute<CommentClaimInput, { claimId: string }>(
        'warranty_claims.claim.comment',
        { input: effectiveInput, ctx: context.commandCtx },
      )
      await guarded.runAfterSuccess()
    } catch (err) {
      if (isCrudHttpError(err)) {
        return NextResponse.json(translateCrudErrorBody(err.body, translate), { status: err.status })
      }
      const interceptorRejection = getCommandInterceptorHttpRejection(err)
      if (interceptorRejection) {
        return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
      }
      throw err
    }

    return NextResponse.json({ ok: true, claimId: claim.id })
  })
}

const eventSchema = z.object({
  id: z.string().uuid(),
  claimId: z.string().uuid().nullable(),
  kind: z.string(),
  visibility: z.literal('customer'),
  body: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()).nullable(),
  actorCustomerId: z.string().uuid().nullable(),
  createdAt: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Warranty Claims Portal',
  summary: 'Customer portal warranty claim timeline',
  methods: {
    GET: {
      summary: 'List customer-visible timeline events for an owned claim',
      query: eventListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Customer-visible timeline events',
          schema: z.object({
            items: z.array(eventSchema),
            nextCursor: z.string().nullable().optional(),
            endingTransitions: z.array(z.object({
              kind: z.literal('status_changed'),
              payload: z.object({ from: z.string().nullable(), to: z.string() }),
              createdAt: z.string(),
            })).optional(),
          }),
        },
      ],
    },
    POST: {
      summary: 'Append a customer-visible customer comment',
      requestBody: { contentType: 'application/json', schema: portalCommentSchema },
      responses: [
        {
          status: 200,
          description: 'Comment appended',
          schema: z.object({ ok: z.boolean(), claimId: z.string().uuid() }),
        },
      ],
    },
  },
}
