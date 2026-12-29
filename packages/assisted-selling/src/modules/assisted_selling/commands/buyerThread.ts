import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { AssistedSellingMessage, AssistedSellingThread } from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import { resolveOrBuildBuyerParticipant } from '../lib/participants'
import { resolveEffectiveAssistedSellingSettings } from '../lib/settings'
import {
  PARTICIPANT_UNIQUE_INDEX,
  emitParticipantJoined,
  findOpenThreadByBuyerCart,
  lockThreadForWrite,
  threadNotFound,
} from './threads'

const OPEN_THREAD_UNIQUE_INDEX = 'assisted_selling_threads_open_buyer_cart_unique_idx'

type BuyerScope = { tenantId: string; organizationId: string }

export type AssistedSellingThreadOpenAsBuyerInput = BuyerScope & {
  storeId: string
  buyerCartId: string
  basketStatus: string
  customerId: string | null
  customerUserId: string | null
}

export type AssistedSellingThreadOpenAsBuyerResult = {
  threadId: string
  status: string
  alreadyOpen: boolean
}

/**
 * Spec §6.2 `POST /thread`. The trust comes from the basket the route already bound to the token
 * (D-R5-21), never from `ctx.auth`, which is `null` on buyer routes. An open thread is returned
 * as is, with no write and no mode check; a new one needs an active basket and live mode `rep`.
 */
const openThreadAsBuyerCommand: CommandHandler<AssistedSellingThreadOpenAsBuyerInput, AssistedSellingThreadOpenAsBuyerResult> = {
  id: 'assisted_selling.thread.openAsBuyer',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    const scope: BuyerScope = { tenantId: input.tenantId, organizationId: input.organizationId }
    // Isolate this command's transaction and pending entities from the request identity map.
    const em = ctx.container.resolve<EntityManager>('em').fork()

    const existing = await findOpenThreadByBuyerCart(em, scope, input.buyerCartId)
    if (existing) return { threadId: existing.id, status: existing.status, alreadyOpen: true }

    if (input.basketStatus !== 'active') {
      throw new CrudHttpError(409, { error: 'assisted_selling.errors.cart_not_active', code: 'cart_not_active' })
    }
    const settings = await resolveEffectiveAssistedSellingSettings(em, { ...scope, storeId: input.storeId })
    if (settings.mode !== 'rep') {
      throw new CrudHttpError(409, { error: 'assisted_selling.errors.assisted_selling_unavailable', code: 'assisted_selling_unavailable' })
    }

    const now = new Date()
    const threadId = randomUUID()
    const thread = em.create(AssistedSellingThread, {
      id: threadId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      storeId: input.storeId,
      buyerCartId: input.buyerCartId,
      customerId: input.customerId,
      customerUserId: input.customerUserId,
      status: 'open' as const,
      modeSnapshot: settings.mode,
      assignedActorId: null,
      liveProposalCount: 0,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    })
    const { participant } = await resolveOrBuildBuyerParticipant(em, { ...scope, threadId }, input.customerUserId)

    try {
      await withAtomicFlush(
        em,
        [
          () => {
            em.persist(thread)
            em.persist(participant)
          },
        ],
        { transaction: true, label: 'assisted_selling.thread.openAsBuyer' },
      )
    } catch (error) {
      if (!isUniqueViolation(error, OPEN_THREAD_UNIQUE_INDEX)) throw error
      // Read the committed winner outside the identity map of the rolled-back transaction.
      const winner = await findOpenThreadByBuyerCart(ctx.container.resolve<EntityManager>('em').fork(), scope, input.buyerCartId)
      if (!winner) throw error
      return { threadId: winner.id, status: winner.status, alreadyOpen: true }
    }

    await emitAssistedSellingEvent(
      'assisted_selling.thread.opened',
      { threadId: thread.id, ...scope },
      scope,
    )
    await emitParticipantJoined(thread, participant.id)
    return { threadId: thread.id, status: 'open', alreadyOpen: false }
  },
}

export type AssistedSellingMessagePostAsBuyerInput = BuyerScope & {
  buyerCartId: string
  customerUserId: string | null
  body: string
}

