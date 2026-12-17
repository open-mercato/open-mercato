import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { z } from 'zod'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createMoney, resolveCurrency, type Currency } from '@open-mercato/shared/lib/money'
import { moneyToColumns, type MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CatalogOmnibusService } from '@open-mercato/core/modules/catalog/services/catalogOmnibusService'

const logger = createLogger('sales')
const priceIdSchema = z.string().uuid()

export type OmnibusSnapshotTarget = {
  omnibusReferenceNet?: MoneyColumns | null
  omnibusReferenceGross?: MoneyColumns | null
  omnibusPromotionAnchorAt?: Date | null
  omnibusApplicabilityReason?: string | null
  isPersonalized?: boolean | null
  personalizationReason?: string | null
}

export type OmnibusSourceLine = {
  productId?: string | null
  productVariantId?: string | null
  priceId?: string | null
  currencyCode?: string | null
  metadata?: Record<string, unknown> | null
}

export type OmnibusDocumentScope = {
  tenantId: string
  organizationId: string
  channelId?: string | null
  currencyCode: string
}

export const PRICE_PERSONALIZATION_REASONS = [
  'customer_specific_price',
  'customer_group_price',
  'user_specific_price',
  'user_group_price',
] as const

export type PricePersonalizationReason = (typeof PRICE_PERSONALIZATION_REASONS)[number]

export type PricePersonalization = {
  isPersonalized: boolean
  personalizationReason: PricePersonalizationReason | null
}

/** The line upsert path records the applied price id on the line metadata rather than on the input. */
export function readOmnibusSourcePriceId(sourceLine: OmnibusSourceLine): string | null {
  if (typeof sourceLine.priceId === 'string' && sourceLine.priceId.length) return sourceLine.priceId
  const metadataPriceId = sourceLine.metadata?.priceId
  return typeof metadataPriceId === 'string' && metadataPriceId.length ? metadataPriceId : null
}

/** Null when the catalog module is absent, or during a bulk import where a per-line lookup is an N+1. */
export function resolveOmnibusService(ctx: Pick<CommandRuntimeContext, 'container' | 'bulkImport'>): CatalogOmnibusService | null {
  if (ctx.bulkImport) return null
  return tryResolve<CatalogOmnibusService>(ctx.container, 'catalogOmnibusService') ?? null
}

/**
 * Art. 6(1)(ea) disclosure for a sold line, read from the price row that was actually applied:
 * it answers whether the price this buyer paid was selected for them.
 */
export function readPricePersonalization(price: {
  customerId?: string | null
  customerGroupId?: string | null
  userId?: string | null
  userGroupId?: string | null
}): PricePersonalization {
  if (price.customerId) return { isPersonalized: true, personalizationReason: 'customer_specific_price' }
  if (price.customerGroupId) return { isPersonalized: true, personalizationReason: 'customer_group_price' }
  if (price.userId) return { isPersonalized: true, personalizationReason: 'user_specific_price' }
  if (price.userGroupId) return { isPersonalized: true, personalizationReason: 'user_group_price' }
  return { isPersonalized: false, personalizationReason: null }
}

/**
 * Written once at line creation and never recomputed: the line is the record of what the buyer
 * was shown. Best-effort — a failure here never blocks the sales document write. Immutability
 * comes from the callers capturing only for new lines; `em` must be a fork so a failed lookup
 * cannot abort the parent transaction.
 */
export async function applyOmnibusSnapshotToLine(params: {
  em: EntityManager
  ctx: Pick<CommandRuntimeContext, 'container' | 'bulkImport'>
  line: OmnibusSnapshotTarget
  sourceLine: OmnibusSourceLine
  document: OmnibusDocumentScope
  documentKind: 'order' | 'quote'
}): Promise<void> {
  const { line, sourceLine, ...scope } = params
  await applyOmnibusSnapshotsToLines({ ...scope, lines: [{ line, sourceLine }] })
}

