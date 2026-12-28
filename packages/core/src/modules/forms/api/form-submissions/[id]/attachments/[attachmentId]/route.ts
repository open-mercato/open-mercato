/**
 * Authenticated attachment removal —
 * DELETE /api/forms/form-submissions/:id/attachments/:attachmentId
 *
 * Customer-authenticated participants soft-remove a user-upload attachment on
 * an editable submission (`draft` or `reopened`) so they can replace a file on
 * single-file fields or free an active attachment slot. Caller MUST be an
 * active actor on the submission whose pinned role can edit the attachment's
 * field. Inline payload bytes are cleared on removal while preserving the
 * metadata audit row (`removedAt`).
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { AttachmentService } from '../../../../../services/attachment-service'
import type { FormVersionCompiler } from '../../../../../services/form-version-compiler'
import type { RolePolicyService } from '../../../../../services/role-policy-service'
import { FormSubmissionActor } from '../../../../../data/entities'
import {
  mapAttachmentError,
  resolveAttachmentRolePolicy,
} from '../../../../attachment-helpers'

export const metadata = {
  DELETE: { requireAuth: false },
}

export async function DELETE(
  req: NextRequest,
  context: { params: { id: string; attachmentId: string } | Promise<{ id: string; attachmentId: string }> },
) {
  const auth = await getCustomerAuthFromRequest(req)
  if (!auth) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })
  }
  const params = await Promise.resolve(context.params)
  const submissionId = String(params.id)
  const attachmentId = String(params.attachmentId)
  if (!z.uuid().safeParse(submissionId).success || !z.uuid().safeParse(attachmentId).success) {
    return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
  }

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const service = container.resolve('formsAttachmentService') as AttachmentService

  const actor = await em.findOne(FormSubmissionActor, {
    submissionId,
    organizationId: auth.orgId,
    userId: auth.sub,
    revokedAt: null,
    deletedAt: null,
  })
  if (!actor) {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 })
  }

  try {
    const policy = await resolveAttachmentRolePolicy(em, {
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      submissionId,
      role: actor.role ?? null,
    }, container.resolve('formVersionCompiler') as FormVersionCompiler,
    container.resolve('formsRolePolicyService') as RolePolicyService)
    if (!policy) {
      return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
    }

    const removed = await service.removeUpload({
      organizationId: auth.orgId,
      tenantId: auth.tenantId,
      submissionId,
      attachmentId,
      canWriteField: (fieldKey) => policy.canWrite(fieldKey),
    })
    return NextResponse.json({ id: removed.id, removed: true }, { status: 200 })
  } catch (error) {
    return mapAttachmentError(error)
  }
}

const errorSchema = z.object({ error: z.string(), message: z.string().optional() })
const deleteResponseSchema = z.object({
  id: z.string(),
  removed: z.literal(true),
})

const deleteMethodDoc: OpenApiMethodDoc = {
  summary: 'Soft-remove an attachment (authenticated)',
  description: 'Soft-removes a user-upload attachment and clears its inline payload bytes when the submission is editable (draft or reopened) and the actor role can edit the attachment field.',
  tags: ['Forms Runtime'],
  responses: [{ status: 200, description: 'Attachment removed', schema: deleteResponseSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'No active actor row for user', schema: errorSchema },
    { status: 404, description: 'Submission or attachment not found, or field not editable by the actor role', schema: errorSchema },
    { status: 409, description: 'Submission has been erased', schema: errorSchema },
    { status: 422, description: 'Submission status is not editable (submitted or archived)', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Authenticated attachment removal',
  methods: { DELETE: deleteMethodDoc },
}
