import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { generateObject } from 'ai'
import type { AwilixContainer } from 'awilix'
import { createContainer } from 'awilix'
import type { CacheStrategy } from '@open-mercato/cache'
import type { FirstDayOfWeek } from '@open-mercato/shared/lib/date-locale/types'
import { reportDashboardsError } from './apiErrors'
import { resolveDashboardAiModel } from './dashboardAiModel'
import { z } from 'zod'
import { resolveEntityFeatureAccess } from './widgetDataBatch'
import { analyzeKpiSeries, buildSeriesBuckets, resolveSeriesWindow } from './kpiSignal'
import {
  buildKpiRequest,
  buildKpiSeriesRequest,
  mapKpiSeriesToTrend,
  KPI_KEYS,
  type KpiKey,
  type KpiRangeInput,
} from './kpiRequests'
import type { AnalyticsRegistry } from '../services/analyticsRegistry'
import type { WidgetDataRequest, WidgetDataResponse } from '../services/widgetDataService'
import type { AnalyticsRecordsLink } from '@open-mercato/shared/modules/analytics'

const INSIGHTS_CACHE_TTL = 3_600_000
const INSIGHTS_CACHE_VERSION = 5
const PERIOD_CHANGE_THRESHOLD = 0.2
const MAX_FINDINGS = 5
const DIGEST_TIMEOUT_MS = 15_000
const DIGEST_TEMPERATURE = 0.2
const MAX_DIGEST_BULLETS = 6
const NUMERIC_TOLERANCE = 0.005
const INSIGHTS_DIGEST_SCHEMA = z.object({
  bullets: z.array(z.string()).max(MAX_DIGEST_BULLETS),
})

const DIGEST_LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  de: 'German',
  es: 'Spanish',
  pl: 'Polish',
}

function resolveDigestLanguage(locale: string | undefined): { code: string; name: string | null } {
  const code = typeof locale === 'string' && locale.length > 0 ? locale : 'en'
  return { code, name: DIGEST_LANGUAGE_NAMES[code] ?? null }
}

type DigestPayload = z.infer<typeof INSIGHTS_DIGEST_SCHEMA>
type AiModel = Parameters<typeof generateObject>[0]['model']

export type InsightSignalStatus = 'routine' | 'signal' | 'shift'

export type InsightMetricSignal = {
  status: InsightSignalStatus
  direction: 'up' | 'down' | null
  rule: 'outside-limits' | 'run' | 'near-limit' | null
  periods: number
}

export type InsightMetric = {
  key: KpiKey
  label: string
  value: number
  previousValue: number | null
  deltaPct: number | null
  signal?: InsightMetricSignal | null
  /** ISO code the amount is denominated in; set only for money metrics whose rows share the scope currency. */
  currency?: string | null
  /** The list behind the number, as its module declares it; added by the route, never cached. */
  records?: AnalyticsRecordsLink | null
}

export type InsightFindingDetector = 'process_behavior' | 'period_change'

export type InsightFinding = {
  id: string
  metricKey: KpiKey
  detector: InsightFindingDetector
  direction: 'up' | 'down'
  rule: InsightMetricSignal['rule']
  deltaPct: number | null
  periods: number | null
  severity: number
}

export type InsightsResult = {
  metrics: InsightMetric[]
  findings: InsightFinding[]
  digest: { bullets: string[]; generatedAt: string } | null
  aiAvailable: boolean
  cached: boolean
}

export type InsightsScope = {
  tenantId: string
  organizationIds?: string[]
  effectiveOrgScope?: string[] | 'all'
  partitions?: Array<{ entityType: string; organizationIds?: string[]; cachePartitionKey: string }>
}

type EntityAccess =
  | { allowedEntityTypes: ReadonlySet<string>; checkFeatures?: never }
  | { allowedEntityTypes?: never; checkFeatures(features: string[]): Promise<boolean> }

