import type { EntityManager } from '@mikro-orm/postgresql'
import { readOmnibusPresentedPrices } from '../lib/omnibusPresentedPrices'
import type { CacheStrategy } from '@open-mercato/cache'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { padDecimalPlaces, parseDecimal } from '@open-mercato/shared/lib/decimal'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { CatalogOffer, CatalogPriceHistoryEntry, CatalogProduct, CatalogProductVariant } from '../data/entities'
import { formatFixedDecimal4 } from '../lib/priceHistoryQuery'
import {
  OMNIBUS_CONFIG_MODULE_ID,
  OMNIBUS_CONFIG_NAME,
  OMNIBUS_DEFAULT_LOOKBACK_DAYS,
  OMNIBUS_DEFAULT_PROGRESSIVE_MAX_GAP_DAYS,
  OMNIBUS_PRICE_REMOVING_UNDO_COMMAND,
  omnibusConfigSchema,
  type OmnibusApplicabilityReason,
  type OmnibusBlock,
  type OmnibusChannelConfig,
  type OmnibusConfig,
  type OmnibusHistoryRow,
  type OmnibusLowestPriceResult,
  type OmnibusMinimizationAxis,
  type OmnibusPresentedEntry,
  type OmnibusResolutionContext,
  type OmnibusResolutionRequest,
} from '../lib/omnibusTypes'
import {
  buildOmnibusCacheKey,
  buildOmnibusCacheTags,
  readOmnibusCache,
  writeOmnibusCache,
} from '../lib/omnibusCache'
import {
  OMNIBUS_IN_WINDOW_LIMIT,
  fetchOmnibusCampaignIds,
  fetchOmnibusFirstOfferIds,
  fetchOmnibusPrecedingIds,
  fetchOmnibusWindowIds,
  type OmnibusCampaignLookup,
  type OmnibusFirstOfferLookup,
  type OmnibusPrecedingLookup,
  type OmnibusScopeColumn,
  type OmnibusWindowLookup,
} from '../lib/omnibusHistoryQueries'

const logger = createLogger('catalog')

const DAY_MS = 24 * 60 * 60 * 1000
const HISTORY_READ_BATCH_SIZE = 10_000

export type OmnibusConfigScope = {
  tenantId: string
  organizationId?: string | null
}

export type OmnibusScopedConfig = {
  scope: Pick<OmnibusResolutionContext, 'tenantId' | 'organizationId'>
  value: OmnibusConfig | null
  exactAmounts?: boolean
}

export interface CatalogOmnibusService {
  readPresentedPrices?: typeof readOmnibusPresentedPrices
  getConfig(scope: OmnibusConfigScope): Promise<OmnibusConfig | null>
  resolvePresentedPriceKindId(
    config: OmnibusConfig,
    channelId: string | null | undefined,
    fallbackPriceKindId?: string | null,
  ): string | null
  computeLowestPrice(
    em: EntityManager,
    context: OmnibusResolutionContext,
    config: OmnibusConfig,
    presentedEntry?: OmnibusPresentedEntry | null,
  ): Promise<OmnibusLowestPriceResult>
  computeLowestPrices(
    em: EntityManager,
    entries: Array<{ context: OmnibusResolutionContext; config: OmnibusConfig; presentedEntry?: OmnibusPresentedEntry | null }>,
  ): Promise<OmnibusLowestPriceResult[]>
  resolveOmnibusBlock(
    em: EntityManager,
    context: OmnibusResolutionContext,
    presentedEntry?: OmnibusPresentedEntry | null,
    priceKindIsPromotion?: boolean,
  ): Promise<OmnibusBlock | null>
  resolveOmnibusBlocks(em: EntityManager, requests: OmnibusResolutionRequest[], config?: OmnibusScopedConfig): Promise<Array<OmnibusBlock | null>>
}

type HistoryScope = { column: OmnibusScopeColumn; id: string }

type PreparedLookup = {
  index: number
  context: OmnibusResolutionContext
  presentedEntry: OmnibusPresentedEntry | null
  presentedPriceKindId: string
  scope: HistoryScope
  channelId: string | null
  channelConfig: OmnibusChannelConfig | null
  lookbackDays: number
  axis: OmnibusMinimizationAxis
  offerId: string | null
  anchor: Date | null
  now: Date
  omnibusExempt: boolean | null
  firstListedAt: Date | null
  newArrival: boolean
}

type WindowedLookup = PreparedLookup & {
  windowStart: Date
  windowEnd: Date
  cacheKey: string
}

type CachedFirstOffer = { recordedAt: string | null }

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function truncToUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function priceValue(row: OmnibusHistoryRow, axis: OmnibusMinimizationAxis) {
  return parseDecimal(axis === 'gross' ? row.unitPriceGross : row.unitPriceNet)
}

function formatReferenceAmount(value: string | null | undefined): string | null {
  const amount = parseDecimal(value)
  return amount === null ? value ?? null : padDecimalPlaces(amount, 4)
}

