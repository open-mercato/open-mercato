import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { badRequest, CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveAmountDecimalPlaces } from '@open-mercato/shared/lib/decimal'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EffectiveAssortmentScope } from '@open-mercato/shared/lib/catalog-visibility'
import { E } from '#generated/entities.ids.generated'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { CatalogProduct, CatalogProductVariant } from '@open-mercato/core/modules/catalog/data/entities'
import { filterRowsForVariant } from '@open-mercato/core/modules/catalog/lib/pricing'
import { deriveQuantityRules } from '@open-mercato/availability/modules/availability/lib/quantityRules'
import type { QuantityRules } from '@open-mercato/availability/modules/availability/lib/quantityRules'

import { Cart, CartLine } from '../data/entities'
import type { CartLineActorType, CartStatus } from '../data/entities'
import {
  CART_PROPOSAL_DEFAULT_TTL_SECONDS,
  cartProposalCreateLinesSchema,
  cartProposalCreateTtlSecondsSchema,
  cartProposalIdSchema,
} from '../data/validators'
import type { CartProposalCreateLineInput } from '../data/validators'
import { emitCartEvent } from '../events'
import { resolveCartCurrencyDecimalPlaces } from '../lib/exactPricing'
import { withCartLineMutationLock } from '../lib/lineMutationLock'
import { assertCartNotLocked } from '../lib/lockGuard'
import type { CartPromotionWarning } from '../lib/promotionContext'
import { addCartQuantities, assertCartQuantity, toWritableCartQuantity } from '../lib/quantity'
import { resolveResolvedLinePriceBasis } from '../lib/reprice'
import { releaseCartCodeReservations } from '../lib/sweepers'
import type { CartCodeServiceLike } from '../lib/sweepers'
import { generateCartToken } from '../lib/token'
import { cartVisibilityKey, evaluateCartVisibility, isVisible } from '../lib/visibility'
import { EMPTY_CART_TOTALS } from './cart'
import {
  applyPriceSnapshot,
  buildCartPricingRowFilterContext,
  buildCartPromotionsAndTotalsPhases,
  buildMergeKey,
  checkQuantityRule,
  computeLineTotals,
  emitCartPromotionsAndTotalsSideEffects,
  emitVisibilityRejectedEvent,
  fetchPriceRowsBatch,
  groupRowsByProduct,
  isSimpleNonConfigurableProduct,
  resolveLinePricing,
  resolveSnapshotFields,
  resolveVariantProductId,
  toCartLineSnapshot,
  tryResolvePolicyResolutionService,
} from './lines'
import type { CartLineSnapshot } from './lines'

const logger = createLogger('cart').child({ component: 'proposal' })

const PROPOSAL_AUTHOR_FEATURE = 'cart.proposals.author'

const cartCrudIndexer: CrudIndexerConfig<Cart> = { entityType: E.cart.cart }
const cartCrudEvents: CrudEventsConfig<Cart> = {
  module: 'cart',
  entity: 'cart',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}
const cartLineCrudIndexer: CrudIndexerConfig<CartLine> = { entityType: E.cart.cart_line }

type ProposalScope = { tenantId: string; organizationId: string }

function getEntityIdentifiers(entity: { id: string; tenantId: string; organizationId: string }) {
  return { id: entity.id, organizationId: entity.organizationId, tenantId: entity.tenantId }
}

/**
 * The target buyer as `storeContextService.resolveForBuyer` returns it (§7a.2, D-R5-CA15,
 * D-CA8-1). A proposal is always in the target's currency, so `currencyCode` is accepted and
 * not used; a `null` `taxMode` falls back to the target's.
 */
export type CartProposalBuyerContext = {
  customerId: string | null
  customerIds: string[]
  customerGroupIds: string[]
  priceKindId: string | null
  taxMode: 'net' | 'gross' | null
  currencyCode?: string | null
  buyerDigest: string
  assortmentScope?: EffectiveAssortmentScope | null
}

