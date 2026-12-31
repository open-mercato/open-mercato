import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { E } from '@/.mercato/generated/entities.ids.generated'
import { id, name } from '@/.mercato/generated/entities/organization'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { mapExampleScopeError, resolveExampleRequestScope } from '../_orgScope'
import {
  exampleErrorSchema,
  exampleOrganizationResponseSchema,
  exampleTag,
  organizationQuerySchema,
} from '../openapi'

const logger = createLogger('example').child({ component: 'organizations-route' })

type OrganizationRow = {
  id: string
  name: string | null
}

export const metadata = {
  GET: {
    requireAuth: true,
    requireFeatures: ['example.todos.view']
  },
  POST: {
    requireAuth: true,
    requireFeatures: ['example.todos.manage']
  },
  PUT: {
    requireAuth: true,
    requireFeatures: ['example.todos.manage']
  },
  DELETE: {
    requireAuth: true,
    requireFeatures: ['example.todos.manage']
  }
}

// The dispatcher has already verified auth and passes it in `ctx`; fall back to request auth
// when the handler is called directly (tests).
export async function GET(request: Request, ctx?: { auth?: AuthContext | null }) {
  try {
    const auth = ctx?.auth ?? (await getAuthFromRequest(request))

    if (!auth?.sub || !auth.tenantId) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const container = await createRequestContainer()
    const resolvedScope = await resolveExampleRequestScope({
      container,
      auth,
      request,
      allowAllOrganizations: true,
    })

    const url = new URL(request.url)
    const requestedIds = parseCommaSeparatedList(url.searchParams.get('ids'))

    if (requestedIds.length === 0) {
      return Response.json({ items: [] })
    }

    const scopedOrganizationIds = resolvedScope.organizationIds
    const visibleIds = scopedOrganizationIds !== null
      ? requestedIds.filter((candidate) => scopedOrganizationIds.includes(candidate))
      : requestedIds

    if (visibleIds.length === 0) {
      return Response.json({ items: [] })
    }

    const queryEngine = container.resolve<QueryEngine>('queryEngine')
    // Query organizations. Typing the result parameter keeps the projection honest:
    // adding a field to `fields` without adding it to `OrganizationRow` fails to compile.
    const res = await queryEngine.query<OrganizationRow>(E.directory.organization, {
      tenantId: resolvedScope.tenantId,
      ...(scopedOrganizationIds !== null ? { organizationIds: scopedOrganizationIds } : {}),
      fields: [id, name],
      filters: [
        { field: 'id', op: 'in', value: visibleIds }
      ]
    })

    const organizations = res.items.map((org) => ({
      id: org.id,
      name: org.name,
    }))

    return Response.json({ items: organizations })
  } catch (error) {
    const scopeResponse = await mapExampleScopeError(error)
    if (scopeResponse) return scopeResponse
    logger.error('Failed to resolve organization labels', { err: error })
    return Response.json({ error: 'Internal server error' }, { status: 500 })
  }
}

const organizationsGetDoc: OpenApiMethodDoc = {
  summary: 'Resolve organization labels',
  description: 'Fetches organization names for the provided identifiers within the current tenant scope.',
  tags: [exampleTag],
  query: organizationQuerySchema,
  responses: [
    { status: 200, description: 'Resolved organizations.', schema: exampleOrganizationResponseSchema },
  ],
  errors: [
    { status: 401, description: 'Authentication required', schema: exampleErrorSchema },
    { status: 403, description: 'Organization scope forbidden', schema: exampleErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: exampleErrorSchema },
    { status: 500, description: 'Unexpected server error', schema: exampleErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  summary: 'Example organizations lookup',
  methods: {
    GET: organizationsGetDoc,
  },
}