export type ComputeInsightsDeps = EntityAccess & {
  weekStartsOn?: FirstDayOfWeek
  widgetDataService: {
    fetchWidgetData(request: WidgetDataRequest): Promise<WidgetDataResponse>
  }
  authorizeWidgetRequest?(request: WidgetDataRequest): Promise<WidgetDataRequest>
  analyticsRegistry: Pick<AnalyticsRegistry, 'getRequiredFeatures' | 'getLegacyRequiredFeatures'>
  cache?: CacheStrategy | null
  now?: () => Date
  container?: AwilixContainer
  createContainer?: typeof createContainer
  createModelFactory?: Parameters<typeof resolveDashboardAiModel>[1]
  generateObject?: typeof generateObject
  /** Asked right before the digest model call; `false` skips the narrative for this response only. */
  allowModelCall?: () => Promise<boolean>
  timeoutMs?: number
  locale?: string
  translate?: (key: string, fallback?: string) => string
}

type InsightWidgetRequests = {
  key: KpiKey
  valueRequest: WidgetDataRequest
  seriesRequest: WidgetDataRequest
}

type DigestPromptOptions = {
  labels: Record<KpiKey, string>
  locale?: string
  trends?: Partial<Record<KpiKey, number[]>>
}

type CachedDigestState = {
  digest: InsightsResult['digest']
  aiAvailable: boolean
}

type CachedInsightsEntry = {
  metrics: InsightMetric[]
  digests: Record<string, CachedDigestState>
}

const METRIC_LABEL_KEYS: Record<KpiKey, string> = {
  revenue: 'dashboards.widgets.aiInsights.metrics.revenue',
  orders: 'dashboards.widgets.aiInsights.metrics.orders',
  aov: 'dashboards.widgets.aiInsights.metrics.aov',
  new_customers: 'dashboards.widgets.aiInsights.metrics.newCustomers',
}

const METRIC_PROMPT_LABELS: Record<KpiKey, string> = {
  revenue: 'Revenue',
  orders: 'Orders',
  aov: 'Average order value',
  new_customers: 'New customers',
}

export const INSIGHTS_DIGEST_SYSTEM_PROMPT =
  'You are a business analyst writing concise, insightful dashboard bullets for a store operator. The user-provided JSON is the only source of truth. Do not calculate or invent figures. Only mention numbers that appear in the JSON. Explain what changed and what it may indicate in plain language. Write in the language requested in the prompt. Return JSON that matches the schema.'

function roundTo(value: number, decimals: number): number {
  const multiplier = 10 ** decimals
  return Math.round(value * multiplier) / multiplier
}

function normalizeMetricValue(value: number | null): number {
  return Number.isFinite(value) ? Number(value) : 0
}

function calculateDeltaPct(value: number, previousValue: number | null, compare: KpiRangeInput['compare']): number | null {
  if (compare === 'none' || previousValue === null || previousValue === 0) return null
  return (value - previousValue) / Math.abs(previousValue)
}

function resolveEffectiveOrgScope(scope: InsightsScope): string[] | 'all' {
  const source = scope.effectiveOrgScope ?? scope.organizationIds
  if (source === 'all' || !Array.isArray(source)) return 'all'
  return [...new Set(source)].sort((a, b) => a.localeCompare(b))
}

function buildInsightsCacheKey(
  scope: InsightsScope,
  range: KpiRangeInput,
  locale: string | undefined,
  weekStartsOn: FirstDayOfWeek = 1,
  effectiveRequests?: InsightWidgetRequests[],
): string {
  const hash = createHash('sha256')
  hash.update(JSON.stringify({
    tenantId: scope.tenantId,
    effectiveOrgScope: resolveEffectiveOrgScope(scope),
    partitions: scope.partitions,
    from: range.from,
    to: range.to,
    compare: range.compare,
    locale: resolveDigestLanguage(locale).code,
    weekStartsOn,
    version: INSIGHTS_CACHE_VERSION,
    effectiveRequests,
  }))
  return `dashboards:insights:${hash.digest('hex').slice(0, 24)}`
}

function getMetricSignature(metrics: InsightMetric[]): string {
  return metrics.map((metric) => metric.key).join('|') || 'none'
}

