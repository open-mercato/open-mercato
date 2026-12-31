/**
 * Authenticated attachment upload — POST /api/forms/form-submissions/:id/attachments
 *
 * Customer-authenticated participants upload a file for a `file`-typed field.
 * The caller MUST be an active actor on the submission. Org/tenant scope is
 * derived from the customer session and the persisted submission row (never
 * the client). Bytes are encrypted at rest and gated by MIME allowlist, size
 * ceiling, and the pluggable virus scanner (W4 / SEC-4).
 *
 * Returns `{ id, filename, contentType, sizeBytes }`. The renderer puts the id
 * into the field value, which autosaves through the normal PATCH save path.
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getCustomerAuthFromRequest } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { AttachmentService } from '../../../../services/attachment-service'
<<<<<<< HEAD
import { FormSubmissionActor } from '../../../../data/entities'
=======
import type { FormVersionCompiler } from '../../../../services/form-version-compiler'
import type { RolePolicyService } from '../../../../services/role-policy-service'
import { FormSubmission, FormSubmissionActor } from '../../../../data/entities'
>>>>>>> 14594805c1 (fix(forms): scope attachment-route actor lookup by tenantId via findOneWithDecryption (#14910))
import {
  mapAttachmentError,
  parseUploadBody,
  resolveFieldUploadConfig,
} from '../../../attachment-helpers'

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(
  req: NextRequest,
  context: { params: { id: string } | Promise<{ id: string }> },
) {
  const auth = await getCustomerAuthFromRequest(req)
  if (!auth || !auth.orgId || !auth.tenantId) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })
  }
  const params = await Promise.resolve(context.params)
  const submissionId = String(params.id)
  if (!z.uuid().safeParse(submissionId).success) {
    return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
  }

  const parsed = await parseUploadBody(req)
  if (parsed instanceof NextResponse) return parsed

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const service = container.resolve('formsAttachmentService') as AttachmentService
  const scope = { organizationId: auth.orgId, tenantId: auth.tenantId }

  // FormSubmissionActor is keyed by (submissionId, organizationId) and carries no
  // tenant_id column, so verify the parent FormSubmission under org+tenant scope
  // before resolving the caller's active actor row.
  const submission = await findOneWithDecryption(
    em,
    FormSubmission,
    {
      id: submissionId,
      ...scope,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!submission) {
    return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
  }

  const actor = await findOneWithDecryption(
    em,
    FormSubmissionActor,
    {
      submissionId: submission.id,
      organizationId: auth.orgId,
      userId: auth.sub,
      revokedAt: null,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  if (!actor) {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 })
  }

<<<<<<< HEAD
=======
  const policy = await resolveAttachmentRolePolicy(em, {
    ...scope,
    submissionId: submission.id,
    role: actor.role ?? null,
  }, container.resolve('formVersionCompiler') as FormVersionCompiler,
  container.resolve('formsRolePolicyService') as RolePolicyService)
  if (!policy?.canWrite(parsed.fieldKey)) {
    return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
  }

>>>>>>> 14594805c1 (fix(forms): scope attachment-route actor lookup by tenantId via findOneWithDecryption (#14910))
  const config = await resolveFieldUploadConfig(em, {
    ...scope,
    submissionId: submission.id,
    fieldKey: parsed.fieldKey,
  })
  if (!config) {
    return NextResponse.json({ error: 'INVALID_FIELD' }, { status: 422 })
  }

  try {
    const stored = await service.storeUpload({
      ...scope,
      submissionId: submission.id,
      fieldKey: parsed.fieldKey,
      filename: parsed.filename,
      contentType: parsed.contentType,
      bytes: parsed.bytes,
      uploadedBy: auth.sub,
      accept: config.accept,
      fieldMaxSizeBytes: config.maxSizeBytes,
    })
    return NextResponse.json(stored, { status: 201 })
  } catch (error) {
    return mapAttachmentError(error)
  }
}

const errorSchema = z.object({ error: z.string(), message: z.string().optional() })
const uploadResponseSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
})

const postMethodDoc: OpenApiMethodDoc = {
  summary: 'Upload an attachment (authenticated)',
  description: 'Stores an encrypted file for a file-typed field. Caller must be an active actor on the submission.',
  tags: ['Forms Runtime'],
  responses: [{ status: 201, description: 'Attachment stored', schema: uploadResponseSchema }],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'No active actor row for user', schema: errorSchema },
    { status: 404, description: 'Submission not found', schema: errorSchema },
    { status: 413, description: 'File empty or oversize', schema: errorSchema },
    { status: 422, description: 'Disallowed type / invalid field / scan rejected', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Authenticated attachment upload',
  methods: { POST: postMethodDoc },
}
