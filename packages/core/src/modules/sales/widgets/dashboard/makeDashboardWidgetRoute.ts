import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityName, FilterQuery, FindOptions } from '@mikro-orm/core'
import type { CacheStrategy } from '@open-mercato/cache'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { runWithCacheTenant } from '@open-mercato/cache'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findAndCountWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveDateRange } from '@open-mercato/ui/backend/date-range'
import type { DatePeriodOption } from '../../api/dashboard/widgets/helpers'
import { resolveWidgetScope, type WidgetScopeContext } from '@open-mercato/core/modules/dashboards/lib/widgetScope'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { RecordReadOrmScope } from '@open-mercato/shared/lib/access/route'

const logger = createLogger('sales')

const WIDGET_CACHE_TTL = 120_000
const WIDGET_CACHE_SEGMENT_TTL = 86_400_000
const WIDGET_CACHE_SEGMENT_KEY = 'widget-data:__segment__'

const querySchema = z.object({
  limit: z.coerce.number().min(1).max(20).default(5),
  datePeriod: z.enum(['last24h', 'last7d', 'last30d', 'custom']).default('last24h'),
  customFrom: z.string().optional(),
  customTo: z.string().optional(),
  tenantId: z.string().uuid().optional(),
  organizationId: z.string().uuid().optional(),
})

type WidgetContext = WidgetScopeContext & {
  limit: number
  datePeriod: DatePeriodOption
  customFrom?: string
  customTo?: string
}

function normalizeOrganizationIds(organizationIds: string[] | null): string[] | null {
  if (organizationIds === null) return null
  const set = new Set(organizationIds)
  return Array.from(set).sort((a, b) => a.localeCompare(b))
}

function buildCacheKey(
  cacheId: string,
  params: {
    tenantId: string
    organizationIds: string[] | null
    limit: number
    datePeriod: DatePeriodOption
    customFrom?: string
    customTo?: string
  }
): string {
  const hash = createHash('sha256')
  hash.update(
    JSON.stringify({
      widget: cacheId,
      ...params,
      organizationIds: normalizeOrganizationIds(params.organizationIds),
    })
  )
  return `widget-data:${hash.digest('hex').slice(0, 16)}`
}

async function resolveContext(
  req: Request,
  translate: (key: string, fallback?: string) => string,
  requireFeatures: string[],
): Promise<WidgetContext> {
  const url = new URL(req.url)
  const rawQuery: Record<string, string> = {}
  for (const [key, value] of url.searchParams.entries()) rawQuery[key] = value
  const parsed = querySchema.safeParse(rawQuery)
  if (!parsed.success) {
    throw new CrudHttpError(400, { error: translate('sales.errors.invalid_query', 'Invalid query parameters') })
  }

  const { container, em, tenantId, organizationIds: rawOrganizationIds, auth } = await resolveWidgetScope(req, translate, {
    tenantId: parsed.data.tenantId ?? null,
    organizationId: parsed.data.organizationId ?? null,
  })

  let organizationIds = rawOrganizationIds
  if (parsed.data.organizationId) {
    const rbac = container.resolve<RbacService>('rbacService')
    const authorized = auth?.sub && await rbac.userHasAllFeatures(auth.sub, requireFeatures, {
      tenantId,
      organizationId: parsed.data.organizationId,
    })
    if (!authorized) {
      throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
    }
  }
  if (auth?.sub && Array.isArray(organizationIds) && organizationIds.length > 0) {
    const rbac = container.resolve<RbacService>('rbacService')
    const checks = await Promise.all(
      organizationIds.map(async (orgId) => (
        await rbac.userHasAllFeatures(auth.sub, requireFeatures, { tenantId, organizationId: orgId })
          ? orgId
          : null
      )),
    )
    const authorizedOrganizationIds = checks.filter((orgId): orgId is string => orgId !== null)
    if (authorizedOrganizationIds.length === 0) {
      throw new CrudHttpError(403, { error: translate('api.errors.forbidden', 'Forbidden') })
    }
    organizationIds = authorizedOrganizationIds
  }

  return {
    container,
    em,
    tenantId,
    organizationIds,
    auth,
    limit: parsed.data.limit,
    datePeriod: parsed.data.datePeriod,
    customFrom: parsed.data.customFrom,
    customTo: parsed.data.customTo,
  }
}

export interface DashboardWidgetRouteConfig<TEntity extends object, TItem extends Record<string, unknown>> {
  entity: { new (...args: unknown[]): TEntity }
  entityId?: string
  cacheId: string
  cacheTags: string[]
  feature: string
  documentViewFeature?: string
  mapItem: (entity: Record<string, unknown>) => TItem
  enrichItems?: (items: TItem[], scope: Pick<WidgetScopeContext, 'em' | 'tenantId' | 'organizationIds'>) => Promise<TItem[]>
  itemSchema: z.ZodTypeAny
  openApi: {
    summary: string
    description: string
    getSummary: string
    itemDescription: string
    errorFallback: string
  }
  errorPrefix: string
}

type WidgetResponse<TItem> = {
  items: TItem[]
  total: number
  dateRange: {
    from: string
    to: string
  }
}

const widgetErrorSchema = z.object({ error: z.string() })

