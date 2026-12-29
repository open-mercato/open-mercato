import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { NextResponse } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isAdvancedFilterFieldParameter } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { readPgSqlState } from '@open-mercato/shared/lib/db/pg-errors'
import type { CrudExportFormat } from '@open-mercato/shared/lib/crud/exporters'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { enrichCustomerDetailResponse } from './detailResponseEnrichment'
import {
  InteractionRecencyError,
  loadLastContactedAt,
  resolveLastContactAccess,
  type LastContactParent,
  type LastContactTarget,
} from './interactionRecency'

type ListContext = { request?: Request; auth: AuthContext | null; container: AwilixContainer }
type TargetOptions = { target: LastContactTarget }
type DetailArguments = Parameters<typeof enrichCustomerDetailResponse>
type DetailContext = {
  request: Request
  auth: NonNullable<AuthContext>
  container: AwilixContainer
  em: EntityManager
  record: { id: string; organizationId: string | null; tenantId: string | null }
  enrichment: DetailArguments[2]
}

const logger = createLogger('customers')
const contexts = new WeakMap<Request, { auth: NonNullable<AuthContext>; container: AwilixContainer }>()
const cacheHeaders = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie, Authorization, X-Api-Key',
}
const filterKeys = new Set([
  'lastContactedAt', 'last_contacted_at', 'lastContactedAtFrom', 'lastContactedAtTo',
  'last_contacted_at_from', 'last_contacted_at_to',
])

export function rememberLastContactContext({ request, auth, container }: ListContext) {
  if (request && auth) contexts.set(request, { auth, container })
}

export function takeLastContactContext(request: Request) {
  const context = contexts.get(request)
  contexts.delete(request)
  return context
}

async function recencyFailure(error: unknown, target: LastContactTarget, parentCount: number) {
  const errorClass = error?.constructor?.name ?? 'Unknown'
  const sqlState = readPgSqlState(error)
  const attributes = { target, parentCount, errorClass, ...(sqlState ? { sqlState } : {}) }
  logger.error('Interaction recency failed', { component: 'interactionRecency', ...attributes })
  reportTelemetryError(new InteractionRecencyError(), {
    module: 'customers', code: 'customers.interaction_recency_failed', attributes,
  })
  const { translate } = await resolveTranslations()
  return { error: translate('customers.errors.last_contacted_unavailable', 'Could not load the last contact date.') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function listParents(items: unknown[]) {
  const rows: { item: Record<string, unknown>; parent: LastContactParent }[] = []
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const organizationId = typeof item.organization_id === 'string' ? item.organization_id : item.organizationId
    if (typeof organizationId === 'string') rows.push({ item, parent: { id: item.id, organizationId } })
  }
  return rows
}

async function applyListRecency(items: unknown[], { request, auth, container }: ListContext, target: LastContactTarget) {
  if (!request || !auth?.tenantId) return
  const rows = listParents(items)
  if (!rows.length) return
  try {
    const tenantId = auth.tenantId
    const em = container.resolve<EntityManager>('em')
    const parents = rows.map(({ parent }) => parent)
    const organizationIds = [...new Set(parents.map((parent) => parent.organizationId))]
    const requestNow = new Date()
    const access = await resolveLastContactAccess({ container, auth, request, em, tenantId, target, organizationIds })
    const values = await loadLastContactedAt({ em, target, parents, tenantId, access, requestNow })
    const allowed = new Set(access.allowedOrganizationIds)
    for (const { item, parent } of rows) {
      const value = values.get(parent.id)
      if (value !== undefined && allowed.has(parent.organizationId)) item.last_contacted_at = value
    }
  } catch (error) {
    return recencyFailure(error, target, rows.length)
  }
}

export async function applyLastContactedAtToExport(
  payload: { items: unknown[] },
  ctx: ListContext & { exportFormat?: CrudExportFormat },
  { target }: TargetOptions,
) {
  if (!ctx.exportFormat) return
  const failure = await applyListRecency(payload.items, ctx, target)
  if (failure) throw new CrudHttpError(500, failure)
}

function isLastContactField(value: string) {
  return value === 'lastContactedAt' || value === 'last_contacted_at'
}

function privateHeaders(response: Response) {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(cacheHeaders)) headers.set(key, value)
  return headers
}

