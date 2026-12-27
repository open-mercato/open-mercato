import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createMoney } from '@open-mercato/shared/lib/money/money'
import { resolveCurrency } from '@open-mercato/shared/lib/money/currency'
import { serializeMoney } from '@open-mercato/shared/lib/money/serialization'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import { Cart } from '../data/entities'
import {
  approvalCovers,
  approvalForCart,
  approvalQualifies,
  computeGoodsGrossExact,
  isApprovalServiceError,
  resolveCartRequiresApproval,
  tryResolveCustomerPurchaseApprovalService,
  tryResolveTransactionBoundApprovalService,
} from '../lib/approvalGate'
import type { CartApprovalRequester, CartApprovalService } from '../lib/approvalGate'
import { recordBasketMutationActivity } from '../lib/cartActivity'
import { assertCartBuyerIdentity } from '../lib/customerSession'
import { isCartLineMutationLockTimeoutError, withCartLineMutationLock } from '../lib/lineMutationLock'
import { assertCartActiveUnderLock, assertCartNotLocked } from '../lib/lockGuard'
import type { ResolvedCartRouteContext } from '../lib/routeContext'
import { emitCartEvent } from '../events'
import { toCartSummary } from './cart'
import type { CartSummary } from './cart'

type CartApprovalScope = { tenantId: string; organizationId: string }

const CART_ENTITY_ID = E.cart.cart
const cartCrudIndexer: CrudIndexerConfig<Cart> = { entityType: CART_ENTITY_ID }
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

export const CART_APPROVAL_REQUEST_COMMAND_ID = 'cart.approval.request'
const CART_REQUESTED_APPROVAL_WITHDRAW_FAILED = 'cart.requested_approval_withdraw_failed'

export type CartRequestApprovalInput = {
  cartId: string
  tenantId: string
  organizationId: string
  routeContext?: ResolvedCartRouteContext
}

export type CartRequestApprovalResult = {
  cart: CartSummary
  approvalId: string
  created: boolean
}

type RequestDecision =
  | { kind: 'existing'; approvalId: string }
  | { kind: 'request'; requester: CartApprovalRequester; staleApprovalId: string | null; goodsGrossExact: string }

function approvalServiceUnavailable(): CrudHttpError {
  return new CrudHttpError(503, {
    error: '[internal] approval_service_unavailable',
    code: 'approval_service_unavailable',
  })
}

function identifiedBuyerRequired(): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] approval_requires_identified_buyer',
    code: 'approval_requires_identified_buyer',
  })
}

function approvalNotRequired(): CrudHttpError {
  return new CrudHttpError(409, { error: '[internal] approval_not_required', code: 'approval_not_required' })
}

function companyBuyerRequired(): CrudHttpError {
  return new CrudHttpError(409, {
    error: '[internal] approval_requires_company_buyer',
    code: 'approval_requires_company_buyer',
  })
}

/**
 * §9a.4 step 1, run under the cart lock on a re-read cart: the identity binding, `423` for a
 * locked cart, the reactivation of an abandoned basket, `409 cart_not_active` otherwise, then an
 * identified buyer.
 */
async function assertRequestableUnderLock(
  em: EntityManager,
  cart: Cart,
  routeContext: ResolvedCartRouteContext | undefined,
): Promise<string> {
  if (routeContext) assertCartBuyerIdentity(cart.customerUserId, routeContext.customerUserId)
  assertCartNotLocked(cart)
  await recordBasketMutationActivity(em, cart)
  assertCartActiveUnderLock(cart)
  if (!cart.customerUserId) throw identifiedBuyerRequired()
  return cart.customerUserId
}

async function withdrawAsRequester(
  service: CartApprovalService,
  scope: CartApprovalScope,
  approvalId: string,
  requester: CartApprovalRequester,
): Promise<void> {
  try {
    await service.withdrawApproval({ scope, approvalId, actor: requester })
  } catch (error) {
    if (isApprovalServiceError(error, 'approval_not_pending') || isApprovalServiceError(error, 'approval_not_found')) return
    throw error
  }
}

/**
 * `cart.approval.request` (§9a.4, D-CA7-1): two locked steps with the `customer_groups` calls
 * between them. Under the cart lock only the transaction-bound factory reads; the request-root
 * service, which publishes its own events, runs with the lock released (#8414). Idempotent while
 * a covering approval is pending. Not undoable (§3.1a).
 */
