import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getSupportedPrivacyCustomFieldEntityIds } from '@open-mercato/shared/modules/privacy'
import { apiError, resolveDataExitRequest, resolveDataExitScopeAccess } from '../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../lib/apiSchemas'
import { buildSubjectPrivacyRegistry } from '../../../lib/subjectRegistry'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view'] },
}

export async function GET(req: Request) {
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  if (ctx.access && !ctx.access.isSuperAdmin && ctx.access.tenantId) {
    const [exp, anon, del] = await Promise.all([
      resolveDataExitScopeAccess(ctx, ctx.access.tenantId, ['data_exit.subject_export']),
      resolveDataExitScopeAccess(ctx, ctx.access.tenantId, ['data_exit.subject_anonymize']),
      resolveDataExitScopeAccess(ctx, ctx.access.tenantId, ['data_exit.subject_delete']),
    ])
    const hasAny =
      exp.tenantWide ||
      exp.visibleOrganizationIds.size > 0 ||
      anon.tenantWide ||
      anon.visibleOrganizationIds.size > 0 ||
      del.tenantWide ||
      del.visibleOrganizationIds.size > 0
    if (!hasAny) return apiError('subject_forbidden', 403)
  }
  const { translate } = await resolveTranslations()
  const registry = buildSubjectPrivacyRegistry(undefined, translate, {
    orm: ctx.em,
    container: ctx.container,
  })
  return NextResponse.json({
    items: registry.identifierKinds.map((entry) => ({
      kind: entry.kind,
      label: entry.label,
      normalize: entry.normalize,
      ...(entry.subjectKind ? { subjectKind: entry.subjectKind } : {}),
      modules: entry.modules,
    })),
    supportedEntityIds: getSupportedPrivacyCustomFieldEntityIds(),
  })
}

const identifierKindResponseSchema = z.object({
  items: z.array(
    z.object({
      kind: z.string(),
      label: z.string(),
      normalize: z.string(),
      subjectKind: z.string().optional(),
      modules: z.array(z.string()),
    }),
  ),
  supportedEntityIds: z.array(z.string()).optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'GDPR subject identifier kinds',
  methods: {
    GET: {
      summary: 'List enabled GDPR subject identifier kinds',
      description: 'Returns only identifier kinds declared by at least one enabled module privacy data class.',
      responses: [{ status: 200, description: 'Available identifier kinds', schema: identifierKindResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.subject_export', schema: dataExitErrorSchema },
      ],
    },
  },
}
