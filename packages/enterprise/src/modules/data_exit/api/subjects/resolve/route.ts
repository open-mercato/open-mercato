import { NextResponse } from 'next/server'
import { z } from 'zod'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dataExitSubjectResolveSchema } from '../../../data/validators'
import {
  apiError,
  authorizeErasureScope,
  authorizeSubjectScope,
  resolveDataExitRequest,
} from '../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../lib/apiSchemas'
import { recordSubjectDsrAction } from '../../../lib/subjectAudit'
import { buildSubjectPrivacyRegistry } from '../../../lib/subjectRegistry'
import { resolveSubjects } from '../../../lib/subjectResolver'
import { DataExitError } from '../../../lib/tableJsonExporter'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function POST(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved

  const parsed = dataExitSubjectResolveSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return apiError('validation_failed', 400, { fieldErrors: parsed.error.flatten().fieldErrors })
  }

  const intent = parsed.data.intent ?? 'export'
  const authorized =
    intent === 'export'
      ? await authorizeSubjectScope(ctx, parsed.data)
      : await authorizeErasureScope(ctx, {
          tenantId: parsed.data.tenantId,
          organizationId: parsed.data.organizationId,
          mode: intent,
          hardDeletePolicy: 'strict',
        })
  if (!authorized.ok) return authorized.response

  const registry = buildSubjectPrivacyRegistry(undefined, undefined, {
    orm: ctx.em,
    container: ctx.container,
    requireOrmMetadata: true,
  })
  let result
  try {
    result = await resolveSubjects(
      { container: ctx.container, registry },
      {
        scope: {
          tenantId: authorized.scope.tenantId,
          ...(authorized.scope.organizationId ? { organizationId: authorized.scope.organizationId } : {}),
        },
        identifiers: parsed.data.identifiers,
      },
    )
  } catch (error) {
    if (error instanceof DataExitError && error.code === 'unknown_identifier_kind') {
      return apiError('unknown_identifier_kind', 422)
    }
    throw error
  }

  await recordSubjectDsrAction(ctx.container, {
    action: 'resolve',
    tenantId: authorized.scope.tenantId,
    organizationId: authorized.scope.organizationId,
    actorUserId: ctx.auth.isApiKey ? null : ctx.auth.sub,
    identifierKinds: parsed.data.identifiers.map((entry) => entry.kind),
    subjectCount: result.subjects.length,
    scanIncomplete: result.scanIncomplete,
  })

  return NextResponse.json(result)
}

const resolveResponseSchema = z.object({
  subjects: z.array(
    z.object({
      kind: z.string(),
      id: z.string(),
      maskedLabel: z.string(),
      matchedBy: z.array(z.object({ kind: z.string(), moduleId: z.string() })),
      defaultSelected: z.boolean(),
    }),
  ),
  unmatchedKinds: z.array(z.string()),
  scanIncomplete: z.boolean(),
  lookupFailures: z.array(z.object({ classId: z.string(), moduleId: z.string() })).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Resolve GDPR data subjects',
  methods: {
    POST: {
      summary: 'Resolve candidate data subjects by identifiers',
      description:
        'Matches identifiers across enabled privacy data classes and returns masked candidates for human confirmation. If any lookup fails, returns partial results with scanIncomplete and the affected classes in lookupFailures. Logs identifier kinds and counts (never raw values) in the action log.',
      requestBody: { contentType: 'application/json', schema: dataExitSubjectResolveSchema },
      responses: [{ status: 200, description: 'Matched candidate subjects', schema: resolveResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid input', schema: dataExitErrorSchema },
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.subject_export or scope access', schema: dataExitErrorSchema },
        { status: 404, description: 'Organization or tenant not found', schema: dataExitErrorSchema },
        { status: 422, description: 'unknown_identifier_kind', schema: dataExitErrorSchema },
      ],
    },
  },
}
