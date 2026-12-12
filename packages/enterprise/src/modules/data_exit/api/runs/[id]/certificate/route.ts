import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitRunIdSchema } from '../../../../data/validators'
import { apiError, loadAccessibleRun, resolveDataExitRequest } from '../../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../../lib/apiSchemas'
import { createDataExitSubjectErasureService } from '../../../../lib/subjectErasureService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

type RouteContext = { params: Promise<{ id: string }> }

export async function GET(req: Request, route: RouteContext) {
  const { id } = await route.params
  if (!dataExitRunIdSchema.safeParse(id).success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const run = await loadAccessibleRun(ctx, id)
  if (!run) return apiError('not_found', 404)

  const service = createDataExitSubjectErasureService({ container: ctx.container, em: ctx.em })
  const certificate = service.getCertificate(run)
  if (!certificate.ok) {
    return apiError(certificate.code, certificate.status)
  }

  return new NextResponse(JSON.stringify(certificate.report, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="erasure-certificate-${run.id}.json"`,
      'X-Certificate-SHA256': certificate.sha256,
      'Cache-Control': 'no-store',
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Download minimized GDPR Erasure Certificate',
  methods: {
    GET: {
      summary: 'Download the immutable minimized Erasure Certificate JSON for a completed erasure run',
      responses: [{ status: 200, description: 'Minimized Erasure Certificate JSON', schema: z.object({}).passthrough() }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 404, description: 'Run not found or inaccessible', schema: dataExitErrorSchema },
        { status: 409, description: 'Run is incomplete; certificate not finalized', schema: dataExitErrorSchema },
        { status: 410, description: 'Certificate evidence expired and purged', schema: dataExitErrorSchema },
      ],
    },
  },
}