export type CartProposalCreateInput = {
  targetCartId: string
  lines: CartProposalCreateLineInput[]
  ttlSeconds?: number
  buyerContext: CartProposalBuyerContext
}

export type CartProposalRejectionReason = 'product_unavailable' | 'variant_required'

export type CartProposalRejectedLine = {
  productId: string
  variantId: string | null
  reason: CartProposalRejectionReason
}

export type CartProposalCreateWarning = {
  code: CartProposalRejectionReason | 'quantity_capped'
  productId: string
  variantId: string | null
}

export type CartProposalCreateResult = {
  proposalCartId: string
  tenantId: string
  organizationId: string
  lines: CartLineSnapshot[]
  totals: Cart['totals']
  warnings?: CartProposalCreateWarning[]
  rejectedLines: CartProposalRejectedLine[]
  expiresAt: string
}

export type CartProposalRejectInput = {
  proposalCartId: string
  tenantId: string
  organizationId: string
  rejectedBy: 'buyer' | 'author'
}

export type CartProposalRejectResult = {
  proposalCartId: string
  status: CartStatus
  alreadyResolved: boolean
}

export type CartProposalAuthor = {
  actorType: CartLineActorType | null
  actorId: string | null
  lineCount: number
}

async function assertHoldsProposalAuthorFeature(
  ctx: CommandRuntimeContext,
  subject: string,
  scope: ProposalScope,
): Promise<void> {
  const rbac = tryResolve<RbacService>(ctx.container, 'rbacService')
  const granted = !!rbac && (await rbac.userHasAllFeatures(subject, [PROPOSAL_AUTHOR_FEATURE], scope))
  if (!granted) throw forbidden(`[internal] Missing required feature "${PROPOSAL_AUTHOR_FEATURE}"`)
}

/**
 * The author is the authenticated principal, never an input field (R16). `added_by_actor_id`
 * is a uuid column, so an API key writes the user it acts for, else its key id (D-CA8-4).
 */
function resolveAuthorActorId(auth: NonNullable<CommandRuntimeContext['auth']>): string | null {
  if (auth.isApiKey) return auth.userId ?? auth.keyId ?? null
  return auth.sub
}

function resolveAuthorScope(ctx: CommandRuntimeContext): ProposalScope {
  const tenantId = ctx.auth?.tenantId ?? null
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  if (!tenantId || !organizationId) {
    throw badRequest('[internal] Tenant and organization scope are required to author a proposal')
  }
  return { tenantId, organizationId }
}

function parseOrBadRequest<T>(result: { success: true; data: T } | { success: false }, message: string): T {
  if (!result.success) throw badRequest(message)
  return result.data
}

function proposalEmpty(rejectedLines: CartProposalRejectedLine[]): CrudHttpError {
  return new CrudHttpError(422, { error: '[internal] proposal_empty', code: 'proposal_empty', rejectedLines })
}

type PreparedEntry = {
  index: number
  entry: CartProposalCreateLineInput
  product: CatalogProduct
  variant: CatalogProductVariant | null
  quantity: string
}

