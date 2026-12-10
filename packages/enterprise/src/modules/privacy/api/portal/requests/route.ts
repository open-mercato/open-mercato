import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyPortalIntakeSchema } from '../../../data/validators'
import {
  enforcePrivacyIntakeRateLimit,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readIdempotencyKey,
  resolvePrivacyPortalRequest,
} from '../../../lib/access'
import { privacyErrorSchema, privacyPortalReceiptSchema } from '../../../lib/apiSchemas'
import { captureTrustedRequestIp } from '../../../lib/ip'
import type { PrivacyRequestService } from '../../../lib/requestService'
import { serializePortalReceipt } from '../../../lib/serialize'

export const metadata = {
  GET: { requireCustomerAuth: true, requireCustomerFeatures: ['portal.privacy_requests.submit'] },
  POST: { requireCustomerAuth: true, requireCustomerFeatures: ['portal.privacy_requests.submit'] },
}

export async function GET(req: Request) {
  const resolved = await resolvePrivacyPortalRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const rows = await service.listPortalRequests({
      tenantId: ctx.customerAuth.tenantId,
      organizationId: ctx.customerAuth.orgId,
      customerUserId: ctx.customerAuth.sub,
    })
    return jsonNoStore({ items: rows.map(serializePortalReceipt) })
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export async function POST(req: Request) {
  const resolved = await resolvePrivacyPortalRequest(req, { verifyOrigin: true })
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  // Strict empty JSON body: reject caller-supplied identity or scope fields.
  const rawBody = await readJsonSafe(req, {})
  const parsed = privacyPortalIntakeSchema.safeParse(rawBody)
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, {
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
  }

  const ipInfo = captureTrustedRequestIp(req, 'portal')
  const buckets = [
    {
      key: `${ctx.customerAuth.tenantId}:${ctx.customerAuth.orgId}:${ctx.customerAuth.sub}`,
      points: 10,
      durationSeconds: 300,
      keyPrefix: 'privacy:portal:customer',
    },
    {
      key: `${ctx.customerAuth.tenantId}:${ctx.customerAuth.orgId}`,
      points: 60,
      durationSeconds: 300,
      keyPrefix: 'privacy:portal:org',
    },
  ]
  if (ipInfo.sourceIp) {
    buckets.push({
      key: `${ctx.customerAuth.tenantId}:${ipInfo.sourceIp}`,
      points: 30,
      durationSeconds: 300,
      keyPrefix: 'privacy:portal:ip',
    })
  }
  const rateLimited = await enforcePrivacyIntakeRateLimit(ctx.container, buckets)
  if (rateLimited) return rateLimited

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const idempotencyKey = readIdempotencyKey(req)
    const { request, created } = await service.createPortalRemovalRequest({
      tenantId: ctx.customerAuth.tenantId,
      organizationId: ctx.customerAuth.orgId,
      customerUserId: ctx.customerAuth.sub,
      sourceIp: ipInfo.sourceIp,
      sourceIpAttribution: ipInfo.attribution,
      idempotencyKey,
    })
    return jsonNoStore(serializePortalReceipt(request), created ? 201 : 200)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests (Portal)',
  summary: 'Customer portal personal-data removal requests',
  methods: {
    GET: {
      summary: 'List the signed-in customer portal removal receipts',
      responses: [
        {
          status: 200,
          description: 'Customer portal receipts',
          schema: z.object({ items: z.array(privacyPortalReceiptSchema) }),
        },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing portal.privacy_requests.submit', schema: privacyErrorSchema },
      ],
    },
    POST: {
      summary: 'Submit a personal-data removal request for the signed-in portal account',
      requestBody: { contentType: 'application/json', schema: privacyPortalIntakeSchema },
      responses: [
        { status: 201, description: 'Removal request recorded', schema: privacyPortalReceiptSchema },
        { status: 200, description: 'Existing open request or idempotent replay receipt', schema: privacyPortalReceiptSchema },
      ],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Missing feature or origin mismatch', schema: privacyErrorSchema },
        { status: 422, description: 'Unexpected payload fields', schema: privacyErrorSchema },
        { status: 429, description: 'Rate limited', schema: privacyErrorSchema },
      ],
    },
  },
}
