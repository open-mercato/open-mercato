import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingThread,
} from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import { resolveCartService } from '../lib/cartAccess'
import { resolveOrBuildRepParticipant } from '../lib/participants'
import { resolveEffectiveAssistedSellingSettings } from '../lib/settings'
import { ensureTenantScope, requireAssistedSellingFeatures } from './shared'

export const ASSISTED_SELLING_THREAD_OPEN_FEATURES = ['assisted_selling.threads.participate', 'cart.carts.view']

const OPEN_THREAD_UNIQUE_INDEX = 'assisted_selling_threads_open_buyer_cart_unique_idx'

export type AssistedSellingThreadOpenInput = {
  tenantId: string
  cartId: string
  message?: string
}

export type AssistedSellingThreadOpenResult = {
  threadId: string
  organizationId: string
  storeId: string
  buyerCartId: string
  customerId: string | null
  customerUserId: string | null
  status: string
  modeSnapshot: string
  liveProposalCount: number
  lastActivityAt: string
  createdAt: string
  updatedAt: string
  participantId: string
  messageId: string | null
}

export async function findOpenThreadByBuyerCart(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  buyerCartId: string,
): Promise<AssistedSellingThread | null> {
  return findOneWithDecryption(
    em,
    AssistedSellingThread,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, buyerCartId, status: 'open', deletedAt: null },
    undefined,
    scope,
  )
}

export function toResult(
  thread: AssistedSellingThread,
  participant: AssistedSellingParticipant,
  message: AssistedSellingMessage | null,
): AssistedSellingThreadOpenResult {
  return {
    threadId: thread.id,
    organizationId: thread.organizationId,
    storeId: thread.storeId,
    buyerCartId: thread.buyerCartId,
    customerId: thread.customerId ?? null,
    customerUserId: thread.customerUserId ?? null,
    status: thread.status,
    modeSnapshot: thread.modeSnapshot,
    liveProposalCount: thread.liveProposalCount,
    lastActivityAt: thread.lastActivityAt.toISOString(),
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
    participantId: participant.id,
    messageId: message?.id ?? null,
  }
}

function threadAlreadyOpen(threadId: string | null): CrudHttpError {
  return new CrudHttpError(409, {
    error: 'assisted_selling.errors.thread_already_open',
    code: 'thread_already_open',
    threadId,
  })
}

const openThreadCommand: CommandHandler<AssistedSellingThreadOpenInput, AssistedSellingThreadOpenResult> = {
  id: 'assisted_selling.thread.open',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const actorId = ctx.auth?.sub
    if (!actorId) throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })

    const cartService = resolveCartService(ctx.container)
    if (!cartService?.getForOrganizations) {
      throw new CrudHttpError(503, {
        error: 'assisted_selling.errors.cart_read_unavailable',
        code: 'cart_read_unavailable',
      })
    }
    const cart = await cartService.getForOrganizations({
      tenantId: input.tenantId,
      organizationIds: ctx.organizationIds ?? null,
      cartId: input.cartId,
    })
    if (!cart || cart.tenantId !== input.tenantId || cart.kind !== 'basket') {
      throw new CrudHttpError(404, { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' })
    }

    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_THREAD_OPEN_FEATURES, cart.organizationId)

    if (cart.status !== 'active') {
      throw new CrudHttpError(409, { error: 'assisted_selling.errors.cart_not_active', code: 'cart_not_active', status: cart.status })
    }
    if (!cart.storeId) {
      throw new CrudHttpError(400, { error: 'assisted_selling.errors.store_required', code: 'store_required' })
    }

    const scope = { tenantId: input.tenantId, organizationId: cart.organizationId }
    const em = ctx.container.resolve<EntityManager>('em').fork()

    const existingOpen = await findOpenThreadByBuyerCart(em, scope, cart.id)
    if (existingOpen) throw threadAlreadyOpen(existingOpen.id)

    const settings = await resolveEffectiveAssistedSellingSettings(em, { ...scope, storeId: cart.storeId })
    if (settings.mode !== 'rep') {
      throw new CrudHttpError(409, { error: 'assisted_selling.errors.assisted_selling_unavailable', code: 'assisted_selling_unavailable' })
    }

    const now = new Date()
    const threadId = randomUUID()
    const thread = em.create(AssistedSellingThread, {
      id: threadId,
      tenantId: input.tenantId,
      organizationId: cart.organizationId,
      storeId: cart.storeId,
      buyerCartId: cart.id,
      customerId: cart.customerId ?? null,
      customerUserId: cart.customerUserId ?? null,
      status: 'open' as const,
      modeSnapshot: settings.mode,
      liveProposalCount: 0,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    })
    const { participant } = await resolveOrBuildRepParticipant(em, { ...scope, threadId }, actorId)
    const body = input.message?.trim() ?? ''
    const message = body
      ? em.create(AssistedSellingMessage, {
          id: randomUUID(),
          tenantId: input.tenantId,
          organizationId: cart.organizationId,
          threadId,
          participantId: participant.id,
          body,
          bodyFormat: 'text' as const,
          sentAt: now,
          createdAt: now,
          updatedAt: now,
        })
      : null

    try {
      await withAtomicFlush(
        em,
        [
          async () => {
            const { customerId } = thread
            if (!customerId) return
            await lockEntityReferences(em, [{ ...scope, entityId: 'customers:customer_entity', recordId: customerId }])
            const current = await cartService.getForOrganizations!({
              tenantId: input.tenantId, organizationIds: ctx.organizationIds ?? null, cartId: input.cartId,
            })
            if ((current?.customerId ?? null) !== customerId) {
              throw new CrudHttpError(409, { error: 'assisted_selling.errors.conflict', code: 'conflict' })
            }
          },
          () => {
            em.persist(thread)
            em.persist(participant)
            if (message) em.persist(message)
          },
        ],
        { transaction: true, label: 'assisted_selling.thread.open' },
      )
    } catch (error) {
      if (!isUniqueViolation(error, OPEN_THREAD_UNIQUE_INDEX)) throw error
      const winner = await findOpenThreadByBuyerCart(ctx.container.resolve<EntityManager>('em').fork(), scope, cart.id)
      throw threadAlreadyOpen(winner?.id ?? null)
    }

    const emitOptions = { tenantId: thread.tenantId, organizationId: thread.organizationId }
    await emitAssistedSellingEvent(
      'assisted_selling.thread.opened',
      { threadId: thread.id, tenantId: thread.tenantId, organizationId: thread.organizationId },
      emitOptions,
    )
    await emitAssistedSellingEvent(
      'assisted_selling.participant.joined',
      { threadId: thread.id, participantId: participant.id, tenantId: thread.tenantId, organizationId: thread.organizationId },
      emitOptions,
    )
    if (message) {
      await emitAssistedSellingEvent(
        'assisted_selling.message.posted',
        { threadId: thread.id, messageId: message.id, tenantId: thread.tenantId, organizationId: thread.organizationId },
        emitOptions,
      )
    }

    return toResult(thread, participant, message)
  },
}

registerCommand(openThreadCommand)

export { openThreadCommand }
