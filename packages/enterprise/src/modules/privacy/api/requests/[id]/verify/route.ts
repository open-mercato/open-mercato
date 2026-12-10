import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { privacyVerifySubjectSchema } from '../../../../data/validators'
import {
  executePrivacyCommand,
  handlePrivacyRouteError,
  jsonNoStore,
  privacyApiError,
  readExpectedUpdatedAt,
  resolvePrivacyStaffRequest,
  runPrivacyGuards,
} from '../../../../lib/access'
import { privacyDetailSchema, privacyErrorSchema } from '../../../../lib/apiSchemas'
import type { PrivacyRequestService } from '../../../../lib/requestService'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['privacy.requests.review'] },
}

export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const resolved = await resolvePrivacyStaffRequest(req, ['privacy.requests.review'])
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const { id } = await context.params

  const parsed = privacyVerifySubjectSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return privacyApiError('validation_failed', 422, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const guard = await runPrivacyGuards(ctx, req, {
    resourceId: id,
    operation: 'update',
    tenantId: ctx.actor.tenantId ?? '',
    organizationId: ctx.actor.organizationId ?? null,
    payload: { verificationMethod: parsed.data.verificationMethod },
  })
  if (!guard.ok) return guard.response

  try {
    const service = ctx.container.resolve('privacyRequestService') as PrivacyRequestService
    const input = {
      actor: ctx.actor,
      requestId: id,
      subjectRef: parsed.data.subjectRef,
      verificationMethod: parsed.data.verificationMethod,
      expectedUpdatedAt: readExpectedUpdatedAt(req),
    }
    const detail = await executePrivacyCommand(ctx, 'privacy.requests.verify', input, () => service.verifySubject(input))
    await guard.afterSuccess()
    return jsonNoStore(detail)
  } catch (error) {
    return handlePrivacyRouteError(error)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Privacy Requests',
  summary: 'Verify privacy request subject',
  methods: {
    POST: {
      summary: 'Pin the verified subject and verification method for a privacy request',
      requestBody: { contentType: 'application/json', schema: privacyVerifySubjectSchema },
      responses: [{ status: 200, description: 'Updated privacy request detail', schema: privacyDetailSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: privacyErrorSchema },
        { status: 403, description: 'Forbidden', schema: privacyErrorSchema },
        { status: 404, description: 'Not found', schema: privacyErrorSchema },
        { status: 409, description: 'Optimistic lock or frozen state conflict', schema: privacyErrorSchema },
        { status: 422, description: 'Validation failed', schema: privacyErrorSchema },
      ],
    },
  },
}