export function makeDashboardWidgetRoute<TEntity extends object, TItem extends Record<string, unknown>>(config: DashboardWidgetRouteConfig<TEntity, TItem>) {
  const cacheTags = ['widget-data', ...config.cacheTags]
  const requireFeatures = ['dashboards.view', config.feature]
  if (config.documentViewFeature) requireFeatures.push(config.documentViewFeature)

  const metadata = {
    GET: { requireAuth: true, requireFeatures },
  }

  async function GET(req: Request) {
    const { translate } = await resolveTranslations()
    try {
      const { container, em, tenantId, organizationIds, auth, limit, datePeriod, customFrom, customTo } = await resolveContext(
        req,
        translate,
        requireFeatures,
      )
      const recordAccess = config.entityId
        ? resolveRouteRecordReadGuard(container, { request: req, auth })
        : null
      const accessScope: RecordReadOrmScope = recordAccess && config.entityId
        ? await recordAccess.ormScope(config.entityId, em, config.entity)
        : { kind: 'unrestricted' }
      const range = (() => {
        if (datePeriod === 'custom') {
          const from = customFrom ? new Date(customFrom) : new Date(0)
          const to = customTo ? new Date(customTo) : new Date()
          return { start: from, end: to }
        }
        const preset = datePeriod === 'last7d' ? 'last_7_days' : datePeriod === 'last30d' ? 'last_30_days' : 'today'
        return resolveDateRange(preset)
      })()

      if (accessScope.kind === 'deny') {
        const emptyResponse: WidgetResponse<TItem> = {
          items: [],
          total: 0,
          dateRange: { from: range.start.toISOString(), to: range.end.toISOString() },
        }
        return NextResponse.json(emptyResponse)
      }

      let cache: CacheStrategy | null = null
      if (!recordAccess?.isActive) {
        try {
          cache = container.resolve<CacheStrategy>('cache')
        } catch {
          cache = null
        }
      }

      const cacheKey = buildCacheKey(config.cacheId, { tenantId, organizationIds, limit, datePeriod, customFrom, customTo })
      const tenantScope = tenantId ?? null

      if (cache) {
        try {
          const cached = await runWithCacheTenant(tenantScope, () => cache!.get(cacheKey))
          if (cached && typeof cached === 'object' && 'items' in (cached as object)) {
            return NextResponse.json(cached)
          }
        } catch (err) {
          logger.debug('widget-cache read failed', { err })
        }
      }

      const where: FilterQuery<{ tenantId: string; deletedAt: Date | null; createdAt: Date; organizationId: string }> = {
        tenantId,
        deletedAt: null,
        createdAt: { $gte: range.start, $lte: range.end },
      }

      if (Array.isArray(organizationIds)) {
        const unique = Array.from(new Set(organizationIds))
        where.organizationId = unique.length === 1 ? unique[0] : { $in: unique }
      }

      const scopedWhere = accessScope.kind === 'filter' ? { $and: [where, accessScope.filter] } : where

      const organizationIdScope = Array.isArray(organizationIds) && organizationIds.length === 1 ? organizationIds[0] : null
      // Generic boundary: config.entity is a class constructor from the factory caller,
      // so we cast to EntityName/FilterQuery at the call site (matching findAndCountWithDecryption's own internal casts)
      const [entities, total] = await findAndCountWithDecryption(
        em,
        config.entity as EntityName<TEntity>,
        scopedWhere as FilterQuery<TEntity>,
        { limit, orderBy: { createdAt: 'desc' as const } } as FindOptions<TEntity>,
        { tenantId, organizationId: organizationIdScope },
      )

      const loadedRows = entities as unknown as Record<string, unknown>[]
      const readableRows = recordAccess && config.entityId && accessScope.kind === 'rows'
        ? await recordAccess.filterRows(config.entityId, loadedRows, (row) => row.id)
        : loadedRows
      const mappedItems = readableRows.map(config.mapItem)
      const projectedItems = recordAccess && config.entityId
        ? await recordAccess.projectRows(config.entityId, mappedItems)
        : mappedItems
      const items = config.enrichItems && projectedItems.length
        ? await config.enrichItems(projectedItems, { em, tenantId, organizationIds })
        : projectedItems

      const response: WidgetResponse<TItem> = {
        items,
        total: readableRows.length === loadedRows.length ? total : readableRows.length,
        dateRange: { from: range.start.toISOString(), to: range.end.toISOString() },
      }

      if (cache) {
        try {
          await runWithCacheTenant(tenantScope, () => cache!.set(cacheKey, response, { ttl: WIDGET_CACHE_TTL, tags: cacheTags }))
          await runWithCacheTenant(tenantScope, () => cache!.set(
            WIDGET_CACHE_SEGMENT_KEY,
            { updatedAt: response.dateRange.to },
            { ttl: WIDGET_CACHE_SEGMENT_TTL, tags: ['widget-data'] },
          ))
        } catch (err) {
          logger.debug('widget-cache write failed', { err })
        }
      }

      return NextResponse.json(response)
    } catch (err) {
      if (isCrudHttpError(err)) {
        return NextResponse.json(err.body, { status: err.status })
      }
      logger.error('dashboard widget route failed', { errorPrefix: config.errorPrefix, err })
      return NextResponse.json(
        { error: translate(`${config.errorPrefix}.error`, config.openApi.errorFallback) },
        { status: 500 },
      )
    }
  }

  const responseSchema = z.object({
    items: z.array(config.itemSchema),
    total: z.number(),
    dateRange: z.object({
      from: z.string(),
      to: z.string(),
    }),
  })

  const openApi: OpenApiRouteDoc = {
    tag: 'Sales',
    summary: config.openApi.summary,
    description: config.openApi.description,
    methods: {
      GET: {
        summary: config.openApi.getSummary,
        query: querySchema,
        responses: [{ status: 200, description: config.openApi.itemDescription, schema: responseSchema }],
        errors: [
          { status: 400, description: 'Invalid query parameters', schema: widgetErrorSchema },
          { status: 401, description: 'Unauthorized', schema: widgetErrorSchema },
          { status: 403, description: 'Forbidden', schema: widgetErrorSchema },
          { status: 500, description: 'Widget failed to load', schema: widgetErrorSchema },
        ],
      },
    },
  }

  return { GET, metadata, openApi }
}