function sortMetrics(metrics: InsightMetric[]): InsightMetric[] {
  const byKey = new Map(metrics.map((metric) => [metric.key, metric]))
  return KPI_KEYS.flatMap((key) => {
    const metric = byKey.get(key)
    return metric ? [metric] : []
  })
}

function isInsightMetric(value: unknown): value is InsightMetric {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<InsightMetric>
  return (
    typeof candidate.key === 'string' &&
    (KPI_KEYS as readonly string[]).includes(candidate.key) &&
    typeof candidate.label === 'string' &&
    typeof candidate.value === 'number' &&
    (candidate.currency == null || typeof candidate.currency === 'string') &&
    (typeof candidate.previousValue === 'number' || candidate.previousValue === null) &&
    (typeof candidate.deltaPct === 'number' || candidate.deltaPct === null)
  )
}

function isCachedDigestState(value: unknown): value is CachedDigestState {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CachedDigestState>
  const digest = candidate.digest
  const digestValid =
    digest === null ||
    (Boolean(digest) &&
      typeof digest === 'object' &&
      Array.isArray(digest.bullets) &&
      digest.bullets.every((bullet) => typeof bullet === 'string') &&
      typeof digest.generatedAt === 'string')
  return digestValid && typeof candidate.aiAvailable === 'boolean'
}

function isCachedInsightsEntry(value: unknown): value is CachedInsightsEntry {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<CachedInsightsEntry>
  if (!Array.isArray(candidate.metrics) || !candidate.metrics.every(isInsightMetric)) return false
  if (!candidate.digests || typeof candidate.digests !== 'object') return false
  return Object.values(candidate.digests).every(isCachedDigestState)
}

async function readCachedInsights(cache: CacheStrategy | null | undefined, cacheKey: string): Promise<CachedInsightsEntry | null> {
  if (!cache) return null
  try {
    const cached = await cache.get(cacheKey)
    return isCachedInsightsEntry(cached) ? cached : null
  } catch {
    return null
  }
}

async function writeCachedInsights(
  cache: CacheStrategy | null | undefined,
  cacheKey: string,
  scope: InsightsScope,
  entry: CachedInsightsEntry,
): Promise<void> {
  if (!cache) return
  try {
    await cache.set(cacheKey, entry, {
      ttl: INSIGHTS_CACHE_TTL,
      tags: [`dashboards:insights:${scope.tenantId}`],
    })
  } catch {
  }
}

function mergeMetrics(existing: InsightMetric[], next: InsightMetric[]): InsightMetric[] {
  const merged = new Map<KpiKey, InsightMetric>()
  for (const metric of existing) merged.set(metric.key, metric)
  for (const metric of next) merged.set(metric.key, metric)
  return sortMetrics([...merged.values()])
}

