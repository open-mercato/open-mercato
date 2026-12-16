import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { createCustomersCrudOpenApi, createPagedListResponseSchema } from '../../openapi'
import { resolveCustomerInteractionFeatureFlags } from '../../../lib/interactionFeatureFlags'
import { resolveCustomersRequestContext } from '../../../lib/interactionRequestContext'
import {
  filterTodoRows,
  listCanonicalTodoRows,
  listLegacyTodoRows,
  normalizeTodoSearch,
  paginateTodoRows,
  sortTodoRows,
} from '../../../lib/todoCompatibility'
import { createLogger } from '@open-mercato/shared/lib/logger'
<<<<<<< HEAD
=======
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { filterReadableCanonicalTodoRows, filterRowsByCustomerParents } from '../../../lib/recordAccess'
import { CustomerInteraction } from '../../../data/entities'
import { E } from '#generated/entities.ids.generated'
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

const logger = createLogger('customers')

const querySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  pageSize: z.coerce.number().min(1).max(100).default(50),
  search: z.string().optional(),
  all: z.string().optional(),
  entityId: z.string().uuid().optional(),
})

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['customers.interactions.view'] },
}

// Per-source fetch cap used when compatibility mode must merge legacy todo
// links and canonical task rows without DB-side union. Bounds memory on
// tenants with large task history.
const MERGED_TASK_FETCH_CAP = 2000

export async function GET(request: Request): Promise<Response> {
  const { translate } = await resolveTranslations()
  try {
    const { auth, em, organizationIds, container, selectedOrganizationId, scope } =
      await resolveCustomersRequestContext(request)
    const query = querySchema.parse(Object.fromEntries(new URL(request.url).searchParams))
    const flags = await resolveCustomerInteractionFeatureFlags(container, auth.tenantId)
    const exportAll = parseBooleanToken(query.all) === true
    const isUnrestricted = isUnrestrictedOrganizationScope({
      isSuperAdmin: auth.isSuperAdmin === true,
      allowedOrganizationIds: scope?.allowedIds,
    })
    if (!isUnrestricted && (!organizationIds || organizationIds.length === 0)) {
      logger.warn('customers.interactions.tasks.list collapsed organization scope', {
        tenantId: auth.tenantId,
        organizationIds,
        selectedId: scope?.selectedId ?? null,
        allowedIdsCount: scope?.allowedIds?.length ?? null,
      })
      return NextResponse.json({
        items: [],
        total: 0,
        page: exportAll ? 1 : query.page,
        pageSize: exportAll ? 0 : query.pageSize,
        totalPages: 1,
      })
    }
    const search = normalizeTodoSearch(query.search)
    const queryEngine = container.resolve('queryEngine') as QueryEngine
<<<<<<< HEAD
=======
    const recordAccess = resolveRouteRecordReadGuard(container, { request, auth })
    const readTodoParents = (row: CustomerTodoRow) => ({ entityId: row.customer?.id ?? null })
    const filterReadableTodoRows = async (rows: CustomerTodoRow[]): Promise<CustomerTodoRow[]> => {
      if (!recordAccess.isActive || rows.length === 0) return rows
      return filterRowsByCustomerParents(
        recordAccess,
        await filterReadableCanonicalTodoRows(recordAccess, rows),
        readTodoParents,
      )
    }
>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))

    if (flags.unified) {
      const interactionAccessScope = await recordAccess.ormScope(E.customers.customer_interaction, em, CustomerInteraction)
      const canonical = await listCanonicalTodoRows(
        em,
        container,
        auth,
        selectedOrganizationId,
        organizationIds,
        {
          entityId: query.entityId,
          pagination: exportAll ? null : { page: query.page, pageSize: query.pageSize },
          searchText: search,
          isUnrestricted,
<<<<<<< HEAD
        },
      )
      const total = canonical.total
      return NextResponse.json({
        items: canonical.items,
        total,
        page: exportAll ? 1 : query.page,
        pageSize: exportAll ? canonical.items.length : query.pageSize,
        totalPages: exportAll ? 1 : Math.max(1, Math.ceil(total / query.pageSize)),
      })
    }

    const legacyWindow = exportAll
      ? null
      : Math.min(
          MERGED_TASK_FETCH_CAP,
          Math.max(query.pageSize, query.page * query.pageSize + query.pageSize),
        )
