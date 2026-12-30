import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  accessScopeEffectiveAccessQuerySchema,
  accessScopeEffectiveAccessResponseSchema,
} from '../../data/validators'
import { buildEffectiveAccessReport, isEffectiveAccessExplainer } from '../../lib/effectiveAccess'
import { resolveAccessSubjectPrincipalId } from '../../lib/principal'
import { createRelationshipExplainerDeps, explainRelationshipLayer } from '../../services/relationshipExplainer'
import { createFieldExplainerDeps, explainFieldLayer } from '../../services/fieldExplainer'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.effective_access.view'] },
}

function readParam(url: URL, name: string): string | undefined {
  return url.searchParams.get(name) ?? undefined
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const url = new URL(req.url)
  const parsed = accessScopeEffectiveAccessQuerySchema.safeParse({
    userId: readParam(url, 'userId'),
    feature: readParam(url, 'feature'),
    organizationId: readParam(url, 'organizationId'),
    entityId: readParam(url, 'entityId'),
    recordId: readParam(url, 'recordId'),
    field: readParam(url, 'field'),
  })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.effectiveAccessQuery', 'Choose a user and a feature.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const explainer = container.resolve<unknown>('rbacService')
  if (!isEffectiveAccessExplainer(explainer)) {
    return NextResponse.json({ error: translate('access_scopes.errors.effectiveAccessUnavailable', 'Effective access cannot be evaluated right now.') }, { status: 503 })
  }
  const callerPrincipalId = resolveAccessSubjectPrincipalId({
    userId: auth.sub,
    apiKeyId: auth.isApiKey === true ? (auth.keyId ?? null) : null,
  })
  const scopeRbac = explainer as {
    resolveFeatureOrganizationScope?: (
      principalId: string,
      features: readonly string[],
      input: { tenantId: string | null },
    ) => Promise<{ organizations: string[] | null }>
  }
  const callerOrganizationIds = typeof scopeRbac.resolveFeatureOrganizationScope === 'function'
    ? (await scopeRbac.resolveFeatureOrganizationScope(
      callerPrincipalId,
      ['access_scopes.effective_access.view'],
      { tenantId: auth.tenantId },
    )).organizations
    : null
  if (Array.isArray(callerOrganizationIds) && callerOrganizationIds.length === 0) {
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Access denied.') }, { status: 403 })
  }
  const result = await buildEffectiveAccessReport({
    em: container.resolve<EntityManager>('em').fork(),
    explainer,
    tenantId: auth.tenantId,
    callerOrganizationIds,
    query: parsed.data,
    explainRelationship: (relationshipInput) => explainRelationshipLayer(relationshipInput, createRelationshipExplainerDeps(container)),
    explainFields: (fieldInput) => explainFieldLayer(fieldInput, createFieldExplainerDeps(container)),
  })
  if (!result.ok) {
    const message = result.reason === 'user_not_found'
      ? translate('access_scopes.errors.userNotFound', 'The selected user was not found.')
      : translate('access_scopes.errors.organizationNotFound', 'The selected organization was not found.')
    return NextResponse.json({ error: message }, { status: 404 })
  }
  return NextResponse.json(result.report)
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Effective access of a user',
  methods: {
    GET: {
      summary: 'Explain whether a user can use a feature in an organization',
      description: 'Evaluates the same resolution as the RBAC gate for a user of the caller tenant and returns a layered explanation (feature, companies, restrictions, relationship, fields). With `entityId` (a relationship-bound record type) the relationship layer reports the visibility policy, the broad grants, the team and subordinate reach (capped) and, with `recordId`, how the user relates to that record, including the shares that reach the user (directly, through a team or a role) and whether a share is what admits read or change access. For a field-bound record type the fields layer lists each governed field (optionally only `field`) with its level for the user in the record company (else `organizationId`, else tenant-wide grants), the reason (policy, reveal or edit feature, reveal-requires-action, derived source, record the user cannot change) and the companies where the user holds the reveal and edit features. Layers that are not implemented yet, or not requested, answer `not_evaluated`.',
      query: accessScopeEffectiveAccessQuerySchema,
      responses: [
        { status: 200, description: 'Layered effective-access explanation', schema: accessScopeEffectiveAccessResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing access_scopes.effective_access.view', schema: errorSchema },
        { status: 404, description: 'User or organization not found in the caller tenant', schema: errorSchema },
        { status: 503, description: 'The access scope RBAC service is not active', schema: errorSchema },
      ],
    },
  },
}
