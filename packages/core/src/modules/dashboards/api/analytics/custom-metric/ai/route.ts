import { NextResponse } from 'next/server'
import { z } from 'zod'
import { generateObject } from 'ai'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveOrganizationScopeFilter } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveDashboardAiModel } from '../../../../lib/dashboardAiModel'
import { checkDashboardAiRateLimit } from '../../../../lib/dashboardAiRateLimit'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { dashboardsErrorSchema, dashboardsTag } from '../../../openapi'
import { buildAnalyticsCatalogResponse, type AnalyticsCatalogResponse } from '../../catalog/route'
import { aggregateFunctionSchema, dateGranularitySchema, dateRangePresetSchema } from '../../../widgets/data/schema'
import type { AnalyticsRegistry } from '../../../../services/analyticsRegistry'
import { dashboardsErrorResponse, reportDashboardsError } from '../../../../lib/apiErrors'

const logger = createLogger('dashboards').child({ component: 'custom-metric-ai' })

const AI_TIMEOUT_MS = 15_000
const TEMPORAL_VISUALIZATIONS = new Set(['line', 'bar'])

export const customMetricAiConfigSchema = z.object({
  entityType: z.string().min(1),
  metricField: z.string().nullable(),
  aggregate: aggregateFunctionSchema,
  groupByField: z.string().nullable(),
  granularity: dateGranularitySchema.nullable(),
  limit: z.number().int().min(1).max(20),
  visualization: z.enum(['kpi', 'line', 'bar', 'donut', 'table']),
  title: z.string(),
  dateRangeMode: z.enum(['global', 'custom']).default('global'),
  dateRangePreset: dateRangePresetSchema.nullable().default(null),
})

type CustomMetricAiConfig = z.infer<typeof customMetricAiConfigSchema>

export const customMetricAiRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(1000),
})

const customMetricAiResponseSchema = z.object({
  config: customMetricAiConfigSchema.nullable(),
  aiAvailable: z.boolean(),
})

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['dashboards.catalog.view'] },
}

