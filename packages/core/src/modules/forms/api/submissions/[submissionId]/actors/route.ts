/**
 * Admin API — POST /api/forms/submissions/:submissionId/actors
 *
 * Assigns a (user, role) pair to the submission. Requires
 * `forms.submissions.manage`. The role MUST be one of the form version's
 * declared roles; the SubmissionService validates this.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedFormsScope } from '../../../authorized-scope'
import { assertExplicitBodyScopeMatches, buildCrudErrorResponse } from '../../../../lib/authorizedOrgScope'
import { executeSubmissionCommand, submissionContext } from '../../../../lib/submission-commands'
import { withMutationGuard } from '../../../helpers'
import { assignActorInputSchema } from '../../../../data/validators'
import { mapSubmissionError, readJsonBody, serializeActor } from '../../../runtime-helpers'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['forms.submissions.manage'] },
}

export async function POST(
  req: NextRequest,
  context: { params: { submissionId: string } | Promise<{ submissionId: string }> },
) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'Tenant scope required' }, { status: 403 })
  }
  const params = await Promise.resolve(context.params)
  const submissionId = String(params.submissionId)

  const container = await createRequestContainer()
  const resolvedScope = await resolveAuthorizedFormsScope({ container, auth, request: req })
  if (!resolvedScope.ok) return resolvedScope.response
  const scope = { organizationId: resolvedScope.organizationId, tenantId: resolvedScope.tenantId }

  let raw: unknown
  try {
    raw = await readJsonBody(req)
    assertExplicitBodyScopeMatches(raw, scope)
  } catch (error) {
    if (isCrudHttpError(error)) return buildCrudErrorResponse(error)
    return mapSubmissionError(error)
  }
  const parsed = assignActorInputSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'VALIDATION_FAILED', details: parsed.error.flatten() },
      { status: 422 },
    )
  }

  const ctx = submissionContext(container, req, {
    ...scope,
    auth: resolvedScope.scopedAuth,
    organizationScope: resolvedScope.organizationScope,
    organizationIds: resolvedScope.organizationIds,
  })

  try {
    return await withMutationGuard({
      ctx,
      ...scope,
      resourceKind: 'forms.submission',
      resourceId: submissionId,
      operation: 'update',
      request: req,
      payload: parsed.data,
      run: async (modifiedPayload) => {
        const guarded = assignActorInputSchema.safeParse({ ...parsed.data, ...modifiedPayload })
        if (!guarded.success) {
          throw new CrudHttpError(422, { error: 'VALIDATION_FAILED', details: guarded.error.flatten() })
        }
        const actor = await executeSubmissionCommand(ctx, 'assign_actor', {
          ...scope,
          submissionId,
          userId: guarded.data.user_id,
          role: guarded.data.role,
          assignedBy: auth.sub,
        })
        return NextResponse.json({ actor: serializeActor(actor) }, { status: 201 })
      },
    })
  } catch (error) {
    return mapSubmissionError(error)
  }
}

const errorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
  details: z.unknown().optional(),
})

const responseSchema = z.object({ actor: z.record(z.string(), z.unknown()) })

const postMethodDoc: OpenApiMethodDoc = {
  summary: 'Assign an actor to a submission',
  description: 'Assigns a (user, role) pair as an active actor on the submission. The role MUST be declared on the form version.',
  tags: ['Forms Admin'],
  requestBody: { schema: assignActorInputSchema },
  responses: [{ status: 201, description: 'Actor assigned', schema: responseSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 404, description: 'Submission not found', schema: errorSchema },
    { status: 422, description: 'Invalid role for the form version', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Assign submission actor',
  methods: { POST: postMethodDoc },
}
