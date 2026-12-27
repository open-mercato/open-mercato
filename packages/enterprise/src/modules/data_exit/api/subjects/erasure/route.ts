import { NextResponse } from 'next/server'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitErasureSubmitSchema } from '../../../data/validators'
import { localizeErasureFieldErrors } from '../../../lib/erasureFieldErrors'
import {
  apiError,
  authorizeErasureScope,
<<<<<<< HEAD
=======
  handleErasureTargetAuthError,
  isApiKeyAuth,
  resolveApiKeyOwnerUserId,
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
  resolveDataExitRequest,
  runDataExitGuards,
} from '../../../lib/apiContext'
import { dataExitErasureSubmitResponseSchema, dataExitErrorSchema } from '../../../lib/apiSchemas'
import { createDataExitSubjectErasureService, ErasureBlockedError } from '../../../lib/subjectErasureService'
import { DataExitError } from '../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const parsed = dataExitErasureSubmitSchema.safeParse(await readJsonSafe(req, {}))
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

  // Strip raw identifier values from mutation guard payload
  const guardPayload = {
    kind: parsed.data.mode === 'hard_delete' ? 'subject_delete' : 'subject_anonymize',
    mode: parsed.data.mode,
    hardDeletePolicy: parsed.data.hardDeletePolicy,
    tenantId: authorized.scope.tenantId,
    organizationId: authorized.scope.organizationId,
    reasonCode: parsed.data.reasonCode ?? 'dsr_art17_request',
    subjectCount: parsed.data.target.subjects?.length ?? 0,
    identifierKinds: Array.from(new Set((parsed.data.target.verifiedIdentifiers ?? []).map((e) => e.kind))),
  }
  const guarded = await runDataExitGuards(ctx, req, {
    resourceId: 'new',
    operation: 'create',
    tenantId: authorized.scope.tenantId,
    organizationId: authorized.scope.organizationId,
    payload: guardPayload,
  })
  if (!guarded.ok) return guarded.response

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  try {
    const result = await service.submitErasure(
      {
        actorUserId: ctx.auth.sub,
<<<<<<< HEAD
        isApiKey: ctx.auth.isApiKey,
=======
        isApiKey: apiKeyCaller,
        ...(apiKeyOwnerUserId ? { apiKeyOwnerUserId } : {}),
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
        planHash: parsed.data.planHash,
        confirmationText: parsed.data.confirmationText,
        reasonCode: parsed.data.reasonCode,
        ticketRef: parsed.data.ticketRef,
      },
    )
    await guarded.afterSuccess()
    return NextResponse.json(result, { status: 202 })
  } catch (error) {
    const authErrorResponse = await handleErasureTargetAuthError(error)
    if (authErrorResponse) return authErrorResponse
    if (error instanceof ErasureBlockedError) {
      return apiError('blocked', 422, {
        errorCode: 'data_exit.erasure.blocked',
        blockers: error.blockers,
      })
    }
    if (error instanceof DataExitError) {
      if (error.code === 'erasure_policy_unavailable') {
        return apiError(error.code, 503)
      }
      if (error.code === 'plan_stale') {
        return apiError('plan_stale', 409, { errorCode: 'data_exit.erasure.plan_stale' })
      }
      if (error.code === 'already_in_progress') {
        return apiError('already_in_progress', 409, { errorCode: 'data_exit.erasure.already_in_progress' })
      }
      if (error.code === 'confirmation_mismatch') {
        return apiError('confirmation_mismatch', 422, { errorCode: 'data_exit.erasure.blocked' })
      }
      if (error.code === 'unknown_identifier_kind' || error.code === 'unknown_subject_kind') {
        return apiError(error.code, 422)
      }
    }
    throw error
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Submit GDPR subject erasure',
  methods: {
    POST: {
      summary: 'Queue or request approval for GDPR subject erasure',
      description:
        'Verifies the signed 15-minute planHash and exact confirmation phrase, performs an atomic overlap check on canonical subject keys, and queues the erasure run (or holds it in pending_approval when two-person approval is enabled).',
      requestBody: { contentType: 'application/json', schema: dataExitErasureSubmitSchema },
      responses: [{ status: 202, description: 'Erasure accepted', schema: dataExitErasureSubmitResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing erasure mode feature or scope access', schema: dataExitErrorSchema },
        { status: 404, description: 'Target user not found in actor tenant', schema: dataExitErrorSchema },
        { status: 409, description: 'plan_stale or already_in_progress', schema: dataExitErrorSchema },
        { status: 422, description: 'Blocked or confirmation phrase mismatch', schema: dataExitErrorSchema },
      ],
    },
  },
}