=======
          accessScope: interactionAccessScope,
          recordAccess,
        },
      )
      return NextResponse.json({
        items: canonical.items,
        total: canonical.total,
        page: exportAll ? 1 : query.page,
        pageSize: exportAll ? canonical.items.length : query.pageSize,
        totalPages: exportAll ? 1 : Math.max(1, Math.ceil(canonical.total / query.pageSize)),
      })
    }

    if (search) {
      const result = await searchMergedTodoRows(
        em, container, queryEngine, auth, selectedOrganizationId, organizationIds,
        {
          entityId: query.entityId,
          exportAll,
          isUnrestricted,
          page: query.page,
          pageSize: query.pageSize,
          search,
          ...(recordAccess.isActive ? { filterReadable: filterReadableTodoRows } : {}),
        },
      )
      return NextResponse.json(result)
    }

    if (!exportAll) {
      const merged = await listMergedTodoPage(
        em,
        queryEngine,
        container,
        auth,
        selectedOrganizationId,
        organizationIds,
        {
          entityId: query.entityId,
          page: query.page,
          pageSize: query.pageSize,
          isUnrestricted,
          recordAccess,
        },
      )
      return NextResponse.json({
        items: merged.items,
        total: merged.total,
        page: query.page,
        pageSize: query.pageSize,
        totalPages: Math.max(1, Math.ceil(merged.total / query.pageSize)),
      })
    }

>>>>>>> 6d17525e81 (fix(security): remediate all 32 canonical security findings across core, enterprise, checkout, events, and CLI (#12644))
    const [legacyRows, canonicalRows] = await Promise.all([
      listLegacyTodoRows(em, queryEngine, auth.tenantId, organizationIds, query.entityId, {
        limit: legacyWindow,
        isUnrestricted,
      }),
      listCanonicalTodoRows(
        em,
        container,
        auth,
        selectedOrganizationId,
        organizationIds,
        {
          entityId: query.entityId,
          includeDeleted: true,
          limit: legacyWindow,
          isUnrestricted,
        },
      ),
    ])
    const mergedRows = [
      ...legacyRows.filter((row) => !canonicalRows.bridgeIds.has(row.todoId)),
      ...canonicalRows.items,
    ]
    const filteredRows = filterTodoRows(sortTodoRows(mergedRows), search)
    const paged = paginateTodoRows(filteredRows, query.page, query.pageSize, exportAll)

    return NextResponse.json({
      items: paged.items,
      total: paged.total,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
    })
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: translate('customers.errors.validationFailed', 'Validation failed'), details: err.issues }, { status: 400 })
    }
    logger.error('customers.interactions.tasks.get failed', { err })
    return NextResponse.json({ error: translate('customers.errors.internalError', 'Internal server error') }, { status: 500 })
  }
}

const todoItemSchema = z.object({
  id: z.string(),
  todoId: z.string(),
  todoSource: z.string(),
  todoTitle: z.string().nullable(),
  todoIsDone: z.boolean().nullable(),
  todoPriority: z.number().nullable().optional(),
  todoSeverity: z.string().nullable().optional(),
  todoDescription: z.string().nullable().optional(),
  todoDueAt: z.string().nullable().optional(),
  todoTimezone: z.string().nullable().optional(),
  todoCustomValues: z.record(z.string(), z.unknown()).nullable().optional(),
  todoOrganizationId: z.string().nullable(),
  organizationId: z.string(),
  tenantId: z.string(),
  createdAt: z.string(),
  externalHref: z.string().nullable().optional(),
  _integrations: z.record(z.string(), z.unknown()).optional(),
  customer: z.object({
    id: z.string().nullable(),
    displayName: z.string().nullable(),
    kind: z.string().nullable(),
  }),
})

export const openApi: OpenApiRouteDoc = createCustomersCrudOpenApi({
  resourceName: 'CustomerTask',
  querySchema,
  listResponseSchema: createPagedListResponseSchema(todoItemSchema),
})