export async function applyOmnibusSnapshotsToLines(params: {
  em: EntityManager
  ctx: Pick<CommandRuntimeContext, 'container' | 'bulkImport'>
  lines: Array<{ line: OmnibusSnapshotTarget; sourceLine: OmnibusSourceLine }>
  document: OmnibusDocumentScope
  documentKind: 'order' | 'quote'
}): Promise<void> {
  const { em, ctx, document, documentKind } = params
  const candidates = params.lines.flatMap((candidate) => {
    const priceId = readOmnibusSourcePriceId(candidate.sourceLine)
    return priceId && priceIdSchema.safeParse(priceId).success ? [{ ...candidate, priceId: priceId.toLowerCase() }] : []
  })
  if (!candidates.length) return
  const scope = { tenantId: document.tenantId, organizationId: document.organizationId }
  try {
    const service = resolveOmnibusService(ctx)
    if (!service?.readPresentedPrices) return
    const config = await service.getConfig(scope)
    if (!config?.enabled) return
    const variantIds = candidates.flatMap(({ sourceLine }) => sourceLine.productVariantId ? [sourceLine.productVariantId.toLowerCase()] : [])
    const { presentedPrices, productIdsByVariant } = await service.readPresentedPrices(
      em, scope, [...new Set(candidates.map(({ priceId }) => priceId))], [...new Set(variantIds)],
    )
    const priced = candidates.flatMap((candidate) => {
      const price = presentedPrices.get(candidate.priceId)
      const { sourceLine } = candidate
      const variantId = sourceLine.productVariantId?.toLowerCase()
      const variantProductId = variantId ? productIdsByVariant.get(variantId) : null
      const productId = sourceLine.productId?.toLowerCase() ?? variantProductId
      if (!price || !productId || price.productId !== productId
        || (variantId && variantProductId !== productId)
        || (price.variantId && price.variantId !== variantId)
        || (price.channelId && document.channelId && price.channelId !== document.channelId)
        || price.currencyCode !== (sourceLine.currencyCode ?? document.currencyCode).toUpperCase()) return []
      return [{ ...candidate, price, productId }]
    })
    if (!priced.length) return
    const blocks = await service.resolveOmnibusBlocks(
      em,
      priced.map(({ sourceLine, price, productId }) => ({
        context: {
          tenantId: document.tenantId,
          organizationId: document.organizationId,
          productId,
          variantId: sourceLine.productVariantId ?? null,
          offerId: null,
          channelId: document.channelId ?? price.channelId,
          priceKindId: price.priceKindId,
          currencyCode: price.currencyCode,
          isStorefront: false,
        },
        presentedEntry: price.presentedEntry,
        priceKindIsPromotion: price.priceKindIsPromotion,
      })),
      { scope, value: config, exactAmounts: true },
    )
    const currencies = new Map<string, Currency | null>()
    for (const [index, { line, price }] of priced.entries()) {
      const block = blocks[index]
      if (!block) continue
      let currency = currencies.get(price.currencyCode)
      if (block.lowestPriceNet !== null || block.lowestPriceGross !== null) {
        if (currency === undefined) {
          try {
            currency = await resolveCurrency(ctx.container, { ...scope, code: price.currencyCode })
          } catch (error) {
            reportCaptureError(error, documentKind, candidates.length, scope)
            currency = null
          }
          currencies.set(price.currencyCode, currency)
        }
        if (currency === null) continue
      }
      try {
        Object.assign(line, {
          omnibusReferenceNet: currency && block.lowestPriceNet !== null ? moneyToColumns(createMoney(block.lowestPriceNet, currency)) : null,
          omnibusReferenceGross: currency && block.lowestPriceGross !== null ? moneyToColumns(createMoney(block.lowestPriceGross, currency)) : null,
          omnibusPromotionAnchorAt: block.promotionAnchorAt ? new Date(block.promotionAnchorAt) : null,
          omnibusApplicabilityReason: block.applicabilityReason,
          ...readPricePersonalization(price),
        })
      } catch (error) {
        reportCaptureError(error, documentKind, 1, scope)
      }
    }
  } catch (err) {
    reportCaptureError(err, documentKind, candidates.length, scope)
  }
}

function reportCaptureError(err: unknown, documentKind: 'order' | 'quote', lineCount: number, scope: { tenantId: string; organizationId: string }) {
  logger.error('[internal] sales line omnibus snapshot capture failed', { documentKind, lineCount, ...scope, err })
  getTelemetryRuntime()?.reportError(err, {
    module: 'sales',
    code: 'sales.omnibus_snapshot_capture_failed',
    attributes: { documentKind, lineCount },
  })
}
