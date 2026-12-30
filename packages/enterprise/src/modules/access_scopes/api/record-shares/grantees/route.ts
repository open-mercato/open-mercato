import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  accessScopeShareGranteeListResponseSchema,
  accessScopeShareGranteeQuerySchema,
} from '../../../data/validators'
import { RECORD_SHARES_SHARE_FEATURE } from '../../../lib/recordShareContract'
import { createGranteeDirectoryDeps, listShareGrantees } from '../../../services/recordShareGrantees'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [RECORD_SHARES_SHARE_FEATURE] },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const url = new URL(req.url)
  const parsed = accessScopeShareGranteeQuerySchema.safeParse({
    kind: url.searchParams.get('kind') ?? undefined,
    search: url.searchParams.get('search') ?? undefined,
    ids: url.searchParams.getAll('ids').join(',') || undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json({
      error: translate('access_scopes.errors.invalidShareGranteeQuery', 'Invalid grantee search.'),
      issues: parsed.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    }, { status: 400 })
  }
  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req, tenantId: auth.tenantId })
  if (scope.selectionRejected) {
    return NextResponse.json({ items: [] })
  }
  const items = await listShareGrantees(
    createGranteeDirectoryDeps(container),
    { tenantId: auth.tenantId, organizationIds: Array.isArray(scope.filterIds) ? scope.filterIds : null },
    parsed.data,
  )
  return NextResponse.json({ items })
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Share grantee directory',
  methods: {
    GET: {
      summary: 'Search users, teams or roles to share a record with',
      description: 'A minimal grantee directory for the share dialog, open to holders of access_scopes.record_shares.share (no auth.users.list, staff.view or auth.roles.list needed). Answers only from the caller tenant. Browsing and search reach users and teams of the organizations the caller can reach (the same organization scope as the users list) and skip super administrators; `ids` resolves labels tenant-wide, at most 100 ids. Users return id, display name (label) and email (description); teams and roles return id and name.',
      query: accessScopeShareGranteeQuerySchema,
      responses: [
        { status: 200, description: 'Matching grantees', schema: accessScopeShareGranteeListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid query', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing access_scopes.record_shares.share', schema: errorSchema },
      ],
    },
  },
}
