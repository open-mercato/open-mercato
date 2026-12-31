import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { mapExampleScopeError, resolveExampleRequestScope } from '../_orgScope'
import {
  exampleErrorSchema,
  exampleTag,
  optionsResponseSchema,
} from '../openapi'
import { normalizeCustomFieldOptions } from '@open-mercato/shared/modules/entities/options'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('example')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['example.todos.view'] },
}

export async function GET(request: Request) {
  try {
    const auth = await getAuthFromRequest(request)
    if (!auth?.sub || !auth.tenantId) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const container = await createRequestContainer()
    const resolvedScope = await resolveExampleRequestScope({
      container,
      auth,
      request,
      allowAllOrganizations: false,
    })

    const scopedOrganizationIds = resolvedScope.organizationIds
    const organizationId = resolvedScope.organizationId
    if (!organizationId && (!scopedOrganizationIds || scopedOrganizationIds.length === 0)) {
      return Response.json({ error: 'Forbidden' }, { status: 403 })
    }

    const organizationClause = scopedOrganizationIds && scopedOrganizationIds.length > 1
      ? { $or: [{ organizationId: { $in: scopedOrganizationIds } }, { organizationId: null }] }
      : { $or: [{ organizationId: organizationId ?? scopedOrganizationIds?.[0] ?? null }, { organizationId: null }] }

    const em = container.resolve<EntityManager>('em')
    const rows = await em.find(CustomFieldValue, {
      entityId: 'example:todo',
      fieldKey: 'labels',
      $and: [
        organizationClause,
        { $or: [{ tenantId: resolvedScope.tenantId }, { tenantId: null }] },
      ],
    })
    const set = new Set<string>()
    for (const row of rows) {
      const raw = row.valueText || row.valueMultiline || ''
      const value = raw.trim()
      if (!value) continue
      set.add(value)
    }
    // Also include static options from the field definition if provided
    const def = await em.findOne(CustomFieldDef, {
      entityId: 'example:todo',
      key: 'labels',
      $and: [
        organizationClause,
        { $or: [{ tenantId: resolvedScope.tenantId }, { tenantId: null }] },
      ],
    })
    const opts = normalizeCustomFieldOptions(def?.configJson?.options)
    for (const o of opts) {
      const s = String(o.value || '').trim()
      if (s) set.add(s)
    }
    const items = Array.from(set).map((t) => ({ value: t, label: t }))
    return new Response(JSON.stringify({ items }), { headers: { 'content-type': 'application/json' } })
  } catch (e) {
    const scopeResponse = await mapExampleScopeError(e)
    if (scopeResponse) return scopeResponse
    logger.error('Failed to resolve example tag options', { error: e })
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

const tagsGetDoc: OpenApiMethodDoc = {
  summary: 'List example tags',
  description: 'Returns tag options collected from custom field values and dictionary configuration.',
  tags: [exampleTag],
  responses: [
    { status: 200, description: 'Available tag options.', schema: optionsResponseSchema },
  ],
  errors: [
    { status: 401, description: 'Authentication required', schema: exampleErrorSchema },
    { status: 403, description: 'Organization scope forbidden', schema: exampleErrorSchema },
    { status: 422, description: 'Selected organization is no longer available', schema: exampleErrorSchema },
    { status: 500, description: 'Failed to resolve tags', schema: exampleErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: exampleTag,
  summary: 'Example tag suggestions',
  methods: {
    GET: tagsGetDoc,
  },
}
