/**
 * Public/anonymous attachment upload —
 * POST /api/forms/public/submissions/:id/attachments
 *
 * Token- or portal-authenticated participants upload a file for a `file`-typed
 * field. Authorization goes through `resolveRuntimePrincipal` (bearer access
 * token OR customer session). Org/tenant are ALWAYS re-derived from the
 * persisted submission row (R-2d-4) — never trusted from the client. Bytes are
 * encrypted at rest and gated by MIME allowlist, size ceiling, and the
 * pluggable virus scanner (W4 / SEC-4).
 */

import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { AttachmentService, StoreUploadOptions } from '../../../../../services/attachment-service'
import type { DistributionService } from '../../../../../services/distribution-service'
import type { FormVersionCompiler } from '../../../../../services/form-version-compiler'
import type { RolePolicyService } from '../../../../../services/role-policy-service'
import { resolveRuntimePrincipal } from '../../../../../lib/runtime-principal'
import {
  mapAttachmentError,
  parseUploadBody,
  resolveAttachmentRolePolicy,
  resolveFieldUploadConfig,
} from '../../../../attachment-helpers'
import { buildPublicRateLimitKey, enforcePublicRateLimit } from '../../../rate-limit'

export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(
  req: NextRequest,
  context: { params: { id: string } | Promise<{ id: string }> },
) {
  const params = await Promise.resolve(context.params)
  const submissionId = String(params.id)

  const limited = await enforcePublicRateLimit(
    req,
    buildPublicRateLimitKey('submission-upload', submissionId),
  )
  if (limited) return limited

  const container = await createRequestContainer()
  const em = container.resolve('em') as EntityManager
  const service = container.resolve('formsAttachmentService') as AttachmentService

  const principal = await resolveRuntimePrincipal({ req, submissionId, em })
  if (!principal) return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 })

  const parsed = await parseUploadBody(req)
  if (parsed instanceof NextResponse) return parsed

  const policy = await resolveAttachmentRolePolicy(em, {
    organizationId: principal.organizationId,
    tenantId: principal.tenantId,
    submissionId,
    role: principal.role,
  }, container.resolve('formVersionCompiler') as FormVersionCompiler,
  container.resolve('formsRolePolicyService') as RolePolicyService)
  if (!policy?.canWrite(parsed.fieldKey)) {
    return NextResponse.json({ error: 'NOT_FOUND' }, { status: 404 })
  }

  const config = await resolveFieldUploadConfig(em, {
    organizationId: principal.organizationId,
    tenantId: principal.tenantId,
    submissionId,
    fieldKey: parsed.fieldKey,
  })
  if (!config) {
    return NextResponse.json({ error: 'INVALID_FIELD' }, { status: 422 })
  }

  const options: StoreUploadOptions = {}
  if (principal.source === 'token') {
    const distributionService = container.resolve('formsDistributionService') as DistributionService
    options.beforeStore = (trx) => distributionService.assertInvitationAcceptsSubmit({
      invitationId: principal.principal,
      submissionId,
      organizationId: principal.organizationId,
      tenantId: principal.tenantId,
    }, trx)
  }

  try {
    const stored = await service.storeUpload({
      organizationId: principal.organizationId,
      tenantId: principal.tenantId,
      submissionId,
      fieldKey: parsed.fieldKey,
      filename: parsed.filename,
      contentType: parsed.contentType,
      bytes: parsed.bytes,
      uploadedBy: principal.source === 'customer' ? principal.principal : null,
      accept: config.accept,
      fieldMaxSizeBytes: config.maxSizeBytes,
    }, options)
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
  summary: 'Upload an attachment (public/anonymous)',
  description: 'Stores an encrypted file for a file-typed field the participant role can edit in the submission’s pinned version. Authorized via access token or portal session.',
  tags: ['Forms Public Runtime'],
  responses: [{ status: 201, description: 'Attachment stored', schema: uploadResponseSchema }],
  errors: [
    { status: 401, description: 'Missing or invalid access token / session', schema: errorSchema },
    { status: 404, description: 'Field not found or not editable by the participant role', schema: errorSchema },
    { status: 410, description: 'Invitation revoked or expired', schema: errorSchema },
    { status: 413, description: 'File empty or oversize', schema: errorSchema },
    { status: 422, description: 'Disallowed type / invalid field / scan rejected', schema: errorSchema },
    { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
    { status: 503, description: 'Rate limiting unavailable', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Public attachment upload',
  methods: { POST: postMethodDoc },
}
