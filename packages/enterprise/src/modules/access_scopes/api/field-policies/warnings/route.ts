import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { accessScopeFieldPolicyWarningsResponseSchema } from '../../../data/validators'
import { resolveAccessSubjectPrincipalId } from '../../../lib/principal'
import { defaultFieldPolicyWarningDeps, listFieldPolicyWarnings } from '../../../services/fieldPolicyWarnings'

type OrganizationScopeRbac = {
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: string[] | null }>
}

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['access_scopes.fields.view'] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const rbac = container.resolve<OrganizationScopeRbac>('rbacService')
  const callerOrganizationIds = typeof rbac.resolveFeatureOrganizationScope === 'function'
    ? (await rbac.resolveFeatureOrganizationScope(
      resolveAccessSubjectPrincipalId({ userId: auth.sub, apiKeyId: auth.isApiKey === true ? (auth.keyId ?? null) : null }),
      ['access_scopes.fields.view'],
      { tenantId: auth.tenantId },
    )).organizations
    : null
  if (callerOrganizationIds?.length === 0) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.forbidden', 'Access denied.') }, { status: 403 })
  }
  return NextResponse.json(await listFieldPolicyWarnings(container, auth.tenantId, defaultFieldPolicyWarningDeps, callerOrganizationIds))
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Field policy warnings',
  methods: {
    GET: {
      summary: 'Channels that field policies do not filter',
      description: 'Lists active webhook subscriptions whose events carry a record type with a stored field policy. Field policies do not filter outbound webhook payloads, so these subscriptions may send protected values. The webhooks module is optional; `sources` reports which channels were checked.',
      responses: [
        { status: 200, description: 'Warnings', schema: accessScopeFieldPolicyWarningsResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing access_scopes.fields.view, or no company in its scope', schema: errorSchema },
      ],
    },
  },
}