function selectMetricsForKeys(metrics: InsightMetric[], keys: readonly KpiKey[]): InsightMetric[] | null {
  const byKey = new Map(metrics.map((metric) => [metric.key, metric]))
  const selected: InsightMetric[] = []
  for (const key of keys) {
    const metric = byKey.get(key)
    if (!metric) return null
    selected.push(metric)
  }
  return selected
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

function resolveDigestModel(deps: ComputeInsightsDeps): AiModel | null {
  try {
    const container = deps.container ?? (deps.createContainer ?? createContainer)()
    return resolveDashboardAiModel(container, deps.createModelFactory)
  } catch {
    return null
  }
}

function buildDigestLabels(deps: ComputeInsightsDeps): Record<KpiKey, string> {
  const translate = deps.translate
  const labels = {} as Record<KpiKey, string>
  for (const key of KPI_KEYS) {
    labels[key] = translate ? translate(METRIC_LABEL_KEYS[key], METRIC_PROMPT_LABELS[key]) : METRIC_PROMPT_LABELS[key]
  }
  return labels
}

const seriesReads = new WeakMap<WidgetDataRequest, Promise<WidgetDataResponse>>()

/** The signal and the digest trend read the same series; one request object is fetched once. */
function readSeries(deps: ComputeInsightsDeps, seriesRequest: WidgetDataRequest): Promise<WidgetDataResponse> {
  const pending = seriesReads.get(seriesRequest)
  if (pending) return pending
  const read = deps.widgetDataService.fetchWidgetData(seriesRequest)
  seriesReads.set(seriesRequest, read)
  return read
}

async function fetchDigestTrends(
  deps: ComputeInsightsDeps,
  requests: InsightWidgetRequests[],
): Promise<Partial<Record<KpiKey, number[]>>> {
  const trends: Partial<Record<KpiKey, number[]>> = {}
  await Promise.all(
    requests.map(async ({ key, seriesRequest }) => {
      try {
        const series = await readSeries(deps, seriesRequest)
        const trend = mapKpiSeriesToTrend(series)
        if (trend.length > 0) trends[key] = trend
      } catch (error) {
        // A missing series leaves the other trends and deterministic KPI values usable.
        reportDashboardsError(error, 'insights.trend_failed', { metric: key })
      }
    }),
  )
  return trends
}

function buildDigestPrompt(metrics: InsightMetric[], range: KpiRangeInput, options: DigestPromptOptions): string {
  const payload = {
    range: {
      from: range.from,
      to: range.to,
      compare: range.compare,
    },
    metrics: metrics.map((metric) => ({
      key: metric.key,
      label: options.labels[metric.key] ?? METRIC_PROMPT_LABELS[metric.key],
      value: metric.value,
      currency: metric.currency,
      previousValue: metric.previousValue,
      deltaPct: metric.deltaPct,
      deltaPctPercent: metric.deltaPct === null ? null : roundTo(metric.deltaPct * 100, 2),
      trend: options.trends?.[metric.key] ?? null,
    })),
  }
  const language = resolveDigestLanguage(options.locale)
  const languageDirective = language.name
    ? `Write every bullet in ${language.name} (locale ${language.code}).`
    : `Write every bullet in the language for locale code ${language.code}.`
  return [
    `Metrics payload: ${JSON.stringify(payload)}`,
    `Write 3 to ${MAX_DIGEST_BULLETS} short bullets explaining what changed this period versus the comparison window.`,
    'For each notable metric, name the current value, the direction and size of the change, and one plain-language note on what it may indicate for the business.',
    'Call out the strongest mover and flag any metric that is flat or declining.',
    'When a trend array is present, describe its trajectory (steady, rising, spiking, or falling) using only the listed values.',
    'The LLM must not compute totals, averages, percentages, or deltas. Use the provided value, previousValue, deltaPct, deltaPctPercent, and trend values exactly.',
    'Only label amounts with the currency supplied for that metric. When it is unknown, leave amounts unlabelled.',
    'Mention the comparison window in plain language when relevant.',
    languageDirective,
    'Use no markdown and no unexplained jargon.',
  ].join('\n')
}

async function generateDigest(
  deps: ComputeInsightsDeps,
  metrics: InsightMetric[],
  range: KpiRangeInput,
  requests: InsightWidgetRequests[],
): Promise<CachedDigestState | null> {
  if (metrics.length === 0) return { digest: null, aiAvailable: false }

  const model = resolveDigestModel(deps)
  if (!model) return { digest: null, aiAvailable: false }
  if (deps.allowModelCall && !(await deps.allowModelCall())) return null

  try {
    const runGenerateObject = deps.generateObject ?? generateObject
    const trends = await fetchDigestTrends(deps, requests)
    const labels = buildDigestLabels(deps)
    const result = await withTimeout(
      runGenerateObject({
        model,
        schema: INSIGHTS_DIGEST_SCHEMA,
        system: INSIGHTS_DIGEST_SYSTEM_PROMPT,
        prompt: buildDigestPrompt(metrics, range, { labels, locale: deps.locale, trends }),
        temperature: DIGEST_TEMPERATURE,
      }),
      deps.timeoutMs ?? DIGEST_TIMEOUT_MS,
      `LLM insights digest timed out after ${deps.timeoutMs ?? DIGEST_TIMEOUT_MS}ms`,
    )
    const object = result.object as DigestPayload
    const bullets = validateDigestBullets(object.bullets, metrics, range, trends)
    return {
      digest: bullets.length > 0
        ? { bullets, generatedAt: (deps.now?.() ?? new Date()).toISOString() }
        : null,
      aiAvailable: true,
    }
  } catch {
    return { digest: null, aiAvailable: false }
  }
}

const SKIPPED_DIGEST: CachedDigestState = { digest: null, aiAvailable: true }

async function computeMetricSignal(
  deps: ComputeInsightsDeps,
  key: KpiKey,
  seriesRequest: WidgetDataRequest,
): Promise<InsightMetricSignal | null> {
  const now = deps.now?.()
  const window = resolveSeriesWindow(seriesRequest, { weekStartsOn: deps.weekStartsOn, now })
  if (!window) return null
  try {
    const series = await readSeries(deps, seriesRequest)
    const buckets = buildSeriesBuckets(series, window, { fillMissing: key !== 'aov', now })
    const result = analyzeKpiSeries(buckets)
    if (result.status === 'insufficient') return null
    return {
      status: result.status,
      direction: result.direction,
      rule: result.rule,
      periods: result.status === 'shift' ? result.signalIndexes.length : buckets.completeCount,
    }
  } catch {
    return null
  }
}

/**
 * Deterministic findings derived from computed metrics only — no model involved — so every
 * statement on the card can be traced to a detector, a metric and the selected range.
 */
export function buildInsightFindings(metrics: InsightMetric[]): InsightFinding[] {
  const findings: InsightFinding[] = []
  for (const metric of metrics) {
    const signal = metric.signal
    if (signal && signal.status !== 'routine' && signal.direction) {
      findings.push({
        id: `${metric.key}:process_behavior`,
        metricKey: metric.key,
        detector: 'process_behavior',
        direction: signal.direction,
        rule: signal.rule,
        deltaPct: metric.deltaPct,
        periods: signal.periods,
        severity: signal.status === 'signal' ? 3 : 2,
      })
      continue
    }
    if (metric.deltaPct !== null && Math.abs(metric.deltaPct) >= PERIOD_CHANGE_THRESHOLD && !signal) {
      findings.push({
        id: `${metric.key}:period_change`,
        metricKey: metric.key,
        detector: 'period_change',
        direction: metric.deltaPct > 0 ? 'up' : 'down',
        rule: null,
        deltaPct: metric.deltaPct,
        periods: null,
        severity: 1 + Math.min(Math.abs(metric.deltaPct), 1),
      })
    }
  }
  return findings
    .sort((left, right) => right.severity - left.severity)
    .slice(0, MAX_FINDINGS)
}

async function buildAuthorizedMetrics(
  deps: ComputeInsightsDeps,
  range: KpiRangeInput,
  requests: InsightWidgetRequests[],
): Promise<InsightMetric[]> {
  const metrics = await Promise.all(
    requests.map(async ({ key, valueRequest, seriesRequest }): Promise<InsightMetric> => {
      const [response, signal] = await Promise.all([
        deps.widgetDataService.fetchWidgetData(valueRequest),
        computeMetricSignal(deps, key, seriesRequest),
      ])
      const value = normalizeMetricValue(response.value)
      const previousValue = range.compare === 'none'
        ? null
        : (Number.isFinite(response.comparison?.value) ? Number(response.comparison?.value) : null)
      return {
        key,
        label: METRIC_LABEL_KEYS[key],
        value,
        ...(key === 'revenue' || key === 'aov' ? { currency: response.metadata?.currency ?? null } : {}),
        previousValue,
        deltaPct: calculateDeltaPct(value, previousValue, range.compare),
        signal,
      }
    }),
  )

  return sortMetrics(metrics)
}

export async function computeInsights(
  deps: ComputeInsightsDeps,
  scope: InsightsScope,
  range: KpiRangeInput,
): Promise<InsightsResult> {
  const requests = KPI_KEYS.map((key) => ({
    key,
    valueRequest: buildKpiRequest(key, range),
    seriesRequest: buildKpiSeriesRequest(key, range),
  })).filter(({ valueRequest }) => deps.analyticsRegistry.getRequiredFeatures(valueRequest.entityType) !== null)
  const access = deps.allowedEntityTypes
    ? deps.allowedEntityTypes
    : await resolveEntityFeatureAccess(
        requests.map(({ valueRequest }) => valueRequest.entityType),
        (entityType) => deps.analyticsRegistry.getRequiredFeatures(entityType),
        deps.checkFeatures,
        (entityType) => deps.analyticsRegistry.getLegacyRequiredFeatures?.(entityType),
      )
  const allowedRequests = requests.filter(({ valueRequest }) => (
    access instanceof Map ? access.get(valueRequest.entityType) === true : access.has(valueRequest.entityType)
  ))
  const authorize = deps.authorizeWidgetRequest
  const effectiveRequests = authorize
    ? await Promise.all(allowedRequests.map(async ({ key, valueRequest, seriesRequest }) => ({
        key,
        valueRequest: await authorize(valueRequest),
        seriesRequest: await authorize(seriesRequest),
      })))
    : allowedRequests
  const authorizedKeys = effectiveRequests.map(({ key }) => key)
  const cacheKey = buildInsightsCacheKey(
    scope,
    range,
    deps.locale,
    deps.weekStartsOn,
    isDeepStrictEqual(allowedRequests, effectiveRequests) ? undefined : effectiveRequests,
  )
  const cachedEntry = await readCachedInsights(deps.cache, cacheKey)
  const cachedMetrics = cachedEntry ? selectMetricsForKeys(cachedEntry.metrics, authorizedKeys) : null

  if (cachedEntry && cachedMetrics) {
    const signature = getMetricSignature(cachedMetrics)
    const cachedDigest = cachedEntry.digests[signature]
    if (cachedDigest) {
      return {
        metrics: cachedMetrics,
        findings: buildInsightFindings(cachedMetrics),
        digest: cachedDigest.digest,
        aiAvailable: cachedDigest.aiAvailable,
        cached: true,
      }
    }

    const digestState = await generateDigest(deps, cachedMetrics, range, effectiveRequests)
    if (digestState) {
      await writeCachedInsights(deps.cache, cacheKey, scope, {
        metrics: cachedEntry.metrics,
        digests: { ...cachedEntry.digests, [signature]: digestState },
      })
    }
    return {
      metrics: cachedMetrics,
      findings: buildInsightFindings(cachedMetrics),
      ...(digestState ?? SKIPPED_DIGEST),
      cached: true,
    }
  }

  const freshMetrics = await buildAuthorizedMetrics(deps, range, effectiveRequests)
  const signature = getMetricSignature(freshMetrics)
  const digestState = await generateDigest(deps, freshMetrics, range, effectiveRequests)
  await writeCachedInsights(deps.cache, cacheKey, scope, {
    metrics: mergeMetrics(cachedEntry?.metrics ?? [], freshMetrics),
    digests: { ...(cachedEntry?.digests ?? {}), ...(digestState ? { [signature]: digestState } : {}) },
  })

  return {
    metrics: freshMetrics,
    findings: buildInsightFindings(freshMetrics),
    ...(digestState ?? SKIPPED_DIGEST),
    cached: false,
  }
}

function addAllowedNumber(target: Set<number>, value: number): void {
  if (!Number.isFinite(value)) return
  for (const base of [value, Math.abs(value)]) {
    for (const decimals of [0, 1, 2]) {
      target.add(roundTo(base, decimals))
    }
    target.add(base)
    if (Math.abs(base) >= 1_000) {
      for (const scale of [1_000, 1_000_000]) {
        if (Math.abs(base) < scale) continue
        for (const decimals of [0, 1, 2]) {
          target.add(roundTo(base / scale, decimals) * scale)
        }
      }
    }
  }
}

function buildAllowedNumberSet(
  metrics: InsightMetric[],
  range?: { from: string; to: string },
  trends?: Partial<Record<KpiKey, number[]>>,
): Set<number> {
  const allowed = new Set<number>()
  for (const metric of metrics) {
    addAllowedNumber(allowed, metric.value)
    if (metric.previousValue !== null) addAllowedNumber(allowed, metric.previousValue)
    if (metric.deltaPct !== null) addAllowedNumber(allowed, metric.deltaPct)
  }
  if (trends) {
    for (const series of Object.values(trends)) {
      if (!series) continue
      for (const point of series) addAllowedNumber(allowed, point)
    }
  }
  if (range) {
    // The prompt asks the model to mention the comparison window in plain language
    // ("last 7 days", "June 2026") — whitelist range-derived numbers so those bullets
    // survive validation.
    for (const endpoint of [range.from, range.to]) {
      const [year, month, day] = endpoint.split('-').map((part) => Number(part))
      addAllowedNumber(allowed, year)
      addAllowedNumber(allowed, month)
      addAllowedNumber(allowed, day)
    }
    const fromMs = Date.parse(`${range.from}T00:00:00Z`)
    const toMs = Date.parse(`${range.to}T00:00:00Z`)
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs) {
      const daysInclusive = Math.round((toMs - fromMs) / 86_400_000) + 1
      addAllowedNumber(allowed, daysInclusive)
    }
  }
  return allowed
}

