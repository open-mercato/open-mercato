import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import { readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingThread,
} from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import { resolveCartService } from '../lib/cartAccess'
import { resolveOrBuildRepParticipant } from '../lib/participants'
import { resolveEffectiveAssistedSellingSettings } from '../lib/settings'
import {
  ASSISTED_SELLING_THREAD_RESOURCE_KIND,
  enforceAssistedSellingOptimisticLock,
  ensureTenantScope,
  requireAssistedSellingFeatures,
  requireAssistedSellingStaffAssignee,
} from './shared'

export const ASSISTED_SELLING_THREAD_OPEN_FEATURES = ['assisted_selling.threads.participate', 'cart.carts.view']

export const ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES = ['assisted_selling.threads.participate']

const OPEN_THREAD_UNIQUE_INDEX = 'assisted_selling_threads_open_buyer_cart_unique_idx'
export const PARTICIPANT_UNIQUE_INDEX = 'assisted_selling_participants_thread_actor_unique_idx'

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
      assignedActorId: actorId,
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

export type AssistedSellingCallerScope = { tenantId: string; organizationIds: string[] | null }

type ThreadScope = { tenantId: string; organizationId: string }

function threadScope(thread: AssistedSellingThread): ThreadScope {
  return { tenantId: thread.tenantId, organizationId: thread.organizationId }
}

export function threadNotFound(): CrudHttpError {
  return new CrudHttpError(404, { error: 'assisted_selling.errors.thread_not_found', code: 'thread_not_found' })
}

export function threadClosed(): CrudHttpError {
  return new CrudHttpError(409, { error: 'assisted_selling.errors.thread_closed', code: 'thread_closed' })
}

export function requireActorId(ctx: CommandRuntimeContext): string {
  const actorId = ctx.auth?.sub
  if (!actorId) throw new CrudHttpError(403, { error: 'assisted_selling.errors.forbidden', code: 'forbidden' })
  return actorId
}

/**
 * Spec §6.1: every `/threads/:id` path resolves the thread within the caller's tenant and
 * organizations. A miss, another organization's thread and an erased (soft-deleted) thread
 * answer the same `404`.
 */
export async function resolveThreadForCaller(
  em: EntityManager,
  scope: AssistedSellingCallerScope,
  threadId: string,
): Promise<AssistedSellingThread> {
  if (Array.isArray(scope.organizationIds) && scope.organizationIds.length === 0) throw threadNotFound()
  const where: Record<string, unknown> = { id: threadId, tenantId: scope.tenantId, deletedAt: null }
  if (Array.isArray(scope.organizationIds)) where.organizationId = { $in: scope.organizationIds }
  const decryptionOrganizationId =
    Array.isArray(scope.organizationIds) && scope.organizationIds.length === 1 ? scope.organizationIds[0] : null
  const thread = await findOneWithDecryption(em, AssistedSellingThread, where, undefined, {
    tenantId: scope.tenantId,
    organizationId: decryptionOrganizationId,
  })
  if (!thread) throw threadNotFound()
  return thread
}

/**
 * The first read of every write transaction: the thread row under `PESSIMISTIC_WRITE`. The AS6
 * erase routine and the idle sweeper update this row first, so a write either commits before
 * them or sees the thread closed or gone. Participants are read only after this lock.
 */