function isExportDownload(response: Response) {
  return /^\s*attachment\b/i.test(response.headers.get('content-disposition') ?? '')
}

function withCacheHeaders(response: Response) {
  return new Response(response.body, {
    status: response.status, statusText: response.statusText, headers: privateHeaders(response),
  })
}

export function withListLastContactedAt<Rest extends unknown[]>(
  handler: (request: Request, ...rest: Rest) => Promise<Response>,
  { target }: TargetOptions,
) {
  return async (request: Request, ...rest: Rest): Promise<Response> => {
    const { searchParams } = new URL(request.url)
    if (['sortField', 'sort'].some((key) => searchParams.getAll(key).some(isLastContactField))) {
      const { translate } = await resolveTranslations()
      return NextResponse.json({
        error: translate('customers.errors.last_contacted_sort_unsupported', 'Sorting by last contact date is not supported.'),
      }, { status: 400, headers: cacheHeaders })
    }
    for (const [key, value] of searchParams) {
      if (filterKeys.has(key) || (isAdvancedFilterFieldParameter(key) && isLastContactField(value))) {
        const { translate } = await resolveTranslations()
        return NextResponse.json({
          error: translate('customers.errors.last_contacted_filter_unsupported', 'Filtering by last contact date is not supported.'),
        }, { status: 400, headers: cacheHeaders })
      }
    }

    const response = await handler(request, ...rest)
    const context = takeLastContactContext(request)
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    const isJson = contentType === 'application/json' || contentType?.endsWith('+json')
    if (isExportDownload(response) || !response.ok || !isJson) return withCacheHeaders(response)

    const body = await readJsonSafe<Record<string, unknown>>(response.clone())
    if (!Array.isArray(body?.items) || body.items.length === 0) return withCacheHeaders(response)
    if (!context) {
      logger.warn('Interaction recency context missing', { component: 'interactionRecency', target })
      reportTelemetryError(new InteractionRecencyError(), {
        module: 'customers', code: 'customers.interaction_recency_context_missing', attributes: { target },
      })
      return withCacheHeaders(response)
    }

    const failure = await applyListRecency(body.items, { ...context, request }, target)
    if (failure) return NextResponse.json(failure, { status: 500, headers: cacheHeaders })
    const headers = privateHeaders(response)
    for (const name of ['content-length', 'content-encoding', 'etag']) headers.delete(name)
    return NextResponse.json(body, { status: response.status, headers })
  }
}

export async function composeCustomerDetailResponse(
  payload: Record<string, unknown>,
  recordKey: DetailArguments[1],
  { request, auth, container, em, record, enrichment }: DetailContext,
) {
  const enriched = await enrichCustomerDetailResponse(payload, recordKey, enrichment)
  const target = recordKey === 'deal' ? 'deal' : 'entity'
  const { id, organizationId, tenantId } = record
  if (!organizationId || !tenantId) return NextResponse.json(enriched, { headers: cacheHeaders })
  try {
    const requestNow = new Date()
    const access = await resolveLastContactAccess({
      container, auth, request, em, tenantId, target, organizationIds: [organizationId],
    })
    if (!access.allowedOrganizationIds.includes(organizationId)) {
      return NextResponse.json(enriched, { headers: cacheHeaders })
    }
    const values = await loadLastContactedAt({
      em, target, parents: [{ id, organizationId }], tenantId, access, requestNow,
    })
    const detail = enriched[recordKey]
    const value = values.get(id)
    const body = isRecord(detail) && value !== undefined
      ? { ...enriched, [recordKey]: { ...detail, lastContactedAt: value } }
      : enriched
    return NextResponse.json(body, { headers: cacheHeaders })
  } catch (error) {
    const failure = await recencyFailure(error, target, 1)
    return NextResponse.json(failure, { status: 500, headers: cacheHeaders })
  }
}
