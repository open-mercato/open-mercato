import { z } from 'zod'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { widgetDataRequestSchema } from '../api/widgets/data/schema'
import type { WidgetDataRequest } from '../services/widgetDataService'

const authorizationFilterSchema = z.object({
  field: z.string().min(1),
  operator: z.literal('in'),
  value: z.array(z.string().uuid()).max(20_000),
})

const authorizationPredicateSchema = z.object({
  sql: z.string().min(1),
  params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
})

export async function runWidgetDataBeforeInterceptors(
  req: Request,
  body: WidgetDataRequest,
  context: Omit<InterceptorContext, 'metadata'>,
) {
  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })
  const url = new URL(req.url)
  if (url.pathname.endsWith('/batch')) url.pathname = url.pathname.slice(0, -'/batch'.length)
  const result = await runApiInterceptorsBefore({
    routePath: 'dashboards/widgets/data',
    method: 'POST',
    request: { method: 'POST', url: url.href, headers, body: { ...body } },
    context,
  })
  if (!result.ok) return result

  const parsed = widgetDataRequestSchema.safeParse(result.request.body ?? body)
  if (!parsed.success || parsed.data.entityType !== body.entityType) {
    return { ok: false as const, statusCode: 400, body: { error: 'Invalid widget data request' } }
  }
  const authorizationFilters = []
  const authorizationPredicates = []
  for (const metadata of Object.values(result.metadataByInterceptor ?? {})) {
    if (!metadata || !Object.hasOwn(metadata, ANALYTICS_WIDGET_SCOPE_FILTER)) continue
    const filter = authorizationFilterSchema.safeParse(metadata[ANALYTICS_WIDGET_SCOPE_FILTER])
    if (filter.success) {
      authorizationFilters.push(filter.data)
      continue
    }
    const predicate = authorizationPredicateSchema.safeParse(metadata[ANALYTICS_WIDGET_SCOPE_FILTER])
    if (!predicate.success) {
      const { translate } = await resolveTranslations()
      return { ok: false as const, statusCode: 503, body: { error: translate('api.errors.serviceUnavailable', 'Service temporarily unavailable. Please try again in a moment.') } }
    }
    authorizationPredicates.push(predicate.data)
  }
  if (authorizationFilters.length > 0 || authorizationPredicates.length > 0) {
    return {
      ok: true as const,
      request: {
        ...parsed.data,
        filters: [...(parsed.data.filters ?? []), ...authorizationFilters],
        ...(authorizationPredicates.length > 0 ? {
          authorizationPredicate: {
            sql: authorizationPredicates.map(({ sql }) => `(${sql})`).join(' AND '),
            params: authorizationPredicates.flatMap(({ params }) => params),
          },
        } : {}),
      },
    }
  }
  return { ok: true as const, request: parsed.data }
}
