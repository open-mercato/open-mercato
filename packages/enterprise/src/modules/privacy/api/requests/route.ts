import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyListQuerySchema, privacyStaffIntakeSchema } from '../../data/validators'
import {
  actorHasFeature,
  enforcePrivacyIntakeRateLimit,
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  privacyIntakeValidationError,
  readIdempotencyKey,
  readStrictJsonBody,
  resolvePrivacyStaffRequest,
  runPrivacyGuards,
} from '../../lib/access'
import { privacyErrorSchema, privacyListRowSchema } from '../../lib/apiSchemas'
import { captureTrustedRequestIp } from '../../lib/ip'
import type { PrivacyRequestService } from '../../lib/requestService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['privacy.requests.view'] },
  POST: { requireAuth: true, requireFeatures: ['privacy.requests.intake'] },
}

export async function GET(req: Request) {
  const parsed = privacyListQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.view'], {
    useInboxOrganization: parsed.success && parsed.data.organizationId === undefined,
  })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }
  if (!ctx.actor.tenantId) return privacyApiError('scope_forbidden', 403)

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const query = parsed.data
    const organizationId = query.organizationId ?? (ctx.actor.isApiKey ? undefined : ctx.actor.organizationId ?? undefined)
    const [result, capabilities] = await Promise.all([
      service.listStaffRequests({
        actor: ctx.actor,
        page: query.page,
        pageSize: query.pageSize,
        receipt: query.receipt ?? query.search,
        state: query.state,
        right: query.right,
        source: query.source,
        organizationId,
        receivedFrom: query.receivedFrom,
        receivedTo: query.receivedTo,
      }),
      service.getDataExitCapabilities({
        tenantId: ctx.actor.tenantId,
        organizationId: query.organizationId ?? ctx.actor.organizationId ?? null,
      }),
    ])
    return jsonNoStore({ ...result, dataExitCapabilities: capabilities })
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export async function POST(req: Request) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.intake'], { useInboxOrganization: true })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const jsonBody = await readStrictJsonBody(req)
  if (!jsonBody.ok) return jsonBody.response
  const parsed = privacyStaffIntakeSchema.safeParse(jsonBody.body)
  if (!parsed.success) {
    return privacyIntakeValidationError(parsed.error)
  }

  const idempotencyKey = readIdempotencyKey(req, parsed.data.idempotencyKey)
  if (!idempotencyKey) {
    return privacyIntakeValidationError('missing-idempotency-key')
  }

  const tenantId = ctx.actor.tenantId
  if (!tenantId) {
    return privacyApiError('scope_forbidden', 403)
  }
  const organizationId =
    parsed.data.tenantScopeWide === true
      ? null
      : parsed.data.organizationId !== undefined
        ? parsed.data.organizationId
        : (ctx.actor.organizationId ?? null)

  if (
    organizationId === null &&
    parsed.data.organizationId !== null &&
    parsed.data.tenantScopeWide !== true
  ) {
    return privacyApiError('scope_forbidden', 403)
  }

  if (
    organizationId === null &&
    !(ctx.actor.isSuperAdmin && !ctx.actor.isApiKey) &&
    !actorHasFeature(ctx.actor, 'data_exit.export_tenant')
  ) {
    return privacyApiError('scope_forbidden', 403)
  }

  const channelHeader = req.headers.get('x-om-privacy-source')?.trim()
  const source =
    channelHeader === 'cli'
      ? 'cli'
      : channelHeader === 'staff_ui'
        ? 'staff_ui'
        : 'staff_api'
  // Never let an untrusted header suppress transport IP capture or bypass the IP rate-limit bucket.
  const ipInfo = captureTrustedRequestIp(req, 'staff')

  const buckets = [
    { key: `${tenantId}:${organizationId ?? 'tenant'}:${ctx.actor.userId ?? 'anon'}`, points: 60, durationSeconds: 60, keyPrefix: 'privacy:intake:actor' },
  ]
  if (ipInfo.sourceIp) {
    buckets.push({ key: `${tenantId}:${ipInfo.sourceIp}`, points: 120, durationSeconds: 60, keyPrefix: 'privacy:intake:ip' })
  }
  const rateLimited = await enforcePrivacyIntakeRateLimit(ctx.container, buckets)
  if (rateLimited) return rateLimited

  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: 'new',
    operation: 'create',
    tenantId,
    organizationId,
    payload: {
      requestedRight: parsed.data.requestedRight,
      organizationId,
      source,
    },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const intakeInput = {
      actor: ctx.actor,
      tenantId,
      organizationId,
      requestedRight: parsed.data.requestedRight,
      source,
      recorderActorKind: ctx.auth.isApiKey ? ('api_key' as const) : ('staff' as const),
      recordedByUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
      subjectRef: parsed.data.subjectRef ?? null,
      controllerReference: parsed.data.controllerReference ?? null,
      receivedAt: parsed.data.receivedAt ?? null,
      sourceIp: ipInfo.sourceIp,
      sourceIpAttribution: ipInfo.attribution,
      idempotencyKey,
    } as const

    const result = await executePrivacyCommand(
      ctx,
      'privacy.requests.intake',
      intakeInput,
      async () => {
        const { request, created } = await service.createStaffRequest(intakeInput)
        return {
          id: request.id,
          receipt: request.receipt,
          state: request.state,
          created,
          createdAt: request.createdAt.toISOString(),
          updatedAt: request.updatedAt.toISOString(),
        }
      },
    )
    await guard.afterSuccess()
    return jsonNoStore(
      {
        id: result.id,
        receipt: result.receipt,
        state: result.state,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
      },
      result.created ? 201 : 200,
    )
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

const listResponseSchema = z.object({
  items: z.array(privacyListRowSchema),
  total: z.number(),
  page: z.number(),
  pageSize: z.number(),
  totalPages: z.number(),
  dataExitCapabilities: z.record(z.string(), z.unknown()),
})

const intakeResponseSchema = z.object({
  id: z.string().uuid(),
  receipt: z.string(),
  state: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Staff privacy request inbox',
  methods: {
    GET: {
      summary: 'List privacy requests in scope',
      query: privacyListQuerySchema,
      responses: [{ status: 200, description: 'Minimized paged privacy requests', schema: listResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing privacy.requests.view', schema: privacyErrorSchema },
        { status: 422, description: 'Validation failed', schema: privacyErrorSchema },
      ],
    },
    POST: {
      summary: 'Record a staff privacy request',
      requestBody: { contentType: 'application/json', schema: privacyStaffIntakeSchema },
      responses: [
        { status: 201, description: 'Request recorded', schema: intakeResponseSchema },
        { status: 200, description: 'Idempotent replay returning existing receipt', schema: intakeResponseSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing privacy.requests.intake or scope', schema: privacyErrorSchema },
        { status: 409, description: 'Idempotency payload conflict', schema: privacyErrorSchema },
        { status: 422, description: 'Validation failed', schema: privacyErrorSchema },
        { status: 429, description: 'Rate limited', schema: privacyErrorSchema },
      ],
    },
  },
}