export function serializeCatalogOmnibusBlock(block: OmnibusBlock | null): OmnibusBlock | null {
  if (!block) return null
  return {
    ...block,
    lowestPriceNet: formatFixedDecimal4(block.lowestPriceNet),
    lowestPriceGross: formatFixedDecimal4(block.lowestPriceGross),
    previousPriceNet: formatFixedDecimal4(block.previousPriceNet),
    previousPriceGross: formatFixedDecimal4(block.previousPriceGross),
  }
}

function compareChronological(left: OmnibusHistoryRow, right: OmnibusHistoryRow): number {
  const delta = Date.parse(left.recordedAt) - Date.parse(right.recordedAt)
  if (delta !== 0) return delta
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

function compareByAxis(left: OmnibusHistoryRow, right: OmnibusHistoryRow, axis: OmnibusMinimizationAxis): number {
  const leftValue = priceValue(left, axis)
  const rightValue = priceValue(right, axis)
  if (leftValue === null && rightValue !== null) return 1
  if (leftValue !== null && rightValue === null) return -1
  if (leftValue !== null && rightValue !== null && !leftValue.eq(rightValue)) return leftValue.lt(rightValue) ? -1 : 1
  return compareChronological(left, right)
}

function isPresentedReduction(row: OmnibusHistoryRow, presented: OmnibusPresentedEntry | null): boolean {
  if (!presented) return false
  const presentedAt = toDate(presented.recordedAt)
  return (
    row.priceId === presented.priceId &&
    row.changeType === presented.changeType &&
    presentedAt !== null &&
    Date.parse(row.recordedAt) === presentedAt.getTime()
  )
}

function isPriceObservation(row: OmnibusHistoryRow): boolean {
  if (row.changeType === 'delete') return false
  return !(row.changeType === 'undo' && row.undoneCommand === OMNIBUS_PRICE_REMOVING_UNDO_COMMAND)
}

export type OmnibusCandidateSelection = {
  lowestRow: OmnibusHistoryRow | null
  previousRow: OmnibusHistoryRow | null
  insufficientHistory: boolean
  coverageStartAt: string | null
}

export function selectOmnibusCandidates(input: {
  baseline: OmnibusHistoryRow | null
  inWindow: OmnibusHistoryRow[]
  presentedEntry: OmnibusPresentedEntry | null
  anchor: Date | null
  axis: OmnibusMinimizationAxis
}): OmnibusCandidateSelection {
  const anchorMs = input.anchor ? input.anchor.getTime() : null
  const pool = input.baseline ? [input.baseline, ...input.inWindow] : [...input.inWindow]
  const candidates = pool.filter(
    (row) =>
      isPriceObservation(row) &&
      !isPresentedReduction(row, input.presentedEntry) &&
      (anchorMs === null || Date.parse(row.recordedAt) < anchorMs),
  )
  if (!candidates.length) {
    return { lowestRow: null, previousRow: null, insufficientHistory: false, coverageStartAt: null }
  }
  const lowest = [...candidates].sort((left, right) => compareByAxis(left, right, input.axis))[0]
  const lowestRow = priceValue(lowest, input.axis) === null ? null : lowest
  const baselineKept = input.baseline !== null && candidates.includes(input.baseline)
  if (baselineKept) {
    return { lowestRow, previousRow: input.baseline, insufficientHistory: false, coverageStartAt: null }
  }
  const oldest = [...candidates].sort(compareChronological)[0]
  return { lowestRow, previousRow: oldest, insufficientHistory: true, coverageStartAt: oldest.recordedAt }
}

export type OmnibusProgressiveFreeze = {
  lowestRow: OmnibusHistoryRow
  previousRow: OmnibusHistoryRow
  anchorAt: string
}

/**
 * Art. 6a(5): a reduction progressively increased within one offer keeps the price in effect before
 * the first reduction as its reference. The offer's observations must start at or below that price,
 * never rise, and never pause longer than `maxGapDays`; otherwise the standard window applies.
 */
export function evaluateProgressiveCampaign(input: {
  campaign: OmnibusHistoryRow[]
  baseline: OmnibusHistoryRow | null
  axis: OmnibusMinimizationAxis
  maxGapDays: number
}): OmnibusProgressiveFreeze | null {
  const campaign = [...input.campaign].sort(compareChronological)
  if (!input.baseline || campaign.length < 2) return null
  if (campaign.length > OMNIBUS_IN_WINDOW_LIMIT) return null
  const baselineValue = priceValue(input.baseline, input.axis)
  const firstValue = priceValue(campaign[0], input.axis)
  if (baselineValue === null || firstValue === null || firstValue.gt(baselineValue)) return null
  const maxGapMs = input.maxGapDays * DAY_MS
  for (let position = 1; position < campaign.length; position += 1) {
    const previous = campaign[position - 1]
    const current = campaign[position]
    const previousValue = priceValue(previous, input.axis)
    const currentValue = priceValue(current, input.axis)
    if (previousValue === null || currentValue === null || currentValue.gt(previousValue)) return null
    if (Date.parse(current.recordedAt) - Date.parse(previous.recordedAt) > maxGapMs) return null
  }
  return { lowestRow: input.baseline, previousRow: campaign[campaign.length - 1], anchorAt: campaign[0].recordedAt }
}

/** Art. 6a(3) `last_price`: the newest observation recorded before the presented reduction, never the reduction itself. */
export function selectPrecedingObservation(
  rows: OmnibusHistoryRow[],
  presentedEntry: OmnibusPresentedEntry | null,
): OmnibusHistoryRow | null {
  const newestFirst = [...rows].sort((left, right) => compareChronological(right, left))
  return newestFirst.find((row) => isPriceObservation(row) && !isPresentedReduction(row, presentedEntry)) ?? null
}

/** Art. 6a(4): a product on the market for less than the lookback is measured over a shorter window. */
export function resolveNewArrivalLookbackDays(input: {
  channelConfig: OmnibusChannelConfig | null
  firstListedAt: Date | null
  lookbackDays: number
  at: Date
}): number | null {
  if (input.channelConfig?.newArrivalRule !== 'shorter_window' || !input.firstListedAt) return null
  const ageDays = Math.floor((input.at.getTime() - input.firstListedAt.getTime()) / DAY_MS)
  if (ageDays < 0 || ageDays >= input.lookbackDays) return null
  const reduced = input.channelConfig.newArrivalsLookbackDays ?? ageDays
  return Math.min(input.lookbackDays, Math.max(1, reduced))
}

function needsExemptFlag(lookup: PreparedLookup): boolean {
  const rule = lookup.channelConfig?.perishableGoodsRule ?? 'standard'
  return rule !== 'standard' && lookup.context.omnibusExempt === undefined
}

function needsFirstListedAt(lookup: PreparedLookup): boolean {
  return lookup.channelConfig?.newArrivalRule === 'shorter_window' && lookup.context.firstListedAt === undefined
}

function isOrdinaryOfferEdit({ offerId, presentedEntry }: PreparedLookup): boolean {
  return presentedEntry?.offerId === offerId && presentedEntry.isAnnounced === false
}

function isProgressiveCandidate(lookup: PreparedLookup): boolean {
  return (
    lookup.channelConfig?.progressiveReductionRule === true &&
    lookup.offerId !== null &&
    !isOrdinaryOfferEdit(lookup) &&
    Boolean(lookup.context.variantId || lookup.context.productId)
  )
}

function referenceId(ref: unknown): string | null {
  if (typeof ref === 'string') return ref
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id
  return null
}

function derogationResult(
  lookup: PreparedLookup,
  reason: OmnibusApplicabilityReason,
  rows: { lowestRow: OmnibusHistoryRow; previousRow: OmnibusHistoryRow },
  windowEnd: Date,
  promotionAnchorAt: string | null,
): OmnibusLowestPriceResult {
  return {
    reason,
    presentedPriceKindId: lookup.presentedPriceKindId,
    lowestRow: rows.lowestRow,
    previousRow: rows.previousRow,
    insufficientHistory: false,
    promotionAnchorAt,
    coverageStartAt: null,
    windowStart: new Date(windowEnd.getTime() - lookup.lookbackDays * DAY_MS).toISOString(),
    windowEnd: windowEnd.toISOString(),
    lookbackDays: lookup.lookbackDays,
    minimizationAxis: lookup.axis,
  }
}

function toHistoryRow(entry: CatalogPriceHistoryEntry): OmnibusHistoryRow {
  const recordedAt = entry.recordedAt instanceof Date ? entry.recordedAt : new Date(entry.recordedAt)
  const undoneCommand = undoneCommandOf(entry.metadata)
  return {
    id: entry.id,
    priceId: entry.priceId,
    changeType: entry.changeType,
    recordedAt: recordedAt.toISOString(),
    unitPriceNet: entry.unitPriceNet ?? null,
    unitPriceGross: entry.unitPriceGross ?? null,
    ...(undoneCommand ? { undoneCommand } : {}),
  }
}

function undoneCommandOf(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.undoneCommand
  return typeof value === 'string' ? value : null
}

function resolveHistoryScope(context: OmnibusResolutionContext): HistoryScope | null {
  if (context.offerId) return { column: 'offer_id', id: context.offerId }
  if (context.variantId) return { column: 'variant_id', id: context.variantId }
  if (context.productId) return { column: 'product_id', id: context.productId }
  return null
}

function earlyResult(
  reason: OmnibusApplicabilityReason,
  presentedPriceKindId: string | null,
  lookbackDays: number,
  axis: OmnibusMinimizationAxis,
): OmnibusLowestPriceResult {
  return {
    reason,
    presentedPriceKindId,
    lowestRow: null,
    previousRow: null,
    insufficientHistory: false,
    promotionAnchorAt: null,
    coverageStartAt: null,
    windowStart: null,
    windowEnd: null,
    lookbackDays,
    minimizationAxis: axis,
  }
}

function emptyBlock(result: OmnibusLowestPriceResult, currencyCode: string, reason: OmnibusApplicabilityReason): OmnibusBlock {
  return {
    presentedPriceKindId: result.presentedPriceKindId,
    lookbackDays: result.lookbackDays,
    minimizationAxis: result.minimizationAxis,
    promotionAnchorAt: result.promotionAnchorAt,
    windowStart: result.windowStart,
    windowEnd: result.windowEnd,
    coverageStartAt: null,
    lowestPriceNet: null,
    lowestPriceGross: null,
    previousPriceNet: null,
    previousPriceGross: null,
    currencyCode,
    applicable: false,
    applicabilityReason: reason,
  }
}

export function buildOmnibusBlock(
  result: OmnibusLowestPriceResult,
  context: OmnibusResolutionContext,
  presentedEntry: OmnibusPresentedEntry | null,
  priceKindIsPromotion: boolean,
  exactAmounts = false,
): OmnibusBlock {
  if (result.reason === 'not_in_eu_market' || result.reason === 'missing_channel_context') {
    return emptyBlock(result, context.currencyCode, result.reason)
  }
  if (!result.lowestRow) return emptyBlock(result, context.currencyCode, result.reason ?? 'no_history')
  const applicable =
    Boolean(presentedEntry?.startsAt) ||
    (Boolean(presentedEntry?.offerId) && presentedEntry?.isAnnounced !== false) ||
    presentedEntry?.isAnnounced === true ||
    priceKindIsPromotion
  const reason: OmnibusApplicabilityReason =
    result.reason ?? (result.insufficientHistory ? 'insufficient_history' : applicable ? 'announced_promotion' : 'not_announced')
  const formatAmount = exactAmounts ? formatReferenceAmount : formatFixedDecimal4
  return {
    presentedPriceKindId: result.presentedPriceKindId,
    lookbackDays: result.lookbackDays,
    minimizationAxis: result.minimizationAxis,
    promotionAnchorAt: result.promotionAnchorAt,
    windowStart: result.windowStart,
    windowEnd: result.windowEnd,
    coverageStartAt: result.coverageStartAt,
    lowestPriceNet: formatAmount(result.lowestRow.unitPriceNet),
    lowestPriceGross: formatAmount(result.lowestRow.unitPriceGross),
    previousPriceNet: formatAmount(result.previousRow?.unitPriceNet ?? null),
    previousPriceGross: formatAmount(result.previousRow?.unitPriceGross ?? null),
    currencyCode: context.currencyCode,
    applicable,
    applicabilityReason: reason,
  }
}

function presentedIdentity(presented: OmnibusPresentedEntry | null): string {
  if (!presented) return 'none'
  const recordedAt = toDate(presented.recordedAt)
  return `${presented.priceId}|${presented.changeType}|${recordedAt ? recordedAt.toISOString() : 'invalid'}`
}

function scopeTargets(context: OmnibusResolutionContext) {
  return { productId: context.productId ?? null, variantId: context.variantId ?? null, offerId: context.offerId ?? null }
}

export class DefaultCatalogOmnibusService implements CatalogOmnibusService {
  readonly readPresentedPrices = readOmnibusPresentedPrices

  constructor(
    private readonly moduleConfigService: ModuleConfigService | null,
    private readonly cache: CacheStrategy | null,
  ) {}

  async getConfig(scope: OmnibusConfigScope): Promise<OmnibusConfig | null> {
    if (!this.moduleConfigService) return null
    const raw = await this.moduleConfigService.getValue<unknown>(OMNIBUS_CONFIG_MODULE_ID, OMNIBUS_CONFIG_NAME, {
      scope: { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null },
    })
    if (raw === null || raw === undefined) return null
    const parsed = omnibusConfigSchema.safeParse(raw)
    if (!parsed.success) {
      logger.warn('[internal] catalog omnibus config is invalid; treating omnibus as disabled', {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId ?? null,
        issues: parsed.error.issues.map((issue) => issue.path.join('.')),
      })
      return null
    }
    return parsed.data
  }

  resolvePresentedPriceKindId(
    config: OmnibusConfig,
    channelId: string | null | undefined,
    fallbackPriceKindId?: string | null,
  ): string | null {
    const channelConfig = channelId ? config.channels[channelId] : undefined
    return channelConfig?.presentedPriceKindId ?? config.defaultPresentedPriceKindId ?? fallbackPriceKindId ?? null
  }

  async computeLowestPrice(
    em: EntityManager,
    context: OmnibusResolutionContext,
    config: OmnibusConfig,
    presentedEntry: OmnibusPresentedEntry | null = null,
  ): Promise<OmnibusLowestPriceResult> {
    const [result] = await this.computeLowestPrices(em, [{ context, config, presentedEntry }])
    return result
  }

  async computeLowestPrices(
    em: EntityManager,
    entries: Array<{ context: OmnibusResolutionContext; config: OmnibusConfig; presentedEntry?: OmnibusPresentedEntry | null }>,
  ): Promise<OmnibusLowestPriceResult[]> {
    const results: Array<OmnibusLowestPriceResult | null> = entries.map(() => null)
    const prepared: PreparedLookup[] = []
    entries.forEach((entry, index) => {
      const gated = this.prepareLookup(index, entry.context, entry.config, entry.presentedEntry ?? null)
      if ('reason' in gated) results[index] = gated
      else prepared.push(gated)
    })
    await this.loadDerogationAttributes(em, prepared)
    const standard = await this.resolveDerogations(em, prepared, results)
    await this.resolveOfferAnchors(em, standard)
    const windowed = standard.map((lookup) => this.applyWindow(lookup))
    const pending: WindowedLookup[] = []
    for (const lookup of windowed) {
      const cached = await readOmnibusCache<OmnibusLowestPriceResult>(this.cache, lookup.context.tenantId, lookup.cacheKey)
      if (cached) results[lookup.index] = cached
      else pending.push(lookup)
    }
    if (pending.length) {
      const computed = await this.computeFromHistory(em, pending)
      for (let position = 0; position < pending.length; position += 1) {
        const lookup = pending[position]
        const result = computed[position]
        results[lookup.index] = result
        await writeOmnibusCache(
          this.cache,
          lookup.context.tenantId,
          lookup.cacheKey,
          result,
          buildOmnibusCacheTags(lookup.context, scopeTargets(lookup.context)),
        )
      }
    }
    return results.map((result, index) => {
      if (result) return result
      const entry = entries[index]
      return earlyResult('no_history', null, entry.config.lookbackDays, entry.config.minimizationAxis)
    })
  }

  async resolveOmnibusBlock(
    em: EntityManager,
    context: OmnibusResolutionContext,
    presentedEntry: OmnibusPresentedEntry | null = null,
    priceKindIsPromotion = false,
  ): Promise<OmnibusBlock | null> {
    const [block] = await this.resolveOmnibusBlocks(em, [{ context, presentedEntry, priceKindIsPromotion }])
    return block ?? null
  }

  async resolveOmnibusBlocks(em: EntityManager, requests: OmnibusResolutionRequest[], config?: OmnibusScopedConfig): Promise<Array<OmnibusBlock | null>> {
    const blocks: Array<OmnibusBlock | null> = requests.map(() => null)
    if (!requests.length) return blocks
    const configs = await this.loadConfigs(requests, config)
    const enabled: Array<{ index: number; config: OmnibusConfig }> = []
    requests.forEach((request, index) => {
      const config = configs.get(configKey(request.context)) ?? null
      if (config && config.enabled === true) enabled.push({ index, config })
    })
    if (!enabled.length) return blocks
    try {
      const results = await this.computeLowestPrices(
        em,
        enabled.map(({ index, config }) => ({
          context: requests[index].context,
          config,
          presentedEntry: requests[index].presentedEntry ?? null,
        })),
      )
      enabled.forEach(({ index }, position) => {
        const request = requests[index]
        blocks[index] = buildOmnibusBlock(
          results[position],
          request.context,
          request.presentedEntry ?? null,
          request.priceKindIsPromotion === true,
          config?.exactAmounts === true,
        )
      })
    } catch (err) {
      const first = requests[enabled[0].index].context
      logger.error('[internal] catalog omnibus resolution failed', {
        tenantId: first.tenantId,
        organizationId: first.organizationId,
        channelId: first.channelId ?? null,
        priceKindId: first.priceKindId ?? null,
        currencyCode: first.currencyCode,
        requestCount: enabled.length,
        err,
      })
      getTelemetryRuntime()?.reportError(err, {
        module: 'catalog',
        code: 'catalog.omnibus_resolution_failed',
        attributes: { requestCount: enabled.length },
      })
      return requests.map(() => null)
    }
    return blocks
  }

  private async loadConfigs(requests: OmnibusResolutionRequest[], config?: OmnibusScopedConfig): Promise<Map<string, OmnibusConfig | null>> {
    const configs = new Map<string, OmnibusConfig | null>()
    if (config) configs.set(configKey(config.scope), config.value)
    for (const request of requests) {
      const key = configKey(request.context)
      if (configs.has(key)) continue
      configs.set(
        key,
        await this.getConfig({ tenantId: request.context.tenantId, organizationId: request.context.organizationId }),
      )
    }
    return configs
  }

  private prepareLookup(
    index: number,
    context: OmnibusResolutionContext,
    config: OmnibusConfig,
    presentedEntry: OmnibusPresentedEntry | null,
  ): PreparedLookup | OmnibusLowestPriceResult {
    const channelId = context.channelId ?? null
    const channelConfig = channelId ? config.channels[channelId] : undefined
    const lookbackDays = channelConfig?.lookbackDays ?? config.lookbackDays ?? OMNIBUS_DEFAULT_LOOKBACK_DAYS
    const axis = channelConfig?.minimizationAxis ?? config.minimizationAxis ?? 'gross'
    const presentedPriceKindId = context.priceKindId ?? this.resolvePresentedPriceKindId(config, channelId)
    if (config.enabled !== true) return earlyResult('no_history', presentedPriceKindId, lookbackDays, axis)
    const codes = config.enabledCountryCodes ?? []
    if (!codes.length) return earlyResult('not_in_eu_market', presentedPriceKindId, lookbackDays, axis)
    if (!channelId) {
      const mode = context.isStorefront === true ? 'require_channel' : config.noChannelMode ?? 'best_effort'
      if (mode === 'require_channel') {
        return earlyResult('missing_channel_context', presentedPriceKindId, lookbackDays, axis)
      }
    } else {
      const countryCode = channelConfig?.countryCode
      if (!countryCode || !codes.includes(countryCode)) {
        return earlyResult('not_in_eu_market', presentedPriceKindId, lookbackDays, axis)
      }
    }
    const scope = resolveHistoryScope(context)
    if (!scope || !presentedPriceKindId) return earlyResult('no_history', presentedPriceKindId, lookbackDays, axis)
    return {
      index,
      context,
      presentedEntry,
      presentedPriceKindId,
      scope,
      channelId,
      channelConfig: channelConfig ?? null,
      lookbackDays,
      axis,
      offerId: context.offerId ?? presentedEntry?.offerId ?? null,
      anchor: toDate(presentedEntry?.startsAt ?? null),
      now: context.now ?? new Date(),
      omnibusExempt: context.omnibusExempt ?? null,
      firstListedAt: toDate(context.firstListedAt ?? null),
      newArrival: false,
    }
  }

  private async loadDerogationAttributes(em: EntityManager, prepared: PreparedLookup[]): Promise<void> {
    const needsProductAttributes = (lookup: PreparedLookup) => needsExemptFlag(lookup) || needsFirstListedAt(lookup)
    const needing = prepared.filter((lookup) => needsProductAttributes(lookup) || (
      lookup.channelConfig?.progressiveReductionRule && lookup.offerId && !isOrdinaryOfferEdit(lookup) &&
      !lookup.context.variantId && !lookup.context.productId
    ))
    if (!needing.length) return
    const groups = new Map<string, PreparedLookup[]>()
    for (const lookup of needing) {
      const key = configKey(lookup.context)
      const bucket = groups.get(key) ?? []
      bucket.push(lookup)
      groups.set(key, bucket)
    }
    for (const group of groups.values()) {
      const scope = { tenantId: group[0].context.tenantId, organizationId: group[0].context.organizationId }
      const variantIds = uniqueIds(group.map((lookup) => lookup.context.variantId ?? null))
      const variants = variantIds.length
        ? await findWithDecryption(em, CatalogProductVariant, { id: { $in: variantIds }, ...scope }, undefined, scope)
        : []
      const variantById = new Map(variants.map((variant) => [variant.id, variant]))
      const offerIds = uniqueIds(
        group
          .filter((lookup) => !lookup.context.productId && !lookup.context.variantId)
          .map((lookup) => lookup.context.offerId ?? null),
      )
      const offers = offerIds.length
        ? await findWithDecryption(em, CatalogOffer, { id: { $in: offerIds }, ...scope }, undefined, scope)
        : []
      const offerById = new Map(offers.map((offer) => [offer.id, offer]))
      const productIdOf = (lookup: PreparedLookup): string | null =>
        lookup.context.productId ??
        referenceId(lookup.context.variantId ? variantById.get(lookup.context.variantId)?.product : null) ??
        referenceId(lookup.context.offerId ? offerById.get(lookup.context.offerId)?.product : null)
      const productIds = uniqueIds(group.filter(needsProductAttributes).map(productIdOf))
      const products = productIds.length
        ? await findWithDecryption(em, CatalogProduct, { id: { $in: productIds }, ...scope }, undefined, scope)
        : []
      const productById = new Map(products.map((product) => [product.id, product]))
      for (const lookup of group) {
        const productId = productIdOf(lookup)
        if (!lookup.context.productId && productId) lookup.context = { ...lookup.context, productId }
        const product = productId ? productById.get(productId) : undefined
        const variant = lookup.context.variantId ? variantById.get(lookup.context.variantId) : undefined
        if (lookup.context.omnibusExempt === undefined) {
          lookup.omnibusExempt = variant?.omnibusExempt ?? product?.omnibusExempt ?? null
        }
        if (lookup.context.firstListedAt === undefined) {
          lookup.firstListedAt = toDate(product?.firstListedAt ?? null)
        }
      }
    }
  }

  private async resolveDerogations(
    em: EntityManager,
    prepared: PreparedLookup[],
    results: Array<OmnibusLowestPriceResult | null>,
  ): Promise<PreparedLookup[]> {
    const resolved = new Set<number>()
    const progressive = prepared.filter(isProgressiveCandidate)
    if (progressive.length) {
      const outcomes = await this.resolveProgressive(em, progressive)
      progressive.forEach((lookup, position) => {
        const outcome = outcomes[position]
        if (!outcome) return
        results[lookup.index] = outcome
        resolved.add(lookup.index)
      })
    }
    const lastPrice: PreparedLookup[] = []
    for (const lookup of prepared) {
      if (resolved.has(lookup.index) || lookup.omnibusExempt !== true) continue
      const rule = lookup.channelConfig?.perishableGoodsRule ?? 'standard'
      if (rule === 'exempt') {
        results[lookup.index] = earlyResult('perishable_exempt', lookup.presentedPriceKindId, lookup.lookbackDays, lookup.axis)
        resolved.add(lookup.index)
      } else if (rule === 'last_price') {
        lastPrice.push(lookup)
      }
    }
    if (lastPrice.length) {
      const outcomes = await this.resolveLastPrice(em, lastPrice)
      lastPrice.forEach((lookup, position) => {
        const outcome = outcomes[position]
        if (!outcome) return
        results[lookup.index] = outcome
        resolved.add(lookup.index)
      })
    }
    return prepared.filter((lookup) => !resolved.has(lookup.index))
  }

  private async resolveProgressive(
    em: EntityManager,
    lookups: PreparedLookup[],
  ): Promise<Array<OmnibusLowestPriceResult | null>> {
    const campaignLookups: OmnibusCampaignLookup[] = lookups.map((lookup) => ({
      tenantId: lookup.context.tenantId,
      organizationId: lookup.context.organizationId,
      offerId: lookup.offerId as string,
      baselineScopeColumn: lookup.context.variantId ? 'variant_id' : 'product_id',
      baselineScopeId: (lookup.context.variantId ?? lookup.context.productId) as string,
      asOf: lookup.now,
      priceKindId: lookup.presentedPriceKindId,
      currencyCode: lookup.context.currencyCode,
      channelId: lookup.channelId,
    }))
    const sets = await fetchOmnibusCampaignIds(em, campaignLookups)
    const ids = new Set<string>()
    for (const set of sets) {
      if (set.campaignTruncated) continue
      if (set.baselineId) ids.add(set.baselineId)
      for (const id of set.campaignIds) ids.add(id)
    }
    const rows = await this.hydrate(em, lookups.map((lookup) => lookup.context), Array.from(ids))
    return lookups.map((lookup, position) => {
      const set = sets[position]
      if (set.campaignTruncated) return null
      const frozen = evaluateProgressiveCampaign({
        campaign: set.campaignIds.map((id) => rows.get(id)).filter(isPresent),
        baseline: set.baselineId ? rows.get(set.baselineId) ?? null : null,
        axis: lookup.axis,
        maxGapDays: lookup.channelConfig?.progressiveMaxGapDays ?? OMNIBUS_DEFAULT_PROGRESSIVE_MAX_GAP_DAYS,
      })
      if (!frozen) return null
      return derogationResult(lookup, 'progressive_reduction_frozen', frozen, new Date(frozen.anchorAt), frozen.anchorAt)
    })
  }

  private async resolveLastPrice(
    em: EntityManager,
    lookups: PreparedLookup[],
  ): Promise<Array<OmnibusLowestPriceResult | null>> {
    const bounds = lookups.map((lookup) => toDate(lookup.presentedEntry?.recordedAt ?? null) ?? lookup.now)
    const precedingLookups: OmnibusPrecedingLookup[] = lookups.map((lookup, position) => ({
      tenantId: lookup.context.tenantId,
      organizationId: lookup.context.organizationId,
      scopeColumn: lookup.scope.column,
      scopeId: lookup.scope.id,
      priceKindId: lookup.presentedPriceKindId,
      currencyCode: lookup.context.currencyCode,
      channelId: lookup.channelId,
      before: bounds[position],
      variantId: lookup.context.variantId ?? null,
    }))
    const idSets = await fetchOmnibusPrecedingIds(em, precedingLookups)
    const rows = await this.hydrate(
      em,
      lookups.map((lookup) => lookup.context),
      Array.from(new Set(idSets.flat())),
    )
    return lookups.map((lookup, position) => {
      const preceding = selectPrecedingObservation(
        idSets[position].map((id) => rows.get(id)).filter(isPresent),
        lookup.presentedEntry,
      )
      if (!preceding || priceValue(preceding, lookup.axis) === null) return null
      return derogationResult(lookup, 'perishable_last_price', { lowestRow: preceding, previousRow: preceding }, bounds[position], null)
    })
  }

  private async resolveOfferAnchors(em: EntityManager, prepared: PreparedLookup[]): Promise<void> {
    const needing = prepared.filter((lookup) =>
      lookup.anchor === null && lookup.offerId !== null && !isOrdinaryOfferEdit(lookup),
    )
    if (!needing.length) return
    const misses: Array<{ lookup: PreparedLookup; key: string }> = []
    for (const lookup of needing) {
      const key = firstOfferCacheKey(lookup)
      const cached = await readOmnibusCache<CachedFirstOffer>(this.cache, lookup.context.tenantId, key)
      if (cached) lookup.anchor = toDate(cached.recordedAt)
      else misses.push({ lookup, key })
    }
    if (!misses.length) return
    const offerLookups: OmnibusFirstOfferLookup[] = misses.map(({ lookup }) => ({
      tenantId: lookup.context.tenantId,
      organizationId: lookup.context.organizationId,
      offerId: lookup.offerId as string,
      priceKindId: lookup.presentedPriceKindId,
      currencyCode: lookup.context.currencyCode,
      channelId: lookup.channelId,
    }))
    const ids = await fetchOmnibusFirstOfferIds(em, offerLookups)
    const rows = await this.hydrate(em, misses.map(({ lookup }) => lookup.context), ids.filter(isPresent))
    for (let position = 0; position < misses.length; position += 1) {
      const { lookup, key } = misses[position]
      const id = ids[position]
      const row = id ? rows.get(id) ?? null : null
      lookup.anchor = row ? new Date(row.recordedAt) : null
      await writeOmnibusCache(
        this.cache,
        lookup.context.tenantId,
        key,
        { recordedAt: row ? row.recordedAt : null } satisfies CachedFirstOffer,
        buildOmnibusCacheTags(lookup.context, { ...scopeTargets(lookup.context), offerId: lookup.offerId }),
      )
    }
  }

  private applyWindow(prepared: PreparedLookup): WindowedLookup {
    const windowEnd = prepared.anchor ?? prepared.now
    const reducedLookbackDays = resolveNewArrivalLookbackDays({
      channelConfig: prepared.channelConfig,
      firstListedAt: prepared.firstListedAt,
      lookbackDays: prepared.lookbackDays,
      at: windowEnd,
    })
    const lookup: PreparedLookup = {
      ...prepared,
      lookbackDays: reducedLookbackDays ?? prepared.lookbackDays,
      newArrival: reducedLookbackDays !== null,
    }
    const windowStart = new Date(windowEnd.getTime() - lookup.lookbackDays * DAY_MS)
    const cacheKey = buildOmnibusCacheKey('lowest', [
      lookup.context.tenantId,
      lookup.context.organizationId,
      `${lookup.scope.column}=${lookup.scope.id}`,
      lookup.channelId ?? 'none',
      lookup.presentedPriceKindId,
      lookup.context.currencyCode,
      lookup.axis,
      lookup.lookbackDays,
      truncToUtcDay(windowStart),
      lookup.anchor ? truncToUtcDay(lookup.anchor) : 'none',
      lookup.anchor ? lookup.anchor.toISOString() : 'sliding',
      presentedIdentity(lookup.presentedEntry),
      lookup.newArrival ? 'new_arrival' : 'standard',
    ])
    return { ...lookup, windowStart, windowEnd, cacheKey }
  }

  private async computeFromHistory(em: EntityManager, lookups: WindowedLookup[]): Promise<OmnibusLowestPriceResult[]> {
    const windowLookups: OmnibusWindowLookup[] = lookups.map((lookup) => ({
      tenantId: lookup.context.tenantId,
      organizationId: lookup.context.organizationId,
      scopeColumn: lookup.scope.column,
      scopeId: lookup.scope.id,
      priceKindId: lookup.presentedPriceKindId,
      currencyCode: lookup.context.currencyCode,
      channelId: lookup.channelId,
      windowStart: lookup.windowStart,
      windowEnd: lookup.windowEnd,
    }))
    const idSets = await fetchOmnibusWindowIds(em, windowLookups)
    const allIds = new Set<string>()
    for (const set of idSets) {
      if (set.baselineId) allIds.add(set.baselineId)
      for (const id of set.inWindowIds) allIds.add(id)
    }
    const rows = await this.hydrate(em, lookups.map((lookup) => lookup.context), Array.from(allIds))
    return lookups.map((lookup, position) => {
      const set = idSets[position]
      const baseline = set.baselineId ? rows.get(set.baselineId) ?? null : null
      const inWindow = set.inWindowIds.map((id) => rows.get(id)).filter(isPresent)
      const selection = selectOmnibusCandidates({
        baseline,
        inWindow,
        presentedEntry: lookup.presentedEntry,
        anchor: lookup.anchor,
        axis: lookup.axis,
      })
      return {
        reason: lookup.newArrival && selection.lowestRow ? 'new_arrival_reduced_window' : null,
        presentedPriceKindId: lookup.presentedPriceKindId,
        lowestRow: selection.lowestRow,
        previousRow: selection.previousRow,
        insufficientHistory: selection.insufficientHistory,
        promotionAnchorAt: lookup.anchor ? lookup.anchor.toISOString() : null,
        coverageStartAt: selection.coverageStartAt,
        windowStart: lookup.windowStart.toISOString(),
        windowEnd: lookup.windowEnd.toISOString(),
        lookbackDays: lookup.lookbackDays,
        minimizationAxis: lookup.axis,
      }
    })
  }

  private async hydrate(
    em: EntityManager,
    contexts: OmnibusResolutionContext[],
    ids: string[],
  ): Promise<Map<string, OmnibusHistoryRow>> {
    const rows = new Map<string, OmnibusHistoryRow>()
    if (!ids.length) return rows
    const scopes = new Map<string, { tenantId: string; organizationId: string }>()
    for (const context of contexts) {
      scopes.set(configKey(context), { tenantId: context.tenantId, organizationId: context.organizationId })
    }
    for (const scope of scopes.values()) {
      for (let offset = 0; offset < ids.length; offset += HISTORY_READ_BATCH_SIZE) {
        const entries = await findWithDecryption(
          em,
          CatalogPriceHistoryEntry,
          { id: { $in: ids.slice(offset, offset + HISTORY_READ_BATCH_SIZE) }, ...scope },
          undefined,
          scope,
        )
        for (const entry of entries) rows.set(entry.id, toHistoryRow(entry))
      }
    }
    return rows
  }
}

function configKey(context: Pick<OmnibusResolutionContext, 'tenantId' | 'organizationId'>): string {
  return `${context.tenantId}|${context.organizationId}`
}

function firstOfferCacheKey(lookup: PreparedLookup): string {
  return buildOmnibusCacheKey('first-offer', [
    lookup.context.tenantId,
    lookup.context.organizationId,
    lookup.offerId,
    lookup.presentedPriceKindId,
    lookup.context.currencyCode,
    lookup.channelId ?? 'none',
  ])
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined
}

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter(isPresent)))
}
