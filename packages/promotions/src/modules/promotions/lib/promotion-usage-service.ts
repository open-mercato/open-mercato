import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import {
  absDecimal,
  addDecimals,
  compareDecimals,
  padDecimalPlaces,
  sumDecimals,
  type DecimalInput,
} from '@open-mercato/shared/lib/decimal'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Promotion, PromotionUsage } from '../data/entities'
import { emitPromotionsEvent } from '../events'
import { runOrDefer, type PostCommitEffects } from './post-commit-effects'
import type { AppliedPromotion, RegisterUsageInput, ResolvedEffect, RevertUsageInput } from './types'

// SPEC-055 §Promotion Usage Lifecycle / §A.2a (Release 4 PLAN.md Step 6.3). This file is
// `promotions`' own `lib/promotion-usage-service.ts` named by the spec's own method table
// (`promotionUsageService` DI token, §Release 4 Contract Freeze) — `commands/usage.ts`'s
// two registered commands (`promotions.usage.register`/`.usage.revert`) wrap it, same
// split as `commands/codes.ts` around `lib/code-service.ts` (Step 6.2).
//
// Row-lock correction (rev — C6/D-R4-12, replacing the serializable-isolation claim):
// `withAtomicFlush` joins an ambient transaction and ignores `isolationLevel`, and
// `checkout` is expected to call `registerUsage` inside its own order transaction. The row
// lock on the `Promotion` row — not a transaction isolation level — is what makes the
// budget re-read-then-write correct whether the call is top-level or nested, and needs no
// `40001` retry loop. Same precedent as `lib/code-service.ts`'s `useCode` locking `Code`/
// `GeneratedCode`.

export type PromotionsUsageScope = { tenantId: string; organizationId: string }

const usageLogger = createLogger('promotions').child({ component: 'usage' })

// Exact decimal-string money math. Budget amounts keep at least two decimals (the
// historical `numeric(16,2)` format) and never lose digits a currency carries beyond that.
const MONEY_FRACTION_DIGITS = 2

function formatMoney(value: DecimalInput): string {
  return padDecimalPlaces(value, MONEY_FRACTION_DIGITS)
}

function addDecimalStrings(a: string, b: string): string {
  return formatMoney(addDecimals(a, b))
}

function exceedsLimit(total: string, limit: string): boolean {
  return compareDecimals(total, limit) > 0
}

// §Data Models rev — budget-accounting rule: "Sum of |amountNet| across every
// ResolvedEffect for this promotion on this order that carries an amount. ADD_FREE_ITEM
// effects carry no amount and never contribute to this sum." Every other Release-4
// effect variant (`LINE_DISCOUNT`/`CART_DISCOUNT`/`DELIVERY_DISCOUNT`) carries `amountNet`.
function computeTotalDiscountAmount(effects: ResolvedEffect[]): string {
  const amounts = effects.flatMap((effect) => (effect.type === 'ADD_FREE_ITEM' ? [] : [absDecimal(effect.amountNet)]))
  return formatMoney(sumDecimals(amounts))
}

