import { NextResponse } from 'next/server'
import { z } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveWidgetScope, type WidgetScopeContext } from '../utils'
import { createWidgetFeatureReadChecker } from '../readFeature'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveCustomerInteractionFeatureFlags } from '../../../../lib/interactionFeatureFlags'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  listLegacyTodoRows,
  listCanonicalTodoRows,
  sortTodoRows,
  type CustomerTodoRow,
} from '../../../../lib/todoCompatibility'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { CustomerInteraction } from '../../../../data/entities'
import { filterReadableCanonicalTodoRows, filterRowsForRecordReadOrmScope } from '../../../../lib/recordAccess'

const logger = createLogger('customers')

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(20).default(5),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['dashboards.view', 'customers.widgets.todos'] },
}

type WidgetContext = WidgetScopeContext & { limit: number }

async function resolveContext(
  req: Request,
  translate: (key: string, fallback?: string) => string,
): Promise<WidgetContext> {
  const url = new URL(req.url)
  const rawQuery: Record<string, string> = {}
  for (const [key, value] of url.searchParams.entries()) {
    rawQuery[key] = value
  }
  const parsed = querySchema.safeParse(rawQuery)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: translate('customers.errors.invalid_query', 'Invalid query parameters') })
  }

  const { container, em, tenantId, organizationIds, isUnrestrictedOrganizationScope, auth } =
    await resolveWidgetScope(req, translate, {
      tenantId: parsed.data.tenantId ?? null,
      organizationId: parsed.data.organizationId ?? null,
    })

  return {
    container,
    em,
    tenantId,
    organizationIds,
    isUnrestrictedOrganizationScope,
    auth,
    limit: parsed.data.limit,
  }
}

export async function GET(req: Request) {
  const { translate } = await resolveTranslations()
  try {
    const { container, em, tenantId, organizationIds, isUnrestrictedOrganizationScope, auth: requestAuth, limit } =
      await resolveContext(req, translate)
    const recordAccess = resolveRouteRecordReadGuard(container, { request: req, auth: requestAuth })
    const canRead = createWidgetFeatureReadChecker(
      container?.resolve<RbacService>('rbacService'),
      requestAuth?.sub,
      tenantId,
    )
    const auth = {
      tenantId,
      orgId: organizationIds?.[0] ?? null,
      sub: 'customers.dashboard.todos',
    }
    const flags = await resolveCustomerInteractionFeatureFlags(container, tenantId)
    const mergedWindow = Math.min(limit * 4, 50)
    const isUnrestricted = isUnrestrictedOrganizationScope === true
    const interactionAccessScope = await recordAccess.ormScope(E.customers.customer_interaction, em, CustomerInteraction)
    const rows = flags.unified
      ? (await listCanonicalTodoRows(
          em,
          container,
          auth,
          organizationIds?.[0] ?? null,
          organizationIds ?? null,
          { pagination: { page: 1, pageSize: limit }, isUnrestricted, accessScope: interactionAccessScope },
        )).items
      : await Promise.all([
          listLegacyTodoRows(
            em,
            container.resolve('queryEngine') as QueryEngine,
            tenantId,
            organizationIds ?? null,
            undefined,
            { limit: mergedWindow, isUnrestricted },
          ),
          listCanonicalTodoRows(
            em,
            container,
            auth,
            organizationIds?.[0] ?? null,
            organizationIds ?? null,
            {
              includeDeleted: true,
              limit: mergedWindow,
              isUnrestricted,
            },
          ),
        ]).then(([legacyRows, canonicalRows]) =>
          sortTodoRows([
            ...legacyRows.filter((row) => !canonicalRows.bridgeIds.has(row.todoId)),
            ...canonicalRows.items,
          ]),
        )

    const interactionReadableRows = flags.unified
      ? await filterRowsForRecordReadOrmScope(
          recordAccess,
          interactionAccessScope,
          E.customers.customer_interaction,
          rows,
          (row: CustomerTodoRow) => row.todoId,
        )
      : await filterReadableCanonicalTodoRows(recordAccess, rows)
    const readableRows = await recordAccess.filterRows(
      E.customers.customer_entity,
      interactionReadableRows,
      (row: CustomerTodoRow) => row.customer?.id ?? null,
    )
    const items: Array<{
      id: CustomerTodoRow['id']
      todoId: CustomerTodoRow['todoId']
      todoSource: CustomerTodoRow['todoSource']
      todoTitle: string | null
      createdAt: CustomerTodoRow['createdAt']
      organizationId: string | null
      _integrations: CustomerTodoRow['_integrations'] | undefined
      entity: {
        id: string | null
        displayName: string | null
        kind: string | null
        ownerUserId: null
      }
    }> = []
    for (const row of readableRows.slice(0, limit)) {
      const entity = row.customer ?? null
      // The todo itself is widget data, but the linked customer's name must stay hidden
      // when the caller cannot read that record's kind in its organization (#12658).
      const entityReadable = entity?.id
        ? await canRead(
            entity.kind === 'company' ? 'customers.companies.view' : 'customers.people.view',
            row.organizationId ?? null,
          )
        : false
      items.push({
        id: row.id,
        todoId: row.todoId,
        todoSource: row.todoSource,
        todoTitle: row.todoTitle ?? null,
        createdAt: row.createdAt,
        organizationId: row.organizationId ?? null,
        _integrations: row._integrations ?? undefined,
        entity: entity?.id
          ? {
              id: entity.id,
              displayName: entityReadable ? entity.displayName ?? null : null,
              kind: entity.kind ?? null,
              ownerUserId: null,
            }
          : {
            id: null,
            displayName: null,
            kind: null,
            ownerUserId: null,
          },
      })
    }

    return NextResponse.json({ items })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    logger.error('customers.widgets.todos failed', { err })
    return NextResponse.json(
      { error: translate('customers.widgets.todos.error', 'Failed to load customer tasks') },
      { status: 500 }
    )
  }
}

const customerTodoWidgetItemSchema = z.object({
  id: z.string().uuid(),
  todoId: z.string().uuid(),
  todoSource: z.string(),
  todoTitle: z.string().nullable().optional(),
  createdAt: z.string(),
  _integrations: z.record(z.string(), z.unknown()).optional(),
  organizationId: z.string().uuid().nullable().optional(),
  entity: z
    .object({
      id: z.string().uuid().nullable(),
      displayName: z.string().nullable(),
      kind: z.string().nullable(),
      ownerUserId: z.string().uuid().nullable().optional(),
    })
    .passthrough(),
})

const customerTodoWidgetResponseSchema = z.object({
  items: z.array(customerTodoWidgetItemSchema),
})

const widgetErrorSchema = z.object({
  error: z.string(),
})

export const openApi: OpenApiRouteDoc = {
  tag: 'Customers',
  summary: 'Customer todos widget',
  methods: {
    GET: {
      summary: 'Fetch recent customer tasks',
      description: 'Returns the most recent customer tasks for display on dashboards, including legacy compatibility rows when needed.',
      query: querySchema,
      responses: [
        { status: 200, description: 'Widget payload', schema: customerTodoWidgetResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid query parameters', schema: widgetErrorSchema },
        { status: 401, description: 'Unauthorized', schema: widgetErrorSchema },
        { status: 403, description: 'Requested scope is not accessible', schema: widgetErrorSchema },
        { status: 500, description: 'Widget failed to load', schema: widgetErrorSchema },
      ],
    },
  },
}
