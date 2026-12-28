/**
 * Admin API — GET /api/submissions/:submissionId/export
 *
 * W5 (DP-5) — single-submission GDPR export. Same structured document shape as
 * the per-subject export, scoped to one submission. Feature-gated
 * (`forms.submissions.export`), tenant-scoped, and audited with one `export`
 * access-audit row.
 */

import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
<<<<<<< HEAD
=======
import { resolveAuthorizedFormsScope } from '../../../authorized-scope'
import { logDataExport } from '@open-mercato/shared/lib/crud/export-audit'
import { buildJsonExportDisposition } from '../../../../lib/export-filename'
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
import { ExportService, ExportServiceError, isExportServiceError } from '../../../../services/export-service'
import {
  FormsAccessAuditLogger,
  type AccessAuditLogger,
} from '../../../../services/access-audit-logger'

const errorSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['forms.submissions.export'] },
}

export async function GET(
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

  const localeParam = req.nextUrl.searchParams.get('locale')
  const locale = localeParam && /^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(localeParam) ? localeParam : undefined

  const container = await createRequestContainer()
  const resolvedScope = await resolveAuthorizedFormsScope({ container, auth, request: req })
  if (!resolvedScope.ok) return resolvedScope.response
  const service = container.resolve('formsExportService') as ExportService
  const auditor = container.resolve('formsAccessAuditLogger') as AccessAuditLogger
  const em = container.resolve('em') as EntityManager

  try {
    const { document, submissionIds } = await service.exportSubmission({
      organizationId: resolvedScope.organizationId,
      tenantId: resolvedScope.tenantId,
      submissionId,
      locale,
    })
    for (const accessedId of submissionIds) {
      await auditor.log(em, {
        organizationId: resolvedScope.organizationId,
        submissionId: accessedId,
        accessedBy: auth.sub,
        accessPurpose: 'export',
        ip: req.headers.get('x-forwarded-for') ?? null,
        ua: req.headers.get('user-agent') ?? null,
      })
    }
    const filename = `forms-submission-${submissionId}.json`
<<<<<<< HEAD
    return new NextResponse(JSON.stringify(document, null, 2), {
=======
    const body = JSON.stringify(document, null, 2)
    await logDataExport({
      container,
      auth,
      tenantId: resolvedScope.tenantId,
      organizationId: resolvedScope.organizationId,
      resourceKind: 'forms:form_submission',
      format: 'json',
      scope: 'full',
      rowCount: submissionIds.length,
      filtered: true,
    })
    return new NextResponse(body, {
>>>>>>> dc96b8ff31 (fix(security): scope custom API routes and SSO admin context to authorized organization (#13899) (#14600))
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
      },
    })
  } catch (error) {
    if (isExportServiceError(error)) {
      return NextResponse.json({ error: error.code, message: error.message }, { status: 404 })
    }
    return toRouteErrorResponse(error, {
      request: req,
      module: 'forms',
      code: 'forms.submission_export_failed',
      body: (message) => ({ error: 'forms.errors.internal', message }),
    })
  }
}

const getMethodDoc: OpenApiMethodDoc = {
  summary: 'Export a single submission (GDPR Art. 15/20)',
  description:
    'Returns the structured export document for one submission — decrypted answers keyed by field with labels, signature metadata, attachment references. Writes one `export` access-audit row. Requires `forms.submissions.export`.',
  tags: ['Forms Compliance'],
  responses: [
    {
      status: 200,
      description: 'Export document (downloaded as an attachment)',
      schema: z.record(z.string(), z.unknown()),
    },
  ],
  errors: [
    { status: 401, description: 'Not authenticated', schema: errorSchema },
    { status: 403, description: 'Tenant scope required', schema: errorSchema },
    { status: 404, description: 'Submission not found', schema: errorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Export submission',
  methods: { GET: getMethodDoc },
}