const createProposalCommand: CommandHandler<CartProposalCreateInput, CartProposalCreateResult> = {
  id: 'cart.proposal.create',
  isUndoable: false,
  async execute(input, ctx) {
    const auth = ctx.auth
    if (!auth?.sub) {
      throw forbidden(`[internal] cart.proposal.create requires an authenticated principal holding "${PROPOSAL_AUTHOR_FEATURE}"`)
    }
    const scope = resolveAuthorScope(ctx)
    await assertHoldsProposalAuthorFeature(ctx, auth.sub, scope)
    const authorActorType: CartLineActorType = 'rep'
    const authorActorId = resolveAuthorActorId(auth)
    if (!authorActorId) throw forbidden('[internal] cart.proposal.create could not attribute the author')

    const lines = parseOrBadRequest(cartProposalCreateLinesSchema.safeParse(input.lines), '[internal] cart.proposal.create lines are invalid')
    const ttlSeconds =
      parseOrBadRequest(cartProposalCreateTtlSecondsSchema.safeParse(input.ttlSeconds), '[internal] cart.proposal.create ttlSeconds is out of range')
      ?? CART_PROPOSAL_DEFAULT_TTL_SECONDS
    const buyerContext = input.buyerContext
    if (!buyerContext || typeof buyerContext !== 'object') {
      throw badRequest('[internal] cart.proposal.create requires a server-resolved buyerContext')
    }

    if (!cartProposalIdSchema.safeParse(input.targetCartId).success) throw notFound('[internal] target cart not found')
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const target = await findOneWithDecryption(
      em,
      Cart,
      { id: input.targetCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    if (!target) throw notFound('[internal] target cart not found')
    assertCartNotLocked(target)
    // Authoring is not buyer activity: an abandoned target stays abandoned (§7a.2).
    if (target.status !== 'active' && target.status !== 'abandoned') {
      throw new CrudHttpError(409, { error: '[internal] cart_not_active', code: 'cart_not_active', status: target.status })
    }

    if (target.channel === 'storefront' && buyerContext.assortmentScope === undefined) {
      throw new CrudHttpError(400, {
        error: '[internal] assortment_scope_required_for_storefront_channel',
        code: 'assortment_scope_required_for_storefront_channel',
      })
    }
    const assortmentScope = target.channel === 'storefront' ? buyerContext.assortmentScope ?? null : undefined

    const productIds = Array.from(new Set(lines.map((entry) => entry.productId)))
    const products = (await findWithDecryption(
      em,
      CatalogProduct,
      { id: { $in: productIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null, isActive: true },
      {},
      scope,
    )) as CatalogProduct[]
    const productsById = new Map(products.map((product) => [product.id, product]))

    const explicitVariantIds = Array.from(new Set(lines.map((entry) => entry.variantId).filter((id): id is string => !!id)))
    const explicitVariants = explicitVariantIds.length
      ? ((await findWithDecryption(
          em,
          CatalogProductVariant,
          { id: { $in: explicitVariantIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null, isActive: true },
          {},
          scope,
        )) as CatalogProductVariant[])
      : []
    const variantsById = new Map(explicitVariants.map((variant) => [variant.id, variant]))
    const variantToProduct = new Map<string, string>()
    for (const variant of explicitVariants) {
      const parentProductId = resolveVariantProductId(variant)
      if (parentProductId) variantToProduct.set(variant.id, parentProductId)
    }

    const variantlessProductIds = Array.from(
      new Set(lines.filter((entry) => !entry.variantId && productsById.has(entry.productId)).map((entry) => entry.productId)),
    )
    const activeVariantsByProductId = new Map<string, CatalogProductVariant[]>()
    if (variantlessProductIds.length > 0) {
      const candidateVariants = (await findWithDecryption(
        em,
        CatalogProductVariant,
        { product: { $in: variantlessProductIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null, isActive: true },
        {},
        scope,
      )) as CatalogProductVariant[]
      for (const candidate of candidateVariants) {
        const parentProductId = resolveVariantProductId(candidate)
        if (!parentProductId) continue
        const bucket = activeVariantsByProductId.get(parentProductId) ?? []
        bucket.push(candidate)
        activeVariantsByProductId.set(parentProductId, bucket)
      }
    }
    const soleVariantByProductId = new Map<string, CatalogProductVariant>()
    for (const [productId, bucket] of activeVariantsByProductId.entries()) {
      const product = productsById.get(productId)
      if (product && bucket.length === 1 && isSimpleNonConfigurableProduct(product)) {
        const soleVariant = bucket[0]
        soleVariantByProductId.set(productId, soleVariant)
        variantsById.set(soleVariant.id, soleVariant)
        variantToProduct.set(soleVariant.id, productId)
      }
    }

    const resolvedVariantIds = lines.map((entry) => entry.variantId || soleVariantByProductId.get(entry.productId)?.id || null)
    const visibility = await evaluateCartVisibility({
      lines: lines.map((entry, index) => ({ productId: entry.productId, variantId: resolvedVariantIds[index] })),
      scope: assortmentScope,
      tenantScope: scope,
      em,
      container: ctx.container,
    })

    const rejectedLines: CartProposalRejectedLine[] = []
    const reject = (entry: CartProposalCreateLineInput, reason: CartProposalRejectionReason) => {
      rejectedLines.push({ productId: entry.productId, variantId: entry.variantId ?? null, reason })
    }
    let visibilityRejectedCount = 0
    const prepared: PreparedEntry[] = []
    lines.forEach((entry, index) => {
      const numericQuantity = Number(entry.quantity)
      if (!Number.isFinite(numericQuantity) || numericQuantity <= 0) return reject(entry, 'product_unavailable')
      const product = productsById.get(entry.productId)
      if (!product) return reject(entry, 'product_unavailable')
      const variantId = resolvedVariantIds[index]
      const variant = variantId ? variantsById.get(variantId) ?? null : null
      if (variantId && (!variant || variantToProduct.get(variantId) !== entry.productId)) return reject(entry, 'product_unavailable')
      if (!isVisible(visibility.get(cartVisibilityKey({ productId: entry.productId, variantId })) ?? 'unavailable')) {
        visibilityRejectedCount += 1
        return reject(entry, 'product_unavailable')
      }
      if (!variantId && (activeVariantsByProductId.get(entry.productId)?.length ?? 0) > 0) return reject(entry, 'variant_required')
      prepared.push({ index, entry, product, variant, quantity: assertCartQuantity(entry.quantity) })
    })

    const emitVisibilityRejections = () => emitVisibilityRejectedEvent(target, visibilityRejectedCount, 'proposal_create')
    if (prepared.length === 0) {
      await emitVisibilityRejections()
      throw proposalEmpty(rejectedLines)
    }

    const now = new Date()
    const currencyDecimalPlaces = await resolveCartCurrencyDecimalPlaces(ctx.container, target)
    const amountDecimalPlaces = resolveAmountDecimalPlaces(currencyDecimalPlaces)
    const { tokenHash } = generateCartToken()
    const proposalCart = em.create(Cart, {
      id: randomUUID(),
      organizationId: target.organizationId,
      tenantId: target.tenantId,
      tokenHash,
      storeId: target.storeId ?? null,
      channel: target.channel,
      kind: 'proposal' as const,
      proposedToCartId: target.id,
      salesChannelId: target.salesChannelId ?? null,
      status: 'active' as const,
      currencyCode: target.currencyCode,
      locale: target.locale,
      customerId: buyerContext.customerId ?? null,
      customerIds: [...(buyerContext.customerIds ?? [])],
      customerUserId: target.customerUserId ?? null,
      customerGroupIds: [...(buyerContext.customerGroupIds ?? [])],
      priceKindId: buyerContext.priceKindId ?? null,
      taxMode: buyerContext.taxMode ?? target.taxMode,
      email: null,
      note: null,
      assortmentScopeHash: null,
      promotionEffects: null,
      metadata: null,
      buyerDigest: buyerContext.buyerDigest,
      totals: { ...EMPTY_CART_TOTALS },
      totalsComputedAt: now,
      requiresApproval: false,
      approvalId: null,
      lastActivityAt: now,
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
    })

    const variantIds = Array.from(new Set(prepared.map((item) => item.variant?.id).filter((id): id is string => !!id)))
    const pricedProductIds = Array.from(new Set(prepared.map((item) => item.product.id)))
    const priceRows = await fetchPriceRowsBatch(em, scope, buildCartPricingRowFilterContext(proposalCart), pricedProductIds, variantIds)
    const rowsByProduct = groupRowsByProduct(priceRows, variantToProduct)
    const policyResolver = tryResolvePolicyResolutionService(ctx.container)
    const policies = policyResolver
      ? await policyResolver.resolveMany(
          em,
          prepared.map((item) => ({
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            storeId: proposalCart.storeId ?? null,
            productId: item.product.id,
            variantId: item.variant?.id ?? null,
          })),
        )
      : prepared.map(() => null)

    const linesByKey = new Map<string, { line: CartLine; rules: QuantityRules }>()
    const cappedEntries: Array<{ productId: string; variantId: string | null }> = []
    const newLines: CartLine[] = []
    for (let position = 0; position < prepared.length; position += 1) {
      const { entry, product, variant, quantity } = prepared[position]
      const variantId = variant?.id ?? null
      const rules = deriveQuantityRules(policies[position] ?? null, product)
      const key = buildMergeKey(product.id, variantId, entry.configuration ?? null)
      const existing = linesByKey.get(key)
      const check = checkQuantityRule(rules, Number(quantity))
      if (check.status === 'rejected') {
        reject(entry, 'product_unavailable')
        continue
      }
      let clamped = check.status === 'accepted_clamped'
      const entryQuantity = clamped ? check.quantity : quantity
      let acceptedQuantity = check.quantity
      let storedQuantity = toWritableCartQuantity(entryQuantity)
      if (existing) {
        const summedQuantity = addCartQuantities(existing.line.quantity, entryQuantity)
        const sumCheck = checkQuantityRule(rules, Number(summedQuantity))
        if (sumCheck.status === 'rejected') {
          reject(entry, 'product_unavailable')
          continue
        }
        if (sumCheck.status === 'accepted_clamped') clamped = true
        acceptedQuantity = sumCheck.quantity
        storedQuantity = toWritableCartQuantity(sumCheck.status === 'accepted_clamped' ? sumCheck.quantity : summedQuantity)
      }
      const rows = filterRowsForVariant(rowsByProduct.get(product.id) ?? [], variantId)
      const resolved = await resolveLinePricing(em, ctx.container, proposalCart, rows, acceptedQuantity, now, currencyDecimalPlaces)
      if (!resolved.priceRow) {
        reject(entry, 'product_unavailable')
        continue
      }
      const fields = resolveSnapshotFields(product, variant, entry.configuration ?? null, null)
      const line = existing?.line ?? em.create(CartLine, {
        organizationId: proposalCart.organizationId,
        tenantId: proposalCart.tenantId,
        cartId: proposalCart.id,
        lineNumber: newLines.length + 1,
        productId: fields.productId,
        variantId: fields.variantId,
        sku: fields.sku,
        name: fields.name,
        optionValues: fields.optionValues,
        quantity: storedQuantity,
        origin: 'customer' as const,
        promotionId: null,
        discountTotalNet: null,
        flagState: null,
        configuration: fields.configuration,
        addedByActorType: authorActorType,
        addedByActorId: authorActorId,
        metadata: fields.metadata,
        pricedAt: now,
        lineTotals: {},
      })
      line.quantity = storedQuantity
      applyPriceSnapshot(line, resolved, now)
      line.lineTotals = await computeLineTotals(ctx.container, proposalCart, {
        productId: fields.productId,
        variantId: fields.variantId,
        name: fields.name,
        quantity: acceptedQuantity,
        unitPriceNet: resolved.amountNet,
        unitPriceGross: resolved.amountGross,
        unitPriceNetExact: resolved.amountNetExact,
        unitPriceGrossExact: resolved.amountGrossExact,
        priceBasis: resolveResolvedLinePriceBasis(resolved, proposalCart.taxMode),
        amountDecimalPlaces,
        taxRate: resolved.taxRatePercent,
        configuration: fields.configuration,
      })
      if (!existing) {
        linesByKey.set(key, { line, rules })
        newLines.push(line)
      }
      if (clamped) cappedEntries.push({ productId: entry.productId, variantId: entry.variantId ?? null })
    }
    if (newLines.length === 0) {
      await emitVisibilityRejections()
      throw proposalEmpty(rejectedLines)
    }

    const createdGiftLines: CartLine[] = []
    const removedGiftLines: CartLine[] = []
    const promotionWarnings: CartPromotionWarning[] = []
    await withAtomicFlush(
      em,
      [
        async () => {
          em.persist(proposalCart)
          for (const line of newLines) em.persist(line)
        },
        ...buildCartPromotionsAndTotalsPhases({
          em,
          container: ctx.container,
          cart: proposalCart,
          scope,
          assortmentScope,
          now,
          createdGiftLines,
          removedGiftLines,
          promotionWarnings,
          currencyDecimalPlaces,
        }),
      ],
      { transaction: true, label: 'cart.proposal.create' },
    )
    await emitVisibilityRejections()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: proposalCart,
      identifiers: getEntityIdentifiers(proposalCart),
      events: cartCrudEvents,
      indexer: cartCrudIndexer,
    })
    for (const line of newLines) {
      await emitCrudSideEffects({ dataEngine, action: 'created', entity: line, identifiers: getEntityIdentifiers(line), indexer: cartLineCrudIndexer })
      await emitCartEvent('cart.line.added', { id: line.id, cartId: line.cartId, organizationId: line.organizationId, tenantId: line.tenantId })
    }
    await emitCartPromotionsAndTotalsSideEffects(dataEngine, proposalCart, { createdGiftLines, removedGiftLines, promotionWarnings })
    await emitCartEvent(
      'cart.proposal.created',
      {
        proposalCartId: proposalCart.id,
        targetCartId: target.id,
        tenantId: proposalCart.tenantId,
        organizationId: proposalCart.organizationId,
        authoredByActorType: authorActorType,
        authoredByActorId: authorActorId,
        lineCount: newLines.length,
      },
      { persistent: true, ...organizationEventScope(proposalCart) },
    )

    const warnings: CartProposalCreateWarning[] = [
      ...rejectedLines.map((line) => ({ code: line.reason, productId: line.productId, variantId: line.variantId })),
      ...cappedEntries.map((capped) => ({ code: 'quantity_capped' as const, ...capped })),
    ]
    return {
      proposalCartId: proposalCart.id,
      tenantId: proposalCart.tenantId,
      organizationId: proposalCart.organizationId,
      lines: [...newLines, ...createdGiftLines].map(toCartLineSnapshot),
      totals: proposalCart.totals,
      ...(warnings.length > 0 ? { warnings } : {}),
      rejectedLines,
      expiresAt: proposalCart.expiresAt.toISOString(),
    }
  },
  buildLog: async ({ result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('cart.audit.proposal.create', 'Author proposal cart'),
      resourceKind: 'cart.cart',
      resourceId: result.proposalCartId,
      tenantId: result.tenantId,
      organizationId: result.organizationId,
    }
  },
}

/**
 * The author of a proposal is read from its lines (§4.1, §11): the author of the
 * lowest-numbered live customer line. Promotion gift lines never count.
 */
export async function resolveProposalAuthor(
  em: EntityManager,
  scope: ProposalScope,
  proposalCartId: string,
): Promise<CartProposalAuthor> {
  const customerLines = (await findWithDecryption(
    em,
    CartLine,
    { cartId: proposalCartId, origin: 'customer' as const, deletedAt: null, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { orderBy: { lineNumber: 'ASC' } },
    scope,
  )) as CartLine[]
  const first = customerLines[0] ?? null
  return {
    actorType: first?.addedByActorType ?? null,
    actorId: first?.addedByActorId ?? null,
    lineCount: customerLines.length,
  }
}

function resolveTrustedSystemTenantId(ctx: CommandRuntimeContext): string | null {
  return ctx.tenantId ?? ctx.organizationScope?.tenantId ?? null
}

async function assertMayRejectAsAuthor(ctx: CommandRuntimeContext, scope: ProposalScope): Promise<void> {
  if (ctx.systemActor === true) {
    if (resolveTrustedSystemTenantId(ctx) !== scope.tenantId) {
      throw forbidden('[internal] cart.proposal.reject system context does not match the proposal tenant')
    }
    return
  }
  const auth = ctx.auth
  if (!auth?.sub) {
    throw forbidden(`[internal] An author-side cart.proposal.reject requires a principal holding "${PROPOSAL_AUTHOR_FEATURE}" or a trusted system context`)
  }
  if (auth.tenantId !== scope.tenantId) throw forbidden('[internal] cart.proposal.reject principal does not match the proposal tenant')
  await assertHoldsProposalAuthorFeature(ctx, auth.sub, scope)
}

async function releaseProposalCodes(ctx: CommandRuntimeContext, em: EntityManager, proposal: Cart): Promise<void> {
  try {
    const codeService = tryResolve<CartCodeServiceLike>(ctx.container, 'promotionCodeService')
    if (!codeService) return
    await releaseCartCodeReservations(em, codeService, proposal, 'cart.proposal.reject')
  } catch (error) {
    logger.warn('cart.proposal.reject could not release the proposal code reservations', { cartId: proposal.id, err: error })
    reportTelemetryError(error, { module: 'cart', code: 'cart.code_reservation_release_failed' })
  }
}

const rejectProposalCommand: CommandHandler<CartProposalRejectInput, CartProposalRejectResult> = {
  id: 'cart.proposal.reject',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: ProposalScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    if (input.rejectedBy !== 'buyer' && input.rejectedBy !== 'author') {
      throw badRequest('[internal] cart.proposal.reject rejectedBy must be "buyer" or "author"')
    }
    if (input.rejectedBy === 'author') await assertMayRejectAsAuthor(ctx, scope)

    for (const id of [input.proposalCartId, scope.tenantId, scope.organizationId]) {
      if (!cartProposalIdSchema.safeParse(id).success) throw notFound('[internal] proposal cart not found')
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const proposal = await findOneWithDecryption(
      em,
      Cart,
      { id: input.proposalCartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'proposal' as const },
      {},
      scope,
    )
    if (!proposal) throw notFound('[internal] proposal cart not found')
    if (proposal.status !== 'active') {
      return { proposalCartId: proposal.id, status: proposal.status, alreadyResolved: true }
    }

    let won = false
    await withCartLineMutationLock(
      em,
      proposal.id,
      [
        async () => {
          const now = new Date()
          const affected = await em.nativeUpdate(
            Cart,
            { id: proposal.id, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'proposal', status: 'active' },
            { status: 'abandoned', resolvedAt: now, updatedAt: now },
          )
          await em.refresh(proposal)
          won = affected > 0
        },
      ],
      'cart.proposal.reject',
    )
    if (!won) return { proposalCartId: proposal.id, status: proposal.status, alreadyResolved: true }

    await releaseProposalCodes(ctx, em, proposal)
    const author = await resolveProposalAuthor(em, scope, proposal.id)

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: proposal,
      identifiers: getEntityIdentifiers(proposal),
      events: cartCrudEvents,
      indexer: cartCrudIndexer,
    })
    await emitCartEvent(
      'cart.proposal.rejected',
      {
        proposalCartId: proposal.id,
        targetCartId: proposal.proposedToCartId ?? null,
        tenantId: proposal.tenantId,
        organizationId: proposal.organizationId,
        authoredByActorType: author.actorType,
        authoredByActorId: author.actorId,
        lineCount: author.lineCount,
        rejectedBy: input.rejectedBy,
      },
      { persistent: true, ...organizationEventScope(proposal) },
    )

    return { proposalCartId: proposal.id, status: 'abandoned', alreadyResolved: false }
  },
  buildLog: async ({ result, input }) => {
    if (result.alreadyResolved) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('cart.audit.proposal.reject', 'Reject proposal cart'),
      resourceKind: 'cart.cart',
      resourceId: result.proposalCartId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      payload: { rejectedBy: input.rejectedBy },
    }
  },
}

registerCommand(createProposalCommand)
registerCommand(rejectProposalCommand)

export { createProposalCommand, rejectProposalCommand }