const NUMERIC_TOKEN_PATTERN =
  /[+\-−]?\s*(?:[$€£¥]\s*)?(?:\d{1,3}(?:[.,\s\u00a0]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?:\s*[kKmM%])?/g

function normalizeSeparatedNumber(value: string): number | null {
  let raw = value.replace(/[\s\u00a0]/g, '')
  const lastComma = raw.lastIndexOf(',')
  const lastDot = raw.lastIndexOf('.')

  if (lastComma >= 0 && lastDot >= 0) {
    if (lastDot > lastComma) {
      raw = raw.replace(/,/g, '')
    } else {
      raw = raw.replace(/\./g, '').replace(',', '.')
    }
  } else if (lastComma >= 0) {
    const parts = raw.split(',')
    const fractional = parts[parts.length - 1] ?? ''
    if (parts.length > 2 || fractional.length === 3) {
      raw = raw.replace(/,/g, '')
    } else {
      raw = raw.replace(',', '.')
    }
  } else if (lastDot >= 0) {
    const parts = raw.split('.')
    const fractional = parts[parts.length - 1] ?? ''
    if (parts.length > 2 || fractional.length === 3) {
      raw = raw.replace(/\./g, '')
    }
  }

  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function parseNumericToken(token: string): number[] {
  let raw = token
    .trim()
    .replace(/[−]/g, '-')
    .replace(/[$€£¥]/g, '')
    .replace(/\s+/g, '')

  const suffixMatch = raw.match(/([kKmM%])$/)
  const suffix = suffixMatch?.[1] ?? null
  if (suffix) raw = raw.slice(0, -1)

  const parsed = normalizeSeparatedNumber(raw)
  if (parsed === null) return []

  let value = parsed
  if (suffix === 'k' || suffix === 'K') value *= 1_000
  if (suffix === 'm' || suffix === 'M') value *= 1_000_000
  if (suffix === '%') return [value, value / 100]
  return [value]
}

function matchesAllowedNumber(candidates: number[], allowed: Set<number>): boolean {
  for (const candidate of candidates) {
    for (const allowedValue of allowed) {
      const tolerance = Math.max(Math.abs(allowedValue) * NUMERIC_TOLERANCE, 0.000001)
      if (Math.abs(candidate - allowedValue) <= tolerance) return true
    }
  }
  return false
}

export function validateDigestBullets(
  bullets: string[],
  metrics: InsightMetric[],
  range?: { from: string; to: string },
  trends?: Partial<Record<KpiKey, number[]>>,
): string[] {
  const allowed = buildAllowedNumberSet(metrics, range, trends)
  return bullets.filter((bullet) => {
    const tokens = bullet.match(NUMERIC_TOKEN_PATTERN) ?? []
    if (tokens.length === 0) return true
    return tokens.every((token) => {
      const candidates = parseNumericToken(token)
      return candidates.length > 0 && matchesAllowedNumber(candidates, allowed)
    })
  })
}
