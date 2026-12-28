import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitSubjectEstimateSchema } from '../../../data/validators'
import { apiError, authorizeSubjectScope, resolveDataExitRequest } from '../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../lib/apiSchemas'
import { recordSubjectDsrAction } from '../../../lib/subjectAudit'
import { estimateSubjects } from '../../../lib/subjectEstimator'
import { assertKnownSubjectKinds, buildSubjectPrivacyRegistry } from '../../../lib/subjectRegistry'
import { DataExitError } from '../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.subject_export'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const parsed = dataExitSubjectEstimateSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const authorized = await authorizeSubjectScope(ctx, parsed.data)
  if (!authorized.ok) return authorized.response

  const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
    orm: ctx.em,
    container: ctx.container,
    requireOrmMetadata: true,
  })
  try {
    assertKnownSubjectKinds(registry, parsed.data.subjects)
  } catch (error) {
    if (error instanceof DataExitError && error.code === 'unknown_subject_kind') {
      return apiError('unknown_subject_kind', 422)
    }
    throw error
  }
  const estimate = await estimateSubjects(
    { container: ctx.container, registry },
    {
      scope: {
        tenantId: authorized.scope.tenantId,
        ...(authorized.scope.organizationId ? { organizationId: authorized.scope.organizationId } : {}),
      },
      subjects: parsed.data.subjects.map(({ kind, id }) => ({ kind, id })),
      identifiers: parsed.data.identifiers,
    },
  )

  await recordSubjectDsrAction(ctx.container, {
    action: 'estimate',
    tenantId: authorized.scope.tenantId,
    organizationId: authorized.scope.organizationId,
    actorUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
    identifierKinds: (parsed.data.identifiers ?? []).map((entry) => entry.kind),
    subjectCount: parsed.data.subjects.length,
    totalRecords: estimate.totals.records,
    totalFiles: estimate.totals.files,
  })

  return NextResponse.json(estimate)
}

const estimateResponseSchema = z.object({
  classes: z.array(
    z.object({
      classId: z.string(),
      moduleId: z.string(),
      sections: z.array(z.object({ key: z.string(), records: z.number() })),
      records: z.number(),
      files: z.number(),
      bytes: z.number().nullable(),
      method: z.enum(['count', 'full_read']),
      capped: z.boolean(),
      status: z.enum(['ok', 'failed']),
    }),
  ),
  totals: z.object({
    records: z.number(),
    files: z.number(),
    bytes: z.number(),
  }),
  notCovered: z.array(
    z.object({
      moduleId: z.string(),
      reason: z.string(),
      tables: z.array(z.string()).optional(),
    }),
  ),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'GDPR subject dry run',
  methods: {
    POST: {
      summary: 'Estimate record and file counts per module for confirmed subjects',
      description:
        'Calls countSubject on each applicable privacy handler (falling back to a capped full read) and returns per-module counts plus modules without a subject exporter. Nothing is written.',
      requestBody: { contentType: 'application/json', schema: dataExitSubjectEstimateSchema },
      responses: [{ status: 200, description: 'Per-module dry run counts', schema: estimateResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.subject_export or scope access', schema: dataExitErrorSchema },
        { status: 404, description: 'Organization or tenant not found', schema: dataExitErrorSchema },
      ],
    },
  },
}