const requestApprovalCommand: CommandHandler<CartRequestApprovalInput, CartRequestApprovalResult> = {
  id: 'cart.approval.request',
  isUndoable: false,
  async execute(input, ctx) {
    const scope: CartApprovalScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    const approvalService = tryResolveCustomerPurchaseApprovalService(ctx.container)
    if (!approvalService) throw approvalServiceUnavailable()

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const cart = await findOneWithDecryption(
      em,
      Cart,
      { id: input.cartId, tenantId: scope.tenantId, organizationId: scope.organizationId, kind: 'basket' as const },
      {},
      scope,
    )
    if (!cart) throw notFound('[internal] cart not found')
    const currency = await resolveCurrency(ctx.container, {
      code: cart.currencyCode,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })

    let decision: RequestDecision | null = null
    await withCartLineMutationLock(
      em,
      cart.id,
      [
        async () => {
          decision = null
          await em.refresh(cart)
          const customerUserId = await assertRequestableUnderLock(em, cart, input.routeContext)
          const goodsGrossExact = computeGoodsGrossExact(cart.totals)
          const requiresApproval = await resolveCartRequiresApproval(ctx.container, cart, goodsGrossExact, { em })
          const reader = tryResolveTransactionBoundApprovalService(ctx.container, em)
          const current =
            cart.approvalId && reader
              ? approvalForCart(await reader.getApproval({ scope, approvalId: cart.approvalId }), cart.id)
              : null
          if (!requiresApproval || approvalQualifies({ approval: current, cartCurrencyCode: cart.currencyCode, goodsGrossExact })) {
            throw approvalNotRequired()
          }
          if (current?.status === 'pending' && approvalCovers(current, cart.currencyCode, goodsGrossExact)) {
            decision = { kind: 'existing', approvalId: current.id }
            return
          }
          decision = {
            kind: 'request',
            requester: { actorType: 'customer_user', actorId: customerUserId, customerEntityId: cart.customerId ?? '' },
            staleApprovalId: current?.status === 'pending' ? current.id : null,
            goodsGrossExact,
          }
        },
      ],
      CART_APPROVAL_REQUEST_COMMAND_ID,
    )

    const decided = decision as RequestDecision | null
    if (!decided) throw new Error('[internal] cart.approval.request finished its first step without a decision')
    if (decided.kind === 'existing') {
      return { cart: toCartSummary(cart), approvalId: decided.approvalId, created: false }
    }

    const { requester } = decided
    if (decided.staleApprovalId) await withdrawAsRequester(approvalService, scope, decided.staleApprovalId, requester)

    let requested: Awaited<ReturnType<CartApprovalService['requestApproval']>>
    try {
      requested = await approvalService.requestApproval({
        scope,
        buyer: { customerIds: cart.customerIds ?? [] },
        requestedBy: requester,
        subjectType: 'cart',
        subjectId: cart.id,
        amountGross: createMoney(decided.goodsGrossExact, currency),
      })
    } catch (error) {
      if (isApprovalServiceError(error, 'invalid_buyer')) throw companyBuyerRequired()
      throw error
    }
    const { approval, created } = requested

    try {
      await withCartLineMutationLock(
        em,
        cart.id,
        [
          async () => {
            await em.refresh(cart)
            assertCartBuyerIdentity(cart.customerUserId, requester.actorId)
            await assertRequestableUnderLock(em, cart, input.routeContext)
            cart.approvalId = approval.id
            cart.awaitingApprovalSince = new Date()
          },
          async () => {
            const reader = tryResolveTransactionBoundApprovalService(ctx.container, em)
            if (!reader) return
            const linked = await reader.getApproval({ scope, approvalId: approval.id })
            if (linked && linked.status !== 'pending') cart.awaitingApprovalSince = null
          },
        ],
        CART_APPROVAL_REQUEST_COMMAND_ID,
      )
    } catch (error) {
      if (created && (isCrudHttpError(error) || isCartLineMutationLockTimeoutError(error))) {
        await withdrawAsRequester(approvalService, scope, approval.id, requester).catch((withdrawError: unknown) => {
          reportTelemetryError(withdrawError, { module: 'cart', code: CART_REQUESTED_APPROVAL_WITHDRAW_FAILED })
        })
      }
      throw error
    }

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'updated',
      entity: cart,
      identifiers: { id: cart.id, organizationId: cart.organizationId, tenantId: cart.tenantId },
      events: cartCrudEvents,
      indexer: cartCrudIndexer,
    })

    if (created) {
      const amount = serializeMoney(approval.amountGross)
      await emitCartEvent(
        'cart.approval.requested',
        {
          cartId: cart.id,
          approvalId: approval.id,
          tenantId: cart.tenantId,
          organizationId: cart.organizationId,
          customerId: approval.customerId,
          customerUserId: requester.actorId,
          amountGross: amount.amount,
          currencyCode: amount.currencyCode,
        },
        organizationEventScope(cart),
      )
    }

    return { cart: toCartSummary(cart), approvalId: approval.id, created }
  },
}

registerCommand(requestApprovalCommand)

export { requestApprovalCommand }
