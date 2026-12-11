import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getSelectedOrganizationFromRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  accessScopePageOrganizationQuerySchema,
  accessScopePageOrganizationResponseSchema,
} from '../../data/validators'
import { resolvePageOrganization } from '../../lib/pageOrganization'

export const metadata = {
  GET: { requireAuth: true },
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth?.tenantId) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const url = new URL(req.url)
  const parsed = accessScopePageOrganizationQuerySchema.safeParse({ path: url.searchParams.get('path') ?? undefined })
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.invalidPagePath', 'Invalid page path.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const result = await resolvePageOrganization({
    container,
    auth,
    pathname: parsed.data.path,
    cookieOrganizationId: getSelectedOrganizationFromRequest(req),
    translate,
  })
  return NextResponse.json(result)
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Effective organization of a backend page',
  methods: {
    GET: {
      summary: 'Resolve the effective organization for a backend page',
      description: 'Resolves the organization a backend page works in from the page required features and the preferred organization cookie. `adjusted` is true only when an access scope grant moves the page away from the preferred selection; the cookie is never changed.',
      query: accessScopePageOrganizationQuerySchema,
      responses: [
        { status: 200, description: 'Effective organization of the page', schema: accessScopePageOrganizationResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid page path', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
      ],
    },
  },
}