type RbacFeatureService = {
  userHasAllFeatures: (
    userId: string,
    features: string[],
    scope: { tenantId: string; organizationId?: string | null },
  ) => Promise<boolean>
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

function buildSystemPrompt(catalog: AnalyticsCatalogResponse): string {
  return [
    'You configure a dashboard metric widget from a natural-language request by a business operator.',
    'You may only use entity types and fields present in the provided catalog. Never invent entity types, fields, aggregates, or visualizations.',
    `Catalog (the only allowed vocabulary): ${JSON.stringify(catalog)}`,
    'Rules:',
    '- entityType MUST be one of the catalog entityType values.',
    '- For aggregate "count", metricField may be any field on the chosen entity (prefer its "id" field). For "sum", "avg", "min", or "max", metricField MUST be a field whose aggregates array includes that aggregate.',
    '- visualization "kpi" has no grouping: set groupByField and granularity to null.',
    '- visualization "line" requires groupByField to be a groupable timestamp field and a granularity (day, week, month, quarter, or year).',
    '- visualization "bar" may use either a groupable timestamp field with granularity, or a groupable non-timestamp categorical field. If the user asks for "per day", "by week", "daily", "grouped by days", or similar time wording, choose the entity dateField/timestamp field and set granularity accordingly. Do not replace explicit temporal grouping with customer, channel, product, or status grouping.',
    '- visualization "donut" or "table" require groupByField to be a groupable non-timestamp field; set granularity to null; limit is between 1 and 20.',
    '- dateRangeMode is "global" and dateRangePreset is null unless the request names a specific supported preset. For "last 7 days", "last 30 days", or "last 90 days", set dateRangeMode to "custom" and dateRangePreset to last_7_days, last_30_days, or last_90_days.',
    '- title is a short human-readable label for the metric.',
    'Return only JSON matching the schema.',
  ].join('\n')
}

function normalizePromptText(prompt: string): string {
  return prompt
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
}

function inferVisualization(prompt: string): CustomMetricAiConfig['visualization'] | null {
  const normalized = normalizePromptText(prompt)
  if (/\b(line|liniow(?:y|a|e|ego)|wykres liniowy)\b/.test(normalized)) return 'line'
  if (/\b(bar|column|slupk(?:owy|owa|owe|owego)?|kolumn(?:owy|owa|owe|owego)?)\b/.test(normalized)) return 'bar'
  if (/\b(donut|pierscieniow(?:y|a|e|ego)|kolo(?:wy|wa|we|wego)?|pie chart)\b/.test(normalized)) return 'donut'
  if (/\b(table|tabela|tabelaryczn(?:y|a|e|ego)?)\b/.test(normalized)) return 'table'
  return null
}

function inferGranularity(prompt: string): CustomMetricAiConfig['granularity'] | null {
  const normalized = normalizePromptText(prompt)
  const grouping = '(?:by|per|each|every|wg|wedlug|po|na|kazdego)'
  const matches = (unit: string, frequency: string) => new RegExp(`\\b(?:${grouping}\\s+(?:${unit})|${frequency})\\b`).test(normalized)
  if (matches('day|days|dzien|dnia|dni|dniach', 'daily|dziennie')) return 'day'
  if (matches('week|weeks|tydzien|tygodnia|tygodnie|tygodniach', 'weekly|tygodniowo')) return 'week'
  if (matches('month|months|miesiac|miesiaca|miesiecy|miesiacach', 'monthly|miesiecznie')) return 'month'
  if (matches('quarter|quarters|kwartal|kwartalu|kwartalach', 'quarterly|kwartalnie')) return 'quarter'
  if (matches('year|years|rok|roku|lata|latach', 'yearly|rocznie')) return 'year'
  return null
}

function inferDateRangePreset(prompt: string): CustomMetricAiConfig['dateRangePreset'] {
  const normalized = normalizePromptText(prompt)
  if (/\b(last|past|ostatni\w*|ostatnie|ostatnich)\s+(7|seven|siedem)\s+(day|days|dni|dzien|dnia)\b/.test(normalized)) return 'last_7_days'
  if (/\b(last|past|ostatni\w*|ostatnie|ostatnich)\s+(30|thirty|trzydziesci)\s+(day|days|dni|dzien|dnia)\b/.test(normalized)) return 'last_30_days'
  if (/\b(last|past|ostatni\w*|ostatnie|ostatnich)\s+(90|ninety|dziewiecdziesiat)\s+(day|days|dni|dzien|dnia)\b/.test(normalized)) return 'last_90_days'
  return null
}

function findTimestampGroupField(
  entity: AnalyticsCatalogResponse['entities'][number],
): string | null {
  const timestampFields = entity.fields.filter((field) => field.groupable && field.kind === 'timestamp')
  if (entity.dateField && timestampFields.some((field) => field.field === entity.dateField)) {
    return entity.dateField
  }
  return timestampFields[0]?.field ?? null
}

function fieldKind(
  entity: AnalyticsCatalogResponse['entities'][number],
  fieldName: string | null,
): AnalyticsCatalogResponse['entities'][number]['fields'][number]['kind'] | null {
  return entity.fields.find((field) => field.field === fieldName)?.kind ?? null
}

function applyPromptHints(
  config: CustomMetricAiConfig,
  entity: AnalyticsCatalogResponse['entities'][number],
  prompt: string,
): CustomMetricAiConfig {
  const visualization = inferVisualization(prompt)
  const granularity = inferGranularity(prompt)
  const dateRangePreset = inferDateRangePreset(prompt)
  const next: CustomMetricAiConfig = {
    ...config,
    visualization: visualization ?? config.visualization,
    dateRangeMode: dateRangePreset ? 'custom' : config.dateRangeMode,
    dateRangePreset: dateRangePreset ?? config.dateRangePreset,
  }

  if (granularity) {
    const timestampField = findTimestampGroupField(entity)
    if (timestampField) {
      next.groupByField = timestampField
      next.granularity = granularity
      if (!TEMPORAL_VISUALIZATIONS.has(next.visualization)) {
        next.visualization = 'bar'
      }
    }
  }

  if (fieldKind(entity, next.groupByField) !== 'timestamp' && next.visualization !== 'line') {
    next.granularity = null
  }

  return next
}

export function sanitizeAiConfig(raw: unknown, catalog: AnalyticsCatalogResponse, prompt = ''): CustomMetricAiConfig | null {
  const parsed = customMetricAiConfigSchema.safeParse(raw)
  if (!parsed.success) return null
  const entity = catalog.entities.find((candidate) => candidate.entityType === parsed.data.entityType)
  if (!entity) return null
  const fieldNames = new Set(entity.fields.map((field) => field.field))
  const metricField = parsed.data.metricField && fieldNames.has(parsed.data.metricField) ? parsed.data.metricField : null
  const groupByField = parsed.data.groupByField && fieldNames.has(parsed.data.groupByField) ? parsed.data.groupByField : null
  return applyPromptHints({ ...parsed.data, metricField, groupByField }, entity, prompt)
}

type CatalogEntity = AnalyticsCatalogResponse['entities'][number]

const ENTITY_KEYWORDS: ReadonlyArray<[string, RegExp]> = [
  ['staff:staff_time_entries', /\b(hours?|time entr\w*|timesheet\w*|godzin\w*|czas\w* pracy|stunden|horas)\b/],
  ['sales:quotes', /\b(quotes?|quotations?|ofert\w*|angebot\w*|presupuest\w*|cotizacion\w*)\b/],
  ['sales:order_lines', /\b(line items?|order lines?|pozycj\w*|positionen|lineas)\b/],
  ['customers:deals', /\b(deals?|pipeline|opportunit\w*|szans\w*|lejek\w*|chancen|oportunidad\w*)\b/],
  ['catalog:products', /\b(products?|produkt\w*|producto\w*)\b/],
  ['customers:entities', /\b(customers?|clients?|klient\w*|kunde\w*|cliente\w*|compan\w*|firm\w*)\b/],
  ['sales:orders', /\b(orders?|zamowien\w*|zamowie\w*|bestellung\w*|pedido\w*|sales|sprzedaz\w*)\b/],
]
const MONEY_WORDS = /\b(revenue|income|turnover|amount|value|total|przychod\w*|obrot\w*|wartosc\w*|kwot\w*|umsatz|wert|ingreso\w*|importe|valor)\b/
const AVERAGE_WORDS = /\b(average|avg|mean|sredni\w*|durchschnitt\w*|promedio)\b/
const RANKING_WORDS = /\b(top|largest|biggest|najwiek\w*|ranking|groesste\w*|mayor\w*)\b/
const TREND_WORDS = /\b(trend\w*|over time|w czasie|verlauf|tendencia)\b/
const MONEY_FIELD_PREFERENCE = [/grandtotalgross/i, /valueamount/i, /totalgross/i, /amount/i, /price/i]

function pickEntity(prompt: string, catalog: AnalyticsCatalogResponse): CatalogEntity | null {
  const available = new Map(catalog.entities.map((entity) => [entity.entityType, entity]))
  for (const [entityType, pattern] of ENTITY_KEYWORDS) {
    if (pattern.test(prompt) && available.has(entityType)) return available.get(entityType) ?? null
  }
  const byLabel = catalog.entities.find((entity) => prompt.includes(normalizePromptText(entity.label)))
  return byLabel ?? available.get('sales:orders') ?? catalog.entities[0] ?? null
}

function pickMeasureField(entity: CatalogEntity, aggregate: 'sum' | 'avg'): string | null {
  const candidates = entity.fields.filter((field) => field.kind === 'numeric' && field.aggregates.includes(aggregate))
  for (const preference of MONEY_FIELD_PREFERENCE) {
    const match = candidates.find((field) => preference.test(field.field))
    if (match) return match.field
  }
  return candidates[0]?.field ?? null
}

function pickCategoricalGroup(prompt: string, entity: CatalogEntity): string | null {
  const groupable = entity.fields.filter((field) => field.groupable && field.kind !== 'timestamp')
  const match = groupable.find((field) => {
    const label = normalizePromptText(field.label)
    const stem = field.field.replace(/(Id|EntityId|Snapshot)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    const hasPrefix = (term: string) => prompt.split(term).slice(0, -1).some((prefix) => !prefix || /[^a-z0-9]$/.test(prefix))
    return (label.length >= 4 && hasPrefix(label.slice(0, Math.max(4, label.length - 2))))
      || (stem.length >= 4 && hasPrefix(stem))
  })
  return match?.field ?? null
}

/**
 * Deterministic configuration for tenants without a working AI provider: keyword matching over the
 * caller's own analytics catalog picks the records, the measure and the grouping, then the same prompt
 * hints as the model path apply (granularity, presets, explicit chart type).
 */
export function buildHeuristicConfig(rawPrompt: string, catalog: AnalyticsCatalogResponse): CustomMetricAiConfig | null {
  const prompt = normalizePromptText(rawPrompt)
  const entity = pickEntity(prompt, catalog)
  if (!entity) return null
  let aggregate: CustomMetricAiConfig['aggregate'] = 'count'
  let metricField: string | null = entity.fields.find((field) => field.field === 'id')?.field ?? entity.fields[0]?.field ?? null
  const wantsAverage = AVERAGE_WORDS.test(prompt)
  const wantsMoney = MONEY_WORDS.test(prompt) || entity.entityType === 'staff:staff_time_entries'
  if (wantsAverage || wantsMoney) {
    const measured = pickMeasureField(entity, wantsAverage ? 'avg' : 'sum')
    if (measured) {
      aggregate = wantsAverage ? 'avg' : 'sum'
      metricField = measured
    }
  }
  const groupByField = pickCategoricalGroup(prompt, entity)
  const visualization: CustomMetricAiConfig['visualization'] = groupByField
    ? (RANKING_WORDS.test(prompt) ? 'table' : 'donut')
    : TREND_WORDS.test(prompt) ? 'line' : 'kpi'
  const trimmed = rawPrompt.trim().replace(/\s+/g, ' ')
  const title = (trimmed.charAt(0).toLocaleUpperCase() + trimmed.slice(1)).slice(0, 80)
  const draft: CustomMetricAiConfig = {
    entityType: entity.entityType,
    metricField,
    aggregate,
    groupByField,
    granularity: null,
    limit: 10,
    visualization: TREND_WORDS.test(prompt) && !groupByField ? 'line' : visualization,
    title,
    dateRangeMode: 'global',
    dateRangePreset: null,
  }
  if (draft.visualization === 'line') {
    const timestampField = findTimestampGroupField(entity)
    if (timestampField) {
      draft.groupByField = timestampField
      draft.granularity = 'week'
    }
  }
  return sanitizeAiConfig(draft, catalog, rawPrompt)
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) {
    return await dashboardsErrorResponse('api.errors.unauthorized', 'Unauthorized', 401)
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return await dashboardsErrorResponse('api.errors.invalidJson', 'Invalid JSON body', 400)
  }
  const parsed = customMetricAiRequestSchema.safeParse(body)
  if (!parsed.success) {
    return await dashboardsErrorResponse('api.errors.invalidPayload', 'Invalid payload', 400, { issues: parsed.error.issues })
  }

  const container = await createRequestContainer()
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  const { rbacOrganizationId } = resolveOrganizationScopeFilter(scope, auth)
  const analyticsRegistry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacFeatureService>('rbacService')
  const { translate } = await resolveTranslations()

  const catalog = await buildAnalyticsCatalogResponse(
    analyticsRegistry,
    (features) => {
      if (features.length === 0) return Promise.resolve(true)
      return rbacService.userHasAllFeatures(String(auth.sub ?? ''), features, {
        tenantId: auth.tenantId ?? '',
        organizationId: rbacOrganizationId,
      })
    },
    translate,
  )

  if (catalog.entities.length === 0) {
    return NextResponse.json({ config: null, aiAvailable: true })
  }

  const model = resolveDashboardAiModel(container)
  if (!model) {
    return NextResponse.json({ config: buildHeuristicConfig(parsed.data.prompt, catalog), aiAvailable: false })
  }

  const limited = await checkDashboardAiRateLimit(container, 'prompt', {
    userId: String(auth.sub ?? ''),
    tenantId: auth.tenantId ?? '',
  })
  if (limited) return limited

  try {
    const result = await withTimeout(
      generateObject({
        model,
        schema: customMetricAiConfigSchema,
        system: buildSystemPrompt(catalog),
        prompt: parsed.data.prompt,
        temperature: 0.2,
      }),
      AI_TIMEOUT_MS,
      `[internal] custom-metric AI generation timed out after ${AI_TIMEOUT_MS}ms`,
    )
    const config = sanitizeAiConfig(result.object, catalog, parsed.data.prompt) ?? buildHeuristicConfig(parsed.data.prompt, catalog)
    return NextResponse.json({ config, aiAvailable: true })
  } catch (err) {
    logger.error('Custom metric AI generation failed, using the keyword fallback', { err })
    reportDashboardsError(err, 'custom_metric.model_failed')
    return NextResponse.json({ config: buildHeuristicConfig(parsed.data.prompt, catalog), aiAvailable: true })
  }
}

const customMetricAiPostDoc: OpenApiMethodDoc = {
  summary: 'Generate a custom metric widget configuration from a prompt',
  description:
    'Turns a natural-language request into a proposed Custom Metric widget configuration grounded in the analytics catalog the caller may query. Returns a draft configuration for the wizard to preview and edit; grants nothing beyond what the caller could build manually. Without a working AI provider it falls back to keyword matching over the same catalog (aiAvailable tells which path ran when no provider is configured).',
  tags: [dashboardsTag],
  requestBody: {
    contentType: 'application/json',
    schema: customMetricAiRequestSchema,
    description: 'Natural-language description of the metric to build.',
  },
  responses: [
    {
      status: 200,
      description: 'Proposed configuration (or null when unavailable or not resolvable).',
      schema: customMetricAiResponseSchema,
    },
  ],
  errors: [
    { status: 400, description: 'Invalid payload', schema: dashboardsErrorSchema },
    { status: 401, description: 'Authentication required', schema: dashboardsErrorSchema },
    { status: 403, description: 'Missing dashboards.catalog.view feature', schema: dashboardsErrorSchema },
    { status: 429, description: 'Too many AI requests from this user', schema: dashboardsErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: dashboardsTag,
  summary: 'Dashboard custom metric AI generation endpoint',
  methods: {
    POST: customMetricAiPostDoc,
  },
}
