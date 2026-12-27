import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitBatchErasurePreviewSchema } from '../../../../../data/validators'
<<<<<<< HEAD
import { apiError, authorizeErasureScope, resolveDataExitRequest } from '../../../../../lib/apiContext'
=======
import {
  apiError,
  authorizeErasureScope,
  handleErasureTargetAuthError,
  isApiKeyAuth,
  resolveDataExitRequest,
} from '../../../../../lib/apiContext'
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
import { dataExitErrorSchema } from '../../../../../lib/apiSchemas'
import { createDataExitSubjectErasureService } from '../../../../../lib/subjectErasureService'
import { DataExitError } from '../../../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const parsed = dataExitBatchErasurePreviewSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const authorized = await authorizeErasureScope(ctx, {
    tenantId: parsed.data.tenantId,
    organizationId: parsed.data.organizationId,
    mode: parsed.data.mode,
    hardDeletePolicy: parsed.data.hardDeletePolicy,
  })
  if (!authorized.ok) return authorized.response

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const result = await service.previewBatchErasure(
      {
        actorUserId: ctx.auth.sub,
<<<<<<< HEAD
        isApiKey: ctx.auth.isApiKey,
=======
        isApiKey: isApiKeyAuth(ctx.auth),
        actorTenantId: ctx.auth.tenantId ?? null,
        actorOrganizationId: ctx.auth.orgId ?? null,
        allowedOrganizationIds: ctx.access.allowedOrganizationIds,
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
        tenantId: authorized.scope.tenantId,
        organizationId: authorized.scope.organizationId,
        via: 'api',
      },
      {
        mode: parsed.data.mode,
        hardDeletePolicy: parsed.data.hardDeletePolicy,
        subjects: parsed.data.subjects,
      },
    )
    return NextResponse.json(result)
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
      return apiError('unknown_subject_kind', 422)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Batch GDPR subject erasure preview',
  methods: {
    POST: {
      summary: 'Preview erasure impact for up to 100 reviewed subject refs',
      requestBody: { contentType: 'application/json', schema: dataExitBatchErasurePreviewSchema },
      responses: [{ status: 200, description: 'Batch preview outcomes', schema: z.object({}).passthrough() }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing erasure mode feature or scope access', schema: dataExitErrorSchema },
        { status: 404, description: 'Target user not found in actor tenant', schema: dataExitErrorSchema },
      ],
    },
  },
}