export async function lockThreadForWrite(em: EntityManager, thread: AssistedSellingThread): Promise<AssistedSellingThread> {
  const locked = await findOneWithDecryption(
    em,
    AssistedSellingThread,
    { id: thread.id, tenantId: thread.tenantId, organizationId: thread.organizationId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    threadScope(thread),
  )
  if (!locked) throw threadNotFound()
  return locked
}

export async function findRepParticipant(
  em: EntityManager,
  thread: ThreadScope & { id: string },
  actorId: string,
): Promise<AssistedSellingParticipant | null> {
  return findOneWithDecryption(
    em,
    AssistedSellingParticipant,
    { tenantId: thread.tenantId, organizationId: thread.organizationId, threadId: thread.id, actorType: 'rep', actorId, deletedAt: null },
    undefined,
    { tenantId: thread.tenantId, organizationId: thread.organizationId },
  )
}

export type AssistedSellingJoinOutcome = {
  participant: AssistedSellingParticipant
  joined: boolean
}

/**
 * The join path of spec §6.1, shared by `join` and by the implicit join of a message (and of
 * authoring, AS3). Runs inside the write transaction on a locked thread: closed check, live-mode
 * check, then the participant. A new or returning rep is (re)joined, bumps the thread and becomes
 * the assignee when the thread has none (RL-49); a present rep writes nothing.
 */
export async function joinThreadAsRep(
  em: EntityManager,
  thread: AssistedSellingThread,
  actorId: string,
): Promise<AssistedSellingJoinOutcome> {
  if (thread.status !== 'open') throw threadClosed()
  const settings = await resolveEffectiveAssistedSellingSettings(em, { ...threadScope(thread), storeId: thread.storeId })
  if (settings.mode !== 'rep') {
    throw new CrudHttpError(409, { error: 'assisted_selling.errors.assisted_selling_unavailable', code: 'assisted_selling_unavailable' })
  }
  const { participant, isNew } = await resolveOrBuildRepParticipant(em, { ...threadScope(thread), threadId: thread.id }, actorId)
  if (!isNew && !participant.leftAt) return { participant, joined: false }

  const now = new Date()
  participant.leftAt = null
  thread.lastActivityAt = now
  thread.updatedAt = now
  if (!thread.assignedActorId) thread.assignedActorId = actorId
  em.persist(participant)
  em.persist(thread)
  return { participant, joined: true }
}

export async function emitParticipantJoined(thread: AssistedSellingThread, participantId: string): Promise<void> {
  await emitAssistedSellingEvent(
    'assisted_selling.participant.joined',
    { threadId: thread.id, participantId, tenantId: thread.tenantId, organizationId: thread.organizationId },
    threadScope(thread),
  )
}

export type AssistedSellingThreadActionInput = AssistedSellingCallerScope & { threadId: string }

export type AssistedSellingThreadJoinResult = {
  threadId: string
  participantId: string
  alreadyJoined: boolean
  assignedActorId: string | null
}

const joinThreadCommand: CommandHandler<AssistedSellingThreadActionInput, AssistedSellingThreadJoinResult> = {
  id: 'assisted_selling.thread.join',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const actorId = requireActorId(ctx)
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const thread = await resolveThreadForCaller(em, input, input.threadId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES, thread.organizationId)

    let outcome: AssistedSellingJoinOutcome | null = null
    let locked: AssistedSellingThread = thread
    try {
      await withAtomicFlush(
        em,
        [
          async () => {
            locked = await lockThreadForWrite(em, thread)
            outcome = await joinThreadAsRep(em, locked, actorId)
          },
        ],
        { transaction: true, label: 'assisted_selling.thread.join' },
      )
    } catch (error) {
      if (!isUniqueViolation(error, PARTICIPANT_UNIQUE_INDEX)) throw error
      const fresh = ctx.container.resolve<EntityManager>('em').fork()
      const winner = await findRepParticipant(fresh, thread, actorId)
      if (!winner) throw error
      const current = await resolveThreadForCaller(fresh, input, thread.id)
      return { threadId: thread.id, participantId: winner.id, alreadyJoined: true, assignedActorId: current.assignedActorId ?? null }
    }

    const { participant, joined } = outcome as unknown as AssistedSellingJoinOutcome
    if (joined) await emitParticipantJoined(locked, participant.id)
    return { threadId: locked.id, participantId: participant.id, alreadyJoined: !joined, assignedActorId: locked.assignedActorId ?? null }
  },
}

