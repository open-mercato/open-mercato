import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc, OpenApiMethodDoc } from '@open-mercato/shared/lib/openapi'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { collectDeclaredPortalFeatures } from '@open-mercato/core/modules/customer_accounts/lib/portalFeatureCatalog'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customer_accounts.roles.manage'] },
}

export async function GET() {
  return NextResponse.json({ items: collectDeclaredPortalFeatures(getModules() ?? []) })
}

const portalFeatureSchema = z.object({
  id: z.string(),
  title: z.string(),
  module: z.string(),
})

const portalFeaturesMethodDoc: OpenApiMethodDoc = {
  summary: 'List declared portal features',
  description: 'Returns the customer portal features declared by the enabled modules — `portal.*` ACL features and the features granted through `defaultCustomerRoleFeatures` — for the portal role editor.',
  tags: ['Customer Accounts Admin'],
  responses: [
    {
      status: 200,
      description: 'Declared portal features, sorted by id',
      schema: z.object({ items: z.array(portalFeatureSchema) }),
    },
  ],
  errors: [
    { status: 401, description: 'Not authenticated', schema: z.object({ error: z.string() }) },
    { status: 403, description: 'Missing customer_accounts.roles.manage', schema: z.object({ error: z.string() }) },
  ],
}

export const openApi: OpenApiRouteDoc = {
  summary: 'List declared portal features',
  methods: {
    GET: portalFeaturesMethodDoc,
  },
}