export type AssistedSellingMessagePostAsBuyerResult = {
  threadId: string
  messageId: string
  participantId: string
}

type BuyerPostOutcome = {
  thread: AssistedSellingThread
  message: AssistedSellingMessage
  participantId: string
  joined: boolean
}

async function requireOpenBuyerThread(em: EntityManager, input: AssistedSellingMessagePostAsBuyerInput): Promise<AssistedSellingThread> {
  const thread = await findOpenThreadByBuyerCart(em, input, input.buyerCartId)
  if (!thread) throw threadNotFound()
  return thread
}

/**
 * One locked write (§6.1 row-lock rule): the buyer participant is read only after the thread
 * row lock, so the post serializes with erasure and the idle sweeper. A thread closed, erased or
 * re-pointed to another basket in between answers `404` and writes nothing. No mode check: a buyer
 * posts under `off` (§8.4). `updatedAt` always moves forward, so the `/thread/events` cursor changes.
 */
async function postAsBuyerOnce(
  em: EntityManager,
  thread: AssistedSellingThread,
  input: AssistedSellingMessagePostAsBuyerInput,
): Promise<BuyerPostOutcome> {
  let outcome: BuyerPostOutcome | null = null
  await withAtomicFlush(
    em,
    [
      async () => {
        const locked = await lockThreadForWrite(em, thread)
        if (locked.status !== 'open' || locked.buyerCartId !== input.buyerCartId) throw threadNotFound()
        const { participant, isNew } = await resolveOrBuildBuyerParticipant(
          em,
          { tenantId: locked.tenantId, organizationId: locked.organizationId, threadId: locked.id },
          input.customerUserId,
        )
        const now = new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1))
        const message = em.create(AssistedSellingMessage, {
          id: randomUUID(),
          tenantId: locked.tenantId,
          organizationId: locked.organizationId,
          threadId: locked.id,
          participantId: participant.id,
          body: input.body,
          bodyFormat: 'text' as const,
          sentAt: now,
          createdAt: now,
          updatedAt: now,
        })
        locked.lastActivityAt = now
        locked.updatedAt = now
        if (isNew) em.persist(participant)
        em.persist(message)
        em.persist(locked)
        outcome = { thread: locked, message, participantId: participant.id, joined: isNew }
      },
    ],
    { transaction: true, label: 'assisted_selling.message.postAsBuyer' },
  )
  return outcome as unknown as BuyerPostOutcome
}

/** Spec §6.2 `POST /thread/messages`: `404` without an open thread; a lost guest-participant race retries once. */
const postMessageAsBuyerCommand: CommandHandler<AssistedSellingMessagePostAsBuyerInput, AssistedSellingMessagePostAsBuyerResult> = {
  id: 'assisted_selling.message.postAsBuyer',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    // Isolate this command's transaction and pending entities from the request identity map.
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const thread = await requireOpenBuyerThread(em, input)

    let outcome: BuyerPostOutcome
    try {
      outcome = await postAsBuyerOnce(em, thread, input)
    } catch (error) {
      if (!isUniqueViolation(error, PARTICIPANT_UNIQUE_INDEX)) throw error
      // Retry outside the identity map of the rolled-back participant insertion.
      const retryEm = ctx.container.resolve<EntityManager>('em').fork()
      const current = await requireOpenBuyerThread(retryEm, input)
      outcome = await postAsBuyerOnce(retryEm, current, input)
    }

    const scope: BuyerScope = { tenantId: outcome.thread.tenantId, organizationId: outcome.thread.organizationId }
    if (outcome.joined) await emitParticipantJoined(outcome.thread, outcome.participantId)
    await emitAssistedSellingEvent(
      'assisted_selling.message.posted',
      { threadId: outcome.thread.id, messageId: outcome.message.id, ...scope },
      scope,
    )
    return { threadId: outcome.thread.id, messageId: outcome.message.id, participantId: outcome.participantId }
  },
}

registerCommand(openThreadAsBuyerCommand)
registerCommand(postMessageAsBuyerCommand)

export { openThreadAsBuyerCommand, postMessageAsBuyerCommand }