async function emitRegisteredEvent(promotionId: string, orderId: string, scope: PromotionsUsageScope): Promise<void> {
  try {
    await emitPromotionsEvent(
      'promotions.usage.registered',
      { promotionId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { persistent: true, ...organizationEventScope(scope) },
    )
  } catch (err) {
    usageLogger.warn('[internal] promotions.usage.registered emit failed', { promotionId, orderId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'promotions',
      code: 'promotions.usage_registered_emit_failed',
      attributes: { promotionId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
  }
}

/**
 * `origin` tells consumers which path refused the budget: `register` (the first `registerUsage`
 * call, whose caller compensates synchronously) or `reinstate` (a revived order whose usage could
 * not be counted again). A consumer treats a missing `origin` as `register` (SPEC-055).
 */
export type BudgetExhaustedOrigin = 'register' | 'reinstate'

async function emitBudgetExhaustedEvent(
  promotionId: string,
  orderId: string,
  scope: PromotionsUsageScope,
  origin: BudgetExhaustedOrigin,
): Promise<void> {
  try {
    await emitPromotionsEvent(
      'promotions.promotion.budget_exhausted',
      { promotionId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId, origin },
      { persistent: true, ...organizationEventScope(scope) },
    )
  } catch (err) {
    usageLogger.warn('[internal] promotions.promotion.budget_exhausted emit failed', { promotionId, orderId, err })
    getTelemetryRuntime()?.reportError(err, {
      module: 'promotions',
      code: 'promotions.budget_exhausted_emit_failed',
      attributes: { promotionId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
  }
}

async function emitRevertedEvent(promotionId: string, orderId: string, scope: PromotionsUsageScope): Promise<void> {
  try {
    await emitPromotionsEvent(
      'promotions.usage.reverted',
      { promotionId, orderId, tenantId: scope.tenantId, organizationId: scope.organizationId },
      { persistent: true, ...organizationEventScope(scope) },
    )
  } catch (err) {
    usageLogger.warn('[internal] promotions.usage.reverted emit failed', { promotionId, orderId, err })
  }
}

export class PromotionUsageService {
  /**
   * §Promotion Usage Lifecycle `getBudgetConsumed(promotionId, organizationId, tenantId,
   * currency)`: `SUM(total_discount_amount) WHERE reverted_at IS NULL AND currency = ?`.
   * Deliberately `em.find` + in-process sum rather than `services/promotion-cache.ts`'s
   * raw-SQL `sumPromotionUsage` — that one backs the CACHED, intentionally-stale
   * optimistic pre-check (`totalDiscountGranted`); this one is the AUTHORITATIVE re-read
   * `registerUsage` runs under the promotion row lock and must never go through the
   * cache. Exposed as its own public method per the spec's own method table — any
   * in-process caller may use it directly, not only `registerUsage`.
   */
  async getBudgetConsumed(
    em: EntityManager,
    promotionId: string,
    organizationId: string,
    tenantId: string,
    currency: string,
  ): Promise<string> {
    const rows = await em.find(PromotionUsage, {
      promotionId,
      organizationId,
      tenantId,
      currency,
      revertedAt: null,
    })
    return formatMoney(sumDecimals(rows.map((row) => row.totalDiscountAmount)))
  }

  /**
   * Processes the WHOLE `input.appliedPromotions` array, one promotion at a time — each
   * with its own row lock, its own budget re-read, its own `PromotionUsage` write.
   * Never throws for a budget block: the "207 Multi-Status, partial success" semantic
   * PLAN.md's Step 6.3 names is a future HTTP route's job (Step 6.7) to translate; at this
   * DI-service layer a budget block is reported back in `budgetExceeded`, nothing more.
   */
  async registerUsage(
    em: EntityManager,
    input: RegisterUsageInput,
    scope: PromotionsUsageScope,
  ): Promise<{ ok: true; budgetExceeded: string[] }> {
    const budgetExceeded: string[] = []
    for (const applied of input.appliedPromotions) {
      const exceeded = await this.registerUsageForPromotion(em, input, applied, scope)
      if (exceeded) budgetExceeded.push(applied.promotionId)
    }
    return { ok: true, budgetExceeded }
  }

  private async registerUsageForPromotion(
    em: EntityManager,
    input: RegisterUsageInput,
    applied: AppliedPromotion,
    scope: PromotionsUsageScope,
  ): Promise<boolean> {
    // Idempotent upsert, keyed (promotion_id, order_id, tenant_id) per §Promotion Usage
    // Lifecycle — the unique constraint has no `reverted_at` component (§Data Models: a
    // ledger row must outlive the promotion it audited and is never re-created), so a
    // prior row — reverted or not — means this exact pair is already done.
    const existing = await em.findOne(PromotionUsage, {
      promotionId: applied.promotionId,
      orderId: input.orderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
    })
    if (existing) return false

    const totalDiscountAmount = computeTotalDiscountAmount(applied.effects)
    let blocked = false

    try {
      await withAtomicFlush(
        em,
        [
          async () => {
            // Lock the promotion row inside the (possibly ambient) transaction — this,
            // not an isolation level, is what makes the re-read-then-write correct under
            // real concurrency (§Promotion Usage Lifecycle's row-lock correction).
            const promotion = await em.findOne(
              Promotion,
              { id: applied.promotionId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
              { lockMode: LockMode.PESSIMISTIC_WRITE },
            )
            // No matching promotion row (e.g. deleted between `evaluate()` and
            // `registerUsage`): nothing to lock or enforce a budget against. The caller
            // already resolved the discount via `evaluate()` — write the ledger row
            // anyway rather than lose the compliance record over a since-deleted parent.
            if (!promotion) return
            if (promotion.maxBudget == null || !promotion.budgetCurrency) return
            // The sum re-read is only ever comparable in the promotion's own
            // `budgetCurrency` (§Promotion Usage Lifecycle: "re-read SUM(...) WHERE ...
            // currency = budget_currency"). When the order's currency differs, there is
            // no FX conversion in this module to make the two comparable — documented
            // judgment call: skip budget enforcement for this registration rather than
            // either wrongly blocking or wrongly summing across currencies.
            if (input.currency !== promotion.budgetCurrency) return
            const consumed = await this.getBudgetConsumed(em, applied.promotionId, scope.organizationId, scope.tenantId, promotion.budgetCurrency)
            const projected = addDecimalStrings(consumed, totalDiscountAmount)
            if (exceedsLimit(projected, promotion.maxBudget)) blocked = true
          },
          () => {
            if (blocked) return
            const usage = em.create(PromotionUsage, {
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              promotionId: applied.promotionId,
              orderId: input.orderId,
              orderType: input.orderType,
              customerId: input.customerId,
              currency: input.currency,
              totalDiscountAmount,
              effectsSnapshot: applied.effects,
            })
            em.persist(usage)
          },
        ],
        { transaction: true, label: 'promotions.usage.register' },
      )
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      // Raced with another concurrent `registerUsage` for the exact same (promotion,
      // order) pair — the unique constraint caught it. Same idempotent-no-op treatment as
      // the pre-check above, not an error surfaced to the caller.
      return false
    }

    if (blocked) {
      await emitBudgetExhaustedEvent(applied.promotionId, input.orderId, scope, 'register')
      return true
    }

    await emitRegisteredEvent(applied.promotionId, input.orderId, scope)
    return false
  }

  /**
   * Sets `reverted_at` on every matching `PromotionUsage` row for this order — never
   * deletes rows (audit immutability, §Data Models). Emits one `promotions.usage.reverted`
   * per DISTINCT promotion affected, not once for the whole order and not once per row —
   * the cache-invalidation subscriber (`handlePromotionUsageCounterCacheInvalidation`)
   * evicts one promotion's counter per call, so an order that used N promotions needs N
   * invalidations, while two rows for the SAME promotion (defensive — the unique
   * constraint should prevent this) would only need one.
   *
   * Each matching row is re-read under `PESSIMISTIC_WRITE` (ascending id) and must still be
   * unreverted, so two concurrent reversals of one order revert, count and emit each row once
   * and never overwrite the first `reverted_at`.
   *
   * A caller running this inside its own transaction passes `options.postCommit` so the
   * `promotions.usage.reverted` emits run only after that transaction commits (SPEC-055
   * §Order Lifecycle Usage Subscribers, "Post-commit effects").
   */
  async revertUsage(
    em: EntityManager,
    input: RevertUsageInput,
    scope: PromotionsUsageScope,
    options: { postCommit?: PostCommitEffects } = {},
  ): Promise<{ ok: true; revertedCount: number }> {
    const lockedRows: PromotionUsage[] = []
    await withAtomicFlush(
      em,
      [
        async () => {
          lockedRows.push(
            ...(await em.find(
              PromotionUsage,
              { orderId: input.orderId, organizationId: scope.organizationId, tenantId: scope.tenantId, revertedAt: null },
              { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
            )),
          )
        },
        () => {
          const now = new Date()
          for (const row of lockedRows) row.revertedAt = now
        },
      ],
      { transaction: true, label: 'promotions.usage.revert' },
    )
    if (lockedRows.length === 0) return { ok: true, revertedCount: 0 }

    const distinctPromotionIds = Array.from(new Set(lockedRows.map((row) => row.promotionId)))
    for (const promotionId of distinctPromotionIds) {
      await runOrDefer(options.postCommit, () => emitRevertedEvent(promotionId, input.orderId, scope))
    }

    return { ok: true, revertedCount: lockedRows.length }
  }

  /**
   * The inverse of `revertUsage` for a revived order (SPEC-055 §Promotion Usage Lifecycle):
   * clears `revertedAt` on this order's reverted rows. It locks the rows' `Promotion`s first, then
   * re-reads the rows under `PESSIMISTIC_WRITE` with `revertedAt` still set, each in one query
   * ordered by id; a row another caller reinstated meanwhile is skipped, not refused. Under those
   * locks the consumed budget is re-read in `budget_currency`: a row that would push it past
   * `max_budget` stays reverted, counts in `blockedCount` and emits `budget_exhausted` with
   * `origin: 'reinstate'`. A row with no parent promotion, no budget or another currency is
   * reinstated without a budget check, as in `registerUsage`. Neither the per-customer limit nor
   * an admin deactivation is re-checked.
   */
  async reinstateUsage(
    em: EntityManager,
    input: RevertUsageInput,
    scope: PromotionsUsageScope,
    options: { postCommit?: PostCommitEffects } = {},
  ): Promise<{ ok: true; reinstatedCount: number; blockedCount: number }> {
    const candidates = await findWithDecryption(em, PromotionUsage, {
      orderId: input.orderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      revertedAt: { $ne: null },
    }, undefined, scope)
    if (candidates.length === 0) return { ok: true, reinstatedCount: 0, blockedCount: 0 }

    const promotionIds = Array.from(new Set(candidates.map((row) => row.promotionId)))
    const accepted: PromotionUsage[] = []
    const refusedPromotionIds: string[] = []

    await withAtomicFlush(
      em,
      [
        async () => {
          const promotions = await findWithDecryption(
            em,
            Promotion,
            { id: { $in: promotionIds }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
            { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' } },
            scope,
          )
          const promotionsById = new Map(promotions.map((promotion) => [promotion.id, promotion]))
          const rows = await findWithDecryption(
            em,
            PromotionUsage,
            {
              id: { $in: candidates.map((row) => row.id) },
              organizationId: scope.organizationId,
              tenantId: scope.tenantId,
              revertedAt: { $ne: null },
            },
            { lockMode: LockMode.PESSIMISTIC_WRITE, orderBy: { id: 'ASC' }, refresh: true },
            scope,
          )
          for (const row of rows) {
            const promotion = promotionsById.get(row.promotionId)
            if (promotion && promotion.maxBudget != null && promotion.budgetCurrency && row.currency === promotion.budgetCurrency) {
              const consumed = await this.getBudgetConsumed(em, row.promotionId, scope.organizationId, scope.tenantId, promotion.budgetCurrency)
              if (exceedsLimit(addDecimalStrings(consumed, row.totalDiscountAmount), promotion.maxBudget)) {
                refusedPromotionIds.push(row.promotionId)
                continue
              }
            }
            accepted.push(row)
          }
        },
        () => {
          for (const row of accepted) row.revertedAt = null
        },
      ],
      { transaction: true, label: 'promotions.usage.reinstate' },
    )

    for (const promotionId of refusedPromotionIds) {
      usageLogger.warn('[internal] promotions usage reinstatement refused: the promotion budget is exhausted', {
        orderId: input.orderId,
        promotionId,
      })
      await runOrDefer(options.postCommit, () => emitBudgetExhaustedEvent(promotionId, input.orderId, scope, 'reinstate'))
    }
    const reinstatedPromotionIds = Array.from(new Set(accepted.map((row) => row.promotionId)))
    for (const promotionId of reinstatedPromotionIds) {
      await runOrDefer(options.postCommit, () => emitRegisteredEvent(promotionId, input.orderId, scope))
    }

    return { ok: true, reinstatedCount: accepted.length, blockedCount: refusedPromotionIds.length }
  }
}