export type AssistedSellingThreadLeaveResult = {
  threadId: string
  alreadyLeft: boolean
}

const leaveThreadCommand: CommandHandler<AssistedSellingThreadActionInput, AssistedSellingThreadLeaveResult> = {
  id: 'assisted_selling.thread.leave',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const actorId = requireActorId(ctx)
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const thread = await resolveThreadForCaller(em, input, input.threadId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES, thread.organizationId)

    let leftParticipantId: string | null = null
    let locked: AssistedSellingThread = thread
    await withAtomicFlush(
      em,
      [
        async () => {
          locked = await lockThreadForWrite(em, thread)
          const participant = await findRepParticipant(em, locked, actorId)
          if (!participant || participant.leftAt) return
          const now = new Date()
          participant.leftAt = now
          locked.updatedAt = now
          em.persist(participant)
          em.persist(locked)
          leftParticipantId = participant.id
        },
      ],
      { transaction: true, label: 'assisted_selling.thread.leave' },
    )

    if (!leftParticipantId) return { threadId: locked.id, alreadyLeft: true }
    await emitAssistedSellingEvent(
      'assisted_selling.participant.left',
      { threadId: locked.id, participantId: leftParticipantId, tenantId: locked.tenantId, organizationId: locked.organizationId },
      threadScope(locked),
    )
    return { threadId: locked.id, alreadyLeft: false }
  },
}

export type AssistedSellingThreadAssignInput = AssistedSellingThreadActionInput & {
  actorId?: string
  updatedAt?: string
}

export type AssistedSellingThreadAssignResult = {
  threadId: string
  organizationId: string
  assignedActorId: string
  updatedAt: string
}

const assignThreadCommand: CommandHandler<AssistedSellingThreadAssignInput, AssistedSellingThreadAssignResult> = {
  id: 'assisted_selling.thread.assign',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const callerId = requireActorId(ctx)
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const thread = await resolveThreadForCaller(em, input, input.threadId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_THREAD_PARTICIPATE_FEATURES, thread.organizationId)
    const expected = input.updatedAt?.trim() || readOptimisticLockExpected(ctx.request ?? null)
    if (!expected) {
      throw new CrudHttpError(400, { error: 'assisted_selling.errors.version_required', code: 'version_required' })
    }
    await enforceAssistedSellingOptimisticLock(ctx, thread, ASSISTED_SELLING_THREAD_RESOURCE_KIND, expected)

    const assignedActorId = input.actorId ?? callerId
    if (assignedActorId !== callerId) {
      await requireAssistedSellingStaffAssignee(ctx, threadScope(thread), assignedActorId)
    }

    let locked: AssistedSellingThread = thread
    await withAtomicFlush(
      em,
      [
        async () => {
          locked = await lockThreadForWrite(em, thread)
          await enforceAssistedSellingOptimisticLock(ctx, locked, ASSISTED_SELLING_THREAD_RESOURCE_KIND, expected)
          locked.assignedActorId = assignedActorId
          locked.updatedAt = new Date()
          em.persist(locked)
        },
      ],
      { transaction: true, label: 'assisted_selling.thread.assign' },
    )

    return {
      threadId: locked.id,
      organizationId: locked.organizationId,
      assignedActorId,
      updatedAt: locked.updatedAt.toISOString(),
    }
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('assisted_selling.audit.thread.assign', 'Assign conversation'),
      resourceKind: ASSISTED_SELLING_THREAD_RESOURCE_KIND,
      resourceId: result.threadId,
      tenantId: input.tenantId,
      organizationId: result.organizationId,
      changes: { assignedActorId: result.assignedActorId },
    }
  },
}

registerCommand(openThreadCommand)
registerCommand(joinThreadCommand)
registerCommand(leaveThreadCommand)
registerCommand(assignThreadCommand)

export { openThreadCommand, joinThreadCommand, leaveThreadCommand, assignThreadCommand }
