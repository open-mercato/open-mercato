import { NextResponse } from 'next/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErasurePreviewSchema } from '../../../../data/validators'
import { localizeErasureFieldErrors } from '../../../../lib/erasureFieldErrors'
<<<<<<< HEAD
import { apiError, authorizeErasureScope, resolveDataExitRequest } from '../../../../lib/apiContext'
=======
import {
  apiError,
  authorizeErasureScope,
  handleErasureTargetAuthError,
  isApiKeyAuth,
  resolveDataExitRequest,
} from '../../../../lib/apiContext'
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
import { dataExitErasurePreviewResponseSchema, dataExitErrorSchema } from '../../../../lib/apiSchemas'
import { createDataExitSubjectErasureService } from '../../../../lib/subjectErasureService'
import { DataExitError } from '../../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const parsed = dataExitErasurePreviewSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return apiError('validation_failed', 400, { fieldErrors: await localizeErasureFieldErrors(parsed.error) })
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
    const preview = await service.previewErasure(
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
        target: parsed.data.target,
      },
    )
    return NextResponse.json(preview)
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof DataExitError && (error.code === 'unknown_identifier_kind' || error.code === 'unknown_subject_kind')) {
      return apiError(error.code, 422)
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Preview GDPR subject erasure impact',
  methods: {
    POST: {
      summary: 'Run three-stage dry-run erasure preview',
      description:
        'Evaluates dependant, root, and post_erase privacy drivers in dry-run mode without mutating data, returning per-class counts, blockers, and a 15-minute signed planHash token.',
      requestBody: { contentType: 'application/json', schema: dataExitErasurePreviewSchema },
      responses: [{ status: 200, description: 'Dry-run erasure preview', schema: dataExitErasurePreviewResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing erasure mode feature or scope access', schema: dataExitErrorSchema },
        { status: 404, description: 'Target user not found in actor tenant', schema: dataExitErrorSchema },
        { status: 422, description: 'Unknown identifier kind', schema: dataExitErrorSchema },
      ],
    },
  },
}
