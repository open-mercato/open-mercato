import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { AssistedSellingMessage, type AssistedSellingThread } from '../data/entities'
import { emitAssistedSellingEvent } from '../events'
import {
  PARTICIPANT_UNIQUE_INDEX,
  emitParticipantJoined,
  findRepParticipant,
  joinThreadAsRep,
  lockThreadForWrite,
  requireActorId,
  resolveThreadForCaller,
  threadClosed,
  type AssistedSellingThreadActionInput,
} from './threads'
import { ensureTenantScope, requireAssistedSellingFeatures } from './shared'

export const ASSISTED_SELLING_MESSAGE_POST_FEATURES = ['assisted_selling.messages.post']

export type AssistedSellingMessagePostInput = AssistedSellingThreadActionInput & {
  body: string
}

export type AssistedSellingMessagePostResult = {
  threadId: string
  messageId: string
  participantId: string
  joined: boolean
}

type PostOutcome = { thread: AssistedSellingThread; message: AssistedSellingMessage; participantId: string; joined: boolean }

/**
 * One locked write: a closed thread refuses the post; a rep who has not joined, or has left, is
 * joined first through the join path (live-mode check, `participant.joined`), while a present
 * rep posts whatever the mode is (§8.4).
 */
async function postOnce(
  em: EntityManager,
  thread: AssistedSellingThread,
  actorId: string,
  body: string,
): Promise<PostOutcome> {
  let outcome: PostOutcome | null = null
  await withAtomicFlush(
    em,
    [
      async () => {
        const locked = await lockThreadForWrite(em, thread)
        if (locked.status !== 'open') throw threadClosed()
        const present = await findRepParticipant(em, locked, actorId)
        const joinOutcome = present && !present.leftAt
          ? { participant: present, joined: false }
          : await joinThreadAsRep(em, locked, actorId)
        const now = new Date()
        const message = em.create(AssistedSellingMessage, {
          id: randomUUID(),
          tenantId: locked.tenantId,
          organizationId: locked.organizationId,
          threadId: locked.id,
          participantId: joinOutcome.participant.id,
          body,
          bodyFormat: 'text' as const,
          sentAt: now,
          createdAt: now,
          updatedAt: now,
        })
        locked.lastActivityAt = now
        locked.updatedAt = now
        em.persist(message)
        em.persist(locked)
        outcome = { thread: locked, message, participantId: joinOutcome.participant.id, joined: joinOutcome.joined }
      },
    ],
    { transaction: true, label: 'assisted_selling.message.post' },
  )
  return outcome as unknown as PostOutcome
}

const postMessageCommand: CommandHandler<AssistedSellingMessagePostInput, AssistedSellingMessagePostResult> = {
  id: 'assisted_selling.message.post',
  isUndoable: false,
  async execute(input, ctx: CommandRuntimeContext) {
    ensureTenantScope(ctx, input.tenantId)
    const actorId = requireActorId(ctx)
    const em = ctx.container.resolve<EntityManager>('em').fork()
    const thread = await resolveThreadForCaller(em, input, input.threadId)
    await requireAssistedSellingFeatures(ctx, ASSISTED_SELLING_MESSAGE_POST_FEATURES, thread.organizationId)

    let outcome: PostOutcome
    try {
      outcome = await postOnce(em, thread, actorId, input.body)
    } catch (error) {
      if (!isUniqueViolation(error, PARTICIPANT_UNIQUE_INDEX)) throw error
      const retryEm = ctx.container.resolve<EntityManager>('em').fork()
      const current = await resolveThreadForCaller(retryEm, input, input.threadId)
      outcome = await postOnce(retryEm, current, actorId, input.body)
    }

    const scope = { tenantId: outcome.thread.tenantId, organizationId: outcome.thread.organizationId }
    if (outcome.joined) await emitParticipantJoined(outcome.thread, outcome.participantId)
    await emitAssistedSellingEvent(
      'assisted_selling.message.posted',
      { threadId: outcome.thread.id, messageId: outcome.message.id, ...scope },
      scope,
    )

    return {
      threadId: outcome.thread.id,
      messageId: outcome.message.id,
      participantId: outcome.participantId,
      joined: outcome.joined,
    }
  },
}

registerCommand(postMessageCommand)

export { postMessageCommand }
